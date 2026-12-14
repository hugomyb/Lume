use std::collections::{HashMap, HashSet};
use std::io::{BufRead, Read, Write};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, LazyLock};
use std::thread;

use parking_lot::Mutex;
use regex::Regex;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State};

use crate::config::{AiConfig, Config};
use crate::pty::{pty_cwd, PtyManager};

const MAX_OUTPUT_CHARS: usize = 8000;
/// Prompts passed through argv stay below this (Linux caps one argument at
/// 128 KB, and the whole argv+env at a fraction of the stack limit).
const MAX_ARGV_PROMPT_BYTES: usize = 100 * 1024;

#[derive(Default)]
pub struct AiManager {
    next_id: AtomicU64,
    /// Active CLI child processes, keyed by request id, for cancellation.
    children: Mutex<HashMap<u64, std::process::Child>>,
    /// Cancellation flags for in-flight API (HTTP streaming) requests.
    api_cancels: Mutex<HashMap<u64, Arc<AtomicBool>>>,
    /// CLI requests killed by `ai_cancel`: the reader thread still owns the
    /// reaping (`wait`) and must stay silent instead of reporting success.
    cancelled: Mutex<HashSet<u64>>,
}

impl AiManager {
    pub fn new() -> Self {
        Self::default()
    }
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct AiStatus {
    pub available: bool,
    pub path: Option<String>,
    /// Active provider id ("claude" | "codex" | "custom").
    pub provider: String,
    /// The CLI command the active provider resolves to (for UI messages).
    pub command: String,
}

#[tauri::command]
pub fn ai_status(config: State<'_, Arc<Mutex<Config>>>) -> AiStatus {
    let ai = config.lock().ai.clone();
    if is_api_provider(&ai.provider) {
        let api = resolve_api(&ai);
        let available = !api.api_key.trim().is_empty()
            && !api.base_url.trim().is_empty()
            && !api.model.trim().is_empty();
        return AiStatus {
            available,
            path: None,
            provider: ai.provider,
            // Empty command → the palette shows the generic "configure a provider"
            // hint rather than "<x> not found in PATH" (which is CLI-only).
            command: String::new(),
        };
    }
    let resolved = resolve_provider(&ai);
    let path = which_command(&resolved.command);
    AiStatus {
        available: path.is_some(),
        path,
        provider: ai.provider,
        command: resolved.command,
    }
}

/// One limit window as the Claude CLI reports it: a label, how much of it is
/// used, and when it rolls over.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PlanWindow {
    /// The CLI's own wording ("Current session", "Current week (all models)").
    /// Passed through rather than mapped to our own keys: Anthropic adds
    /// windows (per-model weeklies) and we'd silently drop the ones we
    /// didn't know about.
    label: String,
    percent_used: u8,
    /// Reset moment, verbatim ("Oct 5, 3:59pm (Europe/Paris)").
    resets: String,
}

/// Subscription limit windows, read from `claude -p "/usage"`.
///
/// There is no structured surface for these: the CLI renders them as prose,
/// and the `rate_limit_event` on the streaming path carries only a status and
/// a reset time — no percentage. So we parse the prose, and skip any line
/// that doesn't match rather than guessing.
///
/// Free to call — the slash command is handled locally, no model request.
/// Returns an empty list when the provider isn't the Claude CLI, when it
/// isn't installed, or when the fetch fails (notably with
/// `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, which blocks the lookup the
/// CLI needs to fill these in).
#[tauri::command]
pub async fn ai_plan_usage(
    config: State<'_, Arc<Mutex<Config>>>,
) -> Result<Vec<PlanWindow>, String> {
    let provider = config.lock().ai.provider.clone();
    if is_api_provider(&provider) || provider == "codex" || provider == "custom" {
        return Ok(vec![]);
    }
    let Some(bin) = which_command("claude") else {
        return Ok(vec![]);
    };
    let text = tauri::async_runtime::spawn_blocking(move || {
        let mut c = Command::new(bin);
        c.args(["-p", "/usage", "--output-format", "json"]);
        crate::env_fix::sanitize(&mut c);
        crate::env_fix::no_window(&mut c);
        c.env("PATH", crate::env_fix::user_path());
        crate::env_fix::capture_with_timeout(c, 30)
    })
    .await
    .map_err(|e| e.to_string())?;

    let Some(text) = text else {
        return Ok(vec![]);
    };
    let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) else {
        return Ok(vec![]);
    };
    Ok(parse_plan_windows(v["result"].as_str().unwrap_or("")))
}

/// Pull the limit lines out of `/usage`'s prose. Shape, verbatim:
/// `Current session: 6% used · resets Sep 30, 2:49pm (Europe/Paris)`
fn parse_plan_windows(text: &str) -> Vec<PlanWindow> {
    let mut out = Vec::new();
    for line in text.lines() {
        let line = line.trim();
        let Some((label, rest)) = line.split_once(": ") else {
            continue;
        };
        let Some((pct, after)) = rest.split_once("% used") else {
            continue;
        };
        let Ok(percent_used) = pct.trim().parse::<u8>() else {
            continue;
        };
        // "· resets <when>" — the separator is a middle dot, but don't depend
        // on it: find the keyword instead.
        let resets = after
            .split_once("resets ")
            .map(|(_, when)| when.trim().to_string())
            .unwrap_or_default();
        out.push(PlanWindow {
            label: label.trim().to_string(),
            percent_used,
            resets,
        });
    }
    out
}

/// Probe whether a given CLI command is resolvable in PATH. Lets the Settings
/// UI show a live "detected / not found" badge for the selected provider
/// without waiting for the config to be saved.
#[tauri::command]
pub async fn ai_probe(command: String) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || which_command(&command).is_some())
        .await
        .map_err(|e| e.to_string())
}

/// The model the provider would use by default (so the Settings UI can show it
/// as a placeholder). Empty model in config means "let the provider decide" —
/// this surfaces what that resolves to. Returns None if it can't be determined.
#[tauri::command]
pub fn ai_default_model(provider: String) -> Option<String> {
    match provider.as_str() {
        "claude" => {
            // The Claude CLI honours $ANTHROPIC_MODEL, then its settings file.
            if let Ok(m) = std::env::var("ANTHROPIC_MODEL") {
                let m = m.trim().to_string();
                if !m.is_empty() {
                    return Some(m);
                }
            }
            json_string_field(".claude/settings.json", "model")
        }
        "codex" => toml_string_field(".codex/config.toml", "model"),
        "openai" => Some("gpt-4o-mini".to_string()),
        "deepseek" => Some("deepseek-chat".to_string()),
        _ => None,
    }
}

fn home_join(rel: &str) -> Option<std::path::PathBuf> {
    crate::paths::home_dir().map(|h| h.join(rel))
}

fn json_string_field(rel: &str, field: &str) -> Option<String> {
    let s = std::fs::read_to_string(home_join(rel)?).ok()?;
    let v: serde_json::Value = serde_json::from_str(&s).ok()?;
    v.get(field)?
        .as_str()
        .map(str::to_string)
        .filter(|x| !x.trim().is_empty())
}

fn toml_string_field(rel: &str, field: &str) -> Option<String> {
    let s = std::fs::read_to_string(home_join(rel)?).ok()?;
    let v: toml::Value = toml::from_str(&s).ok()?;
    v.get(field)?
        .as_str()
        .map(str::to_string)
        .filter(|x| !x.trim().is_empty())
}

/// Whether the provider id is an HTTP API provider (vs a local CLI).
fn is_api_provider(p: &str) -> bool {
    matches!(p, "openai" | "deepseek" | "api")
}

/// An OpenAI-compatible HTTP endpoint resolved from config.
struct ApiProvider {
    base_url: String,
    api_key: String,
    model: String,
}

fn resolve_api(cfg: &AiConfig) -> ApiProvider {
    match cfg.provider.as_str() {
        "openai" => ApiProvider {
            base_url: "https://api.openai.com/v1".to_string(),
            api_key: cfg.openai_api_key.trim().to_string(),
            model: pick(&cfg.openai_model, "gpt-4o-mini"),
        },
        "deepseek" => ApiProvider {
            base_url: "https://api.deepseek.com/v1".to_string(),
            api_key: cfg.deepseek_api_key.trim().to_string(),
            model: pick(&cfg.deepseek_model, "deepseek-chat"),
        },
        // "api" — generic OpenAI-compatible endpoint.
        _ => ApiProvider {
            base_url: cfg.api_base_url.trim().trim_end_matches('/').to_string(),
            api_key: cfg.api_api_key.trim().to_string(),
            model: cfg.api_model.trim().to_string(),
        },
    }
}

fn pick(model: &str, default: &str) -> String {
    if model.trim().is_empty() {
        default.to_string()
    } else {
        model.trim().to_string()
    }
}

/// What CLI to run for the active provider, resolved from config.
struct ResolvedProvider {
    command: String,
    /// Args with a literal `{prompt}` token (replaced at spawn time).
    args: Vec<String>,
    /// Env var to receive the API key, if the provider uses one.
    key_env: Option<String>,
    api_key: String,
    /// stdout is newline-delimited JSON events rather than plain text. Only
    /// the Claude CLI speaks it, and only that mode reports consumption.
    stream_json: bool,
    /// The CLI reads the prompt from stdin: keeps it out of argv, whose size
    /// is capped by the OS (E2BIG past ~128 KB on Linux).
    stdin_prompt: bool,
}

fn resolve_provider(cfg: &AiConfig) -> ResolvedProvider {
    match cfg.provider.as_str() {
        "codex" => {
            // `codex exec` prints only the final message to stdout (progress goes
            // to stderr); --skip-git-repo-check so it works outside a git repo.
            let mut args = vec!["exec".to_string()];
            if !cfg.codex_model.trim().is_empty() {
                args.push("--model".to_string());
                args.push(cfg.codex_model.trim().to_string());
            }
            args.push("--skip-git-repo-check".to_string());
            // `-` makes `codex exec` read the instructions from stdin.
            args.push("-".to_string());
            ResolvedProvider {
                command: "codex".to_string(),
                args,
                key_env: Some("OPENAI_API_KEY".to_string()),
                api_key: cfg.codex_api_key.clone(),
                stream_json: false,
                stdin_prompt: true,
            }
        }
        "custom" => ResolvedProvider {
            command: cfg.custom_command.clone(),
            args: if cfg.custom_args.is_empty() {
                vec!["{prompt}".to_string()]
            } else {
                cfg.custom_args.clone()
            },
            key_env: if cfg.custom_key_env.trim().is_empty() {
                None
            } else {
                Some(cfg.custom_key_env.clone())
            },
            api_key: cfg.custom_api_key.clone(),
            stream_json: false,
            stdin_prompt: false,
        },
        // "claude" and anything unrecognized fall back to the Claude CLI.
        _ => {
            let mut args = Vec::new();
            if !cfg.claude_model.trim().is_empty() {
                args.push("--model".to_string());
                args.push(cfg.claude_model.trim().to_string());
            }
            // stream-json (with partial messages) keeps the token-by-token
            // streaming of plain text mode AND carries what the plain mode
            // throws away: the cost of the call and the subscription window.
            args.push("--output-format".to_string());
            args.push("stream-json".to_string());
            args.push("--verbose".to_string());
            args.push("--include-partial-messages".to_string());
            // `-p` without a positional prompt reads it from stdin.
            args.push("-p".to_string());
            ResolvedProvider {
                command: "claude".to_string(),
                args,
                key_env: None,
                api_key: String::new(),
                stream_json: true,
                stdin_prompt: true,
            }
        }
    }
}

/// Resolve a command to an absolute executable path, searching the user's
/// *real* PATH (the login+interactive shell's, recovered in `env_fix`) — a
/// GUI-launched app's inherited PATH usually lacks npm/nvm/`~/.local/bin`.
fn which_command(cmd: &str) -> Option<String> {
    let cmd = cmd.trim();
    if cmd.is_empty() {
        return None;
    }
    if cmd.chars().any(std::path::is_separator) {
        let p = std::path::Path::new(cmd);
        return is_executable(p).then(|| p.display().to_string());
    }
    // `split_paths` honours the platform separator (`:` on Unix, `;` on Windows).
    for dir in std::env::split_paths(&crate::env_fix::user_path()) {
        if dir.as_os_str().is_empty() {
            continue;
        }
        let p = dir.join(cmd);
        if is_executable(&p) {
            return Some(p.display().to_string());
        }
        // On Windows the command name often lacks its extension.
        #[cfg(windows)]
        for ext in ["exe", "cmd", "bat", "com"] {
            let pe = dir.join(format!("{cmd}.{ext}"));
            if is_executable(&pe) {
                return Some(pe.display().to_string());
            }
        }
    }
    None
}

#[cfg(unix)]
fn is_executable(p: &std::path::Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(p)
        .map(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
        .unwrap_or(false)
}

#[cfg(windows)]
fn is_executable(p: &std::path::Path) -> bool {
    // No POSIX execute bit on Windows; treat any regular file as runnable.
    p.is_file()
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct AiChunkEvent {
    request_id: u64,
    delta: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct AiDoneEvent {
    request_id: u64,
}

/// Number of secrets masked in the prompt of `request_id`.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct AiRedactedEvent {
    request_id: u64,
    count: usize,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct AiErrorEvent {
    request_id: u64,
    message: String,
}

/// UI language code → the English name of that language, as used in the prompts
/// to tell the model which language to answer in. Mirrors `LANGUAGES` in
/// `src/i18n.ts`; anything unknown falls back to English, like the UI does.
fn language_name(code: &str) -> &'static str {
    let base = code
        .split(['-', '_'])
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    match base.as_str() {
        "fr" => "French",
        "es" => "Spanish",
        "de" => "German",
        "it" => "Italian",
        "pt" => "Portuguese",
        "nl" => "Dutch",
        "tr" => "Turkish",
        "ru" => "Russian",
        "ar" => "Arabic",
        "hi" => "Hindi",
        "zh" => "Chinese",
        "ja" => "Japanese",
        "ko" => "Korean",
        _ => "English",
    }
}

/// What a provider reports about consumption. Every field is optional: each
/// provider exposes a different slice, and the frontend merges partial updates
/// rather than waiting for one complete picture.
#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
struct AiUsageEvent {
    request_id: u64,
    /// Cost of THIS request, in USD — CLI providers that price the call.
    cost_usd: Option<f64>,
    input_tokens: Option<u64>,
    output_tokens: Option<u64>,
    cache_read_tokens: Option<u64>,
    model: Option<String>,
    /// Subscription window: which one ("five_hour"), whether it still allows
    /// requests, and the unix second it resets at.
    plan_window: Option<String>,
    plan_status: Option<String>,
    plan_resets_at: Option<i64>,
    /// Per-minute quota left, read from an HTTP provider's rate-limit headers.
    remaining_requests: Option<String>,
    remaining_tokens: Option<String>,
}

/// Extra, user-approved context for "explain this block": where it ran and
/// the block right before it. Each part is opt-in from the blocks panel.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockContext {
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub branch: Option<String>,
    #[serde(default)]
    pub previous: Option<PreviousBlock>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviousBlock {
    pub command: String,
    #[serde(default)]
    pub output: Option<String>,
    #[serde(default)]
    pub exit_code: Option<i32>,
}

/// The previous block only sets the scene: keep its output short.
const MAX_PREVIOUS_OUTPUT_CHARS: usize = 2000;

#[cfg(test)]
fn build_prompt(command: &str, output: &str, exit_code: i32, language: &str) -> String {
    build_prompt_with_context(
        command,
        output,
        exit_code,
        language,
        &BlockContext::default(),
    )
}

fn build_prompt_with_context(
    command: &str,
    output: &str,
    exit_code: i32,
    language: &str,
    ctx: &BlockContext,
) -> String {
    let mut p = String::new();
    p.push_str("Analyze this terminal block.\n\n");
    if ctx.cwd.is_some() || ctx.branch.is_some() {
        p.push_str("Environment:\n");
        if let Some(cwd) = &ctx.cwd {
            p.push_str(&format!("- Working directory: {cwd}\n"));
        }
        if let Some(branch) = &ctx.branch {
            p.push_str(&format!("- Git branch: {branch}\n"));
        }
        p.push('\n');
    }
    if let Some(prev) = &ctx.previous {
        p.push_str("Previous command (for context only):\n```\n");
        p.push_str(prev.command.trim());
        p.push_str("\n```\n");
        if let Some(out) = prev.output.as_deref().filter(|o| !o.trim().is_empty()) {
            // Keep the END of the previous output: that's where errors land.
            let chars: Vec<char> = out.chars().collect();
            let start = chars.len().saturating_sub(MAX_PREVIOUS_OUTPUT_CHARS);
            let tail: String = chars[start..].iter().collect();
            p.push_str("Its output:\n```\n");
            if start > 0 {
                p.push_str("[…]\n");
            }
            p.push_str(&tail);
            p.push_str("\n```\n");
        }
        if let Some(code) = prev.exit_code {
            p.push_str(&format!("Its exit code: {code}\n"));
        }
        p.push('\n');
    }
    p.push_str("Command:\n```\n");
    p.push_str(command.trim());
    p.push_str("\n```\n\n");
    if !output.trim().is_empty() {
        let truncated: String = output.chars().take(MAX_OUTPUT_CHARS).collect();
        let was_truncated = output.chars().count() > MAX_OUTPUT_CHARS;
        p.push_str("Output:\n```\n");
        p.push_str(&truncated);
        if was_truncated {
            p.push_str("\n[…output truncated]");
        }
        p.push_str("\n```\n\n");
    }
    p.push_str(&format!("Exit code: {}\n\n", exit_code));
    if exit_code != 0 {
        p.push_str(
            "The command failed. Explain the error in 2-3 sentences and suggest a concrete fix.",
        );
    } else {
        p.push_str("Explain in 2-3 sentences what the command does and the gist of its output.");
    }
    p.push_str(&format!(
        " Answer in {}, with no preamble — get straight to the point.",
        language_name(language)
    ));
    p
}

/// "Explain this failure" mode: cause from the command, exit code and the END
/// of the output (that's where errors land), then ONE corrected command.
fn build_failure_prompt(
    command: &str,
    output: &str,
    exit_code: i32,
    language: &str,
    ctx: &BlockContext,
) -> String {
    let mut p = String::new();
    p.push_str("A terminal command failed.\n\n");
    if let Some(cwd) = &ctx.cwd {
        p.push_str(&format!("Working directory: {cwd}\n"));
    }
    if let Some(branch) = &ctx.branch {
        p.push_str(&format!("Git branch: {branch}\n"));
    }
    p.push_str("Command:\n```\n");
    p.push_str(command.trim());
    p.push_str("\n```\n\n");
    p.push_str(&format!("Exit code: {exit_code}\n\n"));
    if !output.trim().is_empty() {
        let chars: Vec<char> = output.chars().collect();
        let start = chars.len().saturating_sub(MAX_OUTPUT_CHARS);
        let tail: String = chars[start..].iter().collect();
        p.push_str("End of the output:\n```\n");
        if start > 0 {
            p.push_str("[…]\n");
        }
        p.push_str(&tail);
        p.push_str("\n```\n\n");
    }
    p.push_str(
        "Explain the most likely cause of the failure in 2-3 sentences, based on the command, \
         the exit code and the end of the output. Then propose exactly ONE corrected command \
         in a single ```sh code block (one command, no placeholders when the output gives \
         the real value).",
    );
    p.push_str(&format!(
        " Answer in {}, with no preamble — get straight to the point.",
        language_name(language)
    ));
    p
}

fn build_generate_prompt(query: &str, cwd: Option<&str>, listing: Option<&str>) -> String {
    let mut p = String::new();
    p.push_str("Generate a SINGLE shell command for this request.\n\n");
    p.push_str("Request: ");
    p.push_str(query.trim());
    p.push_str("\n\n");
    if cwd.is_some() || listing.is_some() {
        p.push_str("Context:\n");
        if let Some(cwd) = cwd {
            p.push_str(&format!("- Current directory: {}\n", cwd));
        }
        if let Some(listing) = listing {
            p.push_str("- Directory contents:\n");
            for line in listing.lines() {
                p.push_str("  ");
                p.push_str(line);
                p.push('\n');
            }
        }
        p.push('\n');
    }
    // No language instruction here on purpose: the answer is a command line,
    // not prose.
    p.push_str("Strict rules:\n");
    p.push_str("- Answer with ONLY the command, nothing else.\n");
    p.push_str("- No explanation, no introductory sentence.\n");
    p.push_str("- No backticks, no markdown.\n");
    p.push_str("- No ```bash``` block or equivalent.\n");
    p.push_str("- Target: zsh/bash on Linux.\n");
    p.push_str(
        "- If the request is ambiguous, pick the most likely reading and still give a command.\n",
    );
    p.push_str("- Prefer a single line (use && or ; to chain when needed).\n");
    p.push_str(
        "- When referring to a path present in the context, use the EXACT name given above.\n",
    );
    p
}

/// Shorten `prompt` to at most `max` bytes by dropping the oldest part of the
/// conversation: the preamble (up to the first `---` rule) and the newest
/// content are kept, the middle goes.
fn truncate_for_argv(prompt: &str, max: usize) -> std::borrow::Cow<'_, str> {
    if prompt.len() <= max {
        return std::borrow::Cow::Borrowed(prompt);
    }
    const MARK: &str = "\n[…earlier conversation truncated]\n";
    let head_end = prompt
        .find("---\n")
        .map(|i| i + 4)
        .filter(|&i| i <= 2048)
        .unwrap_or(0);
    let tail_len = max.saturating_sub(head_end + MARK.len());
    let mut tail_start = prompt.len() - tail_len;
    while !prompt.is_char_boundary(tail_start) {
        tail_start += 1;
    }
    let tail_start = tail_start.max(head_end);
    std::borrow::Cow::Owned(format!(
        "{}{}{}",
        &prompt[..head_end],
        MARK,
        &prompt[tail_start..]
    ))
}

/// Best-effort listing of a directory's top-level entries (dirs + files,
/// hidden entries skipped, limited to ~30). Used to give the model context
/// for "génère une commande qui touche ces fichiers".
fn sample_directory(path: &str) -> Option<String> {
    let entries = std::fs::read_dir(path).ok()?;
    let mut dirs: Vec<String> = Vec::new();
    let mut files: Vec<String> = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') {
            continue;
        }
        let is_dir = entry.file_type().ok().map(|t| t.is_dir()).unwrap_or(false);
        if is_dir {
            dirs.push(format!("{}/", name));
        } else {
            files.push(name);
        }
        if dirs.len() + files.len() >= 60 {
            break;
        }
    }
    dirs.sort();
    files.sort();
    dirs.truncate(20);
    files.truncate(20);
    if dirs.is_empty() && files.is_empty() {
        return None;
    }
    let mut s = String::new();
    if !dirs.is_empty() {
        s.push_str("dossiers : ");
        s.push_str(&dirs.join(" "));
        s.push('\n');
    }
    if !files.is_empty() {
        s.push_str("fichiers : ");
        s.push_str(&files.join(" "));
    }
    Some(s)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn ai_explain_block(
    app: AppHandle,
    state: State<'_, Arc<AiManager>>,
    config: State<'_, Arc<Mutex<Config>>>,
    command: String,
    output: Option<String>,
    exit_code: i32,
    context: Option<BlockContext>,
    mode: Option<String>,
) -> Result<u64, String> {
    let (ai, language) = {
        let cfg = config.lock();
        (cfg.ai.clone(), cfg.language.clone())
    };
    let context = context.unwrap_or_default();
    let output = output.as_deref().unwrap_or("");
    let prompt = if mode.as_deref() == Some("failure") && exit_code != 0 {
        build_failure_prompt(&command, output, exit_code, &language, &context)
    } else {
        build_prompt_with_context(&command, output, exit_code, &language, &context)
    };
    dispatch(app, state, ai, prompt)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessage {
    pub role: String,
    pub content: String,
}

fn build_chat_prompt(messages: &[ChatMessage], language: &str) -> String {
    let mut p = String::new();
    p.push_str("You are an AI assistant embedded in the Lume terminal. You answer the user's last question using the conversation below.\n\n");
    p.push_str("---\n");
    for msg in messages.iter() {
        let label = match msg.role.as_str() {
            "user" => "USER",
            "assistant" => "ASSISTANT",
            other => other,
        };
        p.push_str(&format!("\n[{}]\n", label));
        p.push_str(msg.content.trim());
        p.push('\n');
    }
    p.push_str("\n---\n\n");
    p.push_str(&format!(
        "Answer the last USER question above concisely, in {}. Keep the context of the whole conversation. No preamble (\"Sure, …\") — get straight to the point.",
        language_name(language)
    ));
    p
}

#[tauri::command]
pub fn ai_chat(
    app: AppHandle,
    state: State<'_, Arc<AiManager>>,
    config: State<'_, Arc<Mutex<Config>>>,
    messages: Vec<ChatMessage>,
) -> Result<u64, String> {
    if messages.is_empty() {
        return Err("ai_chat: empty messages".to_string());
    }
    let (ai, language) = {
        let cfg = config.lock();
        (cfg.ai.clone(), cfg.language.clone())
    };
    let prompt = build_chat_prompt(&messages, &language);
    dispatch(app, state, ai, prompt)
}

#[tauri::command]
pub fn ai_generate_command(
    app: AppHandle,
    state: State<'_, Arc<AiManager>>,
    pty_state: State<'_, Arc<PtyManager>>,
    config: State<'_, Arc<Mutex<Config>>>,
    query: String,
    pty_id: Option<u64>,
) -> Result<u64, String> {
    let cwd = pty_id.and_then(|id| pty_cwd(pty_state.inner(), id));
    let listing = cwd.as_deref().and_then(sample_directory);
    let prompt = build_generate_prompt(&query, cwd.as_deref(), listing.as_deref());
    let ai = config.lock().ai.clone();
    dispatch(app, state, ai, prompt)
}

// --- Secret redaction -------------------------------------------------------

const REDACTED: &str = "[REDACTED]";

/// Whole-match patterns: the secret has a recognisable shape of its own.
static TOKEN_PATTERNS: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    [
        r"\b(?:AKIA|ASIA)[A-Z0-9]{16}\b",
        r"\bgh[pousr]_[A-Za-z0-9]{20,}",
        r"\bgithub_pat_[A-Za-z0-9_]{20,}",
        r"\bglpat-[A-Za-z0-9_\-]{20,}",
        r"\bxox[baprs]-[A-Za-z0-9\-]{10,}",
        // Covers sk-, sk-proj- and sk-ant-.
        r"\bsk-[A-Za-z0-9_\-]{20,}",
        r"\bAIza[0-9A-Za-z_\-]{35}",
        r"\b[sr]k_live_[0-9A-Za-z]{16,}",
        r"\beyJ[A-Za-z0-9_\-]{5,}\.eyJ[A-Za-z0-9_\-]{5,}\.[A-Za-z0-9_\-]*",
    ]
    .iter()
    .map(|p| Regex::new(p).expect("static redaction regex"))
    .collect()
});

static PEM_BLOCK: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?s)-----BEGIN [A-Z ]*PRIVATE KEY-----.*?-----END [A-Z ]*PRIVATE KEY-----")
        .expect("static redaction regex")
});

/// A block cut short by output truncation: no END marker, mask to the end.
static PEM_OPEN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?s)-----BEGIN [A-Z ]*PRIVATE KEY-----.*").expect("static redaction regex")
});

static AUTH_HEADER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)\b(authorization[ \t]*[:=][ \t]*["']?(?:bearer|basic)[ \t]+)([^\s"']+)"#)
        .expect("static redaction regex")
});

static URL_CREDENTIALS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"([A-Za-z][A-Za-z0-9+.\-]*://[^\s:/@'"]+:)([^\s@/'"]+)@"#)
        .expect("static redaction regex")
});

/// `KEY=VALUE`, `KEY: VALUE`, `"key": "value"`, `export KEY=VALUE`. The key
/// is any identifier containing a sensitive word (checked again in
/// `is_sensitive_key`); the value is quoted or a bare word.
static ASSIGNMENT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"(?i)([A-Za-z0-9_.\-]*(?:password|passwd|pwd|secret|token|api[_\-]?key|access[_\-]?key|private[_\-]?key|auth|credential|session)[A-Za-z0-9_.\-]*["']?[ \t]*[:=][ \t]*)(?:"([^"\n]*)"|'([^'\n]*)'|([^\s"',;&|\\)]+))"#,
    )
    .expect("static redaction regex")
});

const MIN_SECRET_LEN: usize = 6;

/// "author", "authority", "authentic…" are not credentials; "authorization"
/// and plain "auth" are.
fn is_sensitive_key(key: &str) -> bool {
    let lc = key.to_lowercase();
    const TERMS: [&str; 10] = [
        "password",
        "passwd",
        "pwd",
        "secret",
        "token",
        "credential",
        "session",
        "api_key",
        "apikey",
        "api-key",
    ];
    if TERMS.iter().any(|t| lc.contains(t))
        || lc.contains("access_key")
        || lc.contains("accesskey")
        || lc.contains("access-key")
        || lc.contains("private_key")
        || lc.contains("privatekey")
        || lc.contains("private-key")
    {
        return true;
    }
    lc.match_indices("auth").any(|(i, _)| {
        let rest = &lc[i..];
        !(rest.starts_with("authentic")
            || (rest.starts_with("author") && !rest.starts_with("authoriz")))
    })
}

fn is_secret_value(v: &str) -> bool {
    let lc = v.to_lowercase();
    v.chars().count() >= MIN_SECRET_LEN
        && !v.starts_with('$')
        && !v.contains(REDACTED)
        && lc != "bearer"
        && lc != "basic"
}

/// Mask secrets in `text` before it leaves for a provider. Returns the
/// masked text and the number of secrets replaced. A secret with a key name
/// keeps the name (`PASSWORD=[REDACTED]`). Bare git hashes and UUIDs are left
/// alone: only a key name or a known token prefix triggers masking.
pub fn redact_secrets(text: &str) -> (String, usize) {
    let mut count = 0usize;
    let mut out = text.to_string();

    for re in [&*PEM_BLOCK, &*PEM_OPEN] {
        let n = re.find_iter(&out).count();
        if n > 0 {
            out = re.replace_all(&out, REDACTED).into_owned();
            count += n;
        }
    }
    out = AUTH_HEADER
        .replace_all(&out, |c: &regex::Captures| {
            if is_secret_value(&c[2]) {
                count += 1;
                format!("{}{REDACTED}", &c[1])
            } else {
                c[0].to_string()
            }
        })
        .into_owned();
    out = URL_CREDENTIALS
        .replace_all(&out, |c: &regex::Captures| {
            if is_secret_value(&c[2]) {
                count += 1;
                format!("{}{REDACTED}@", &c[1])
            } else {
                c[0].to_string()
            }
        })
        .into_owned();
    // Keyed assignments before the bare token shapes, so the key name stays.
    out = ASSIGNMENT
        .replace_all(&out, |c: &regex::Captures| {
            let prefix = &c[1];
            let key = prefix.trim_end_matches(|ch: char| {
                ch == ':' || ch == '=' || ch == '"' || ch == '\'' || ch == ' ' || ch == '\t'
            });
            let (val, quote) = match (c.get(2), c.get(3), c.get(4)) {
                (Some(m), _, _) => (m.as_str(), "\""),
                (_, Some(m), _) => (m.as_str(), "'"),
                (_, _, Some(m)) => (m.as_str(), ""),
                _ => ("", ""),
            };
            if is_sensitive_key(key) && is_secret_value(val) {
                count += 1;
                format!("{prefix}{quote}{REDACTED}{quote}")
            } else {
                c[0].to_string()
            }
        })
        .into_owned();
    for re in TOKEN_PATTERNS.iter() {
        let n = re.find_iter(&out).count();
        if n > 0 {
            out = re.replace_all(&out, REDACTED).into_owned();
            count += n;
        }
    }
    (out, count)
}

/// Route a built prompt to the active provider's transport (CLI or HTTP API).
fn dispatch(
    app: AppHandle,
    state: State<'_, Arc<AiManager>>,
    ai: AiConfig,
    prompt: String,
) -> Result<u64, String> {
    // Single entry point of every provider call (block explanation, context,
    // chat, command generation): masking here leaves no path out.
    let (prompt, redacted) = if ai.redact_secrets {
        redact_secrets(&prompt)
    } else {
        (prompt, 0)
    };
    let request_id = if is_api_provider(&ai.provider) {
        api_request(app.clone(), state, resolve_api(&ai), prompt)?
    } else {
        spawn_request(app.clone(), state, resolve_provider(&ai), prompt)?
    };
    if redacted > 0 {
        let _ = app.emit(
            "ai:redacted",
            AiRedactedEvent {
                request_id,
                count: redacted,
            },
        );
    }
    Ok(request_id)
}

/// Errors that reach the UI travel as i18n keys, never as sentences: only the
/// frontend knows the UI language at render time, and hardcoding one language
/// here is what made the assistant answer in French for everyone (issue #26).
/// `lume.err:<key>[|<arg>]`; anything else — a provider's own stderr, say —
/// is passed through untouched. Keys live under `aiErr.*` in `src/i18n.ts`.
fn err(key: &str) -> String {
    format!("lume.err:{key}")
}

fn err_arg(key: &str, arg: &str) -> String {
    format!("lume.err:{key}|{arg}")
}

fn spawn_request(
    app: AppHandle,
    state: State<'_, Arc<AiManager>>,
    provider: ResolvedProvider,
    prompt: String,
) -> Result<u64, String> {
    if provider.command.trim().is_empty() {
        return Err(err("noProvider"));
    }
    let bin_path =
        which_command(&provider.command).ok_or_else(|| err_arg("notInPath", &provider.command))?;

    // Stdin providers get the prompt on stdin; the others get it in argv
    // (`{prompt}` token, or appended), shortened to stay under the OS limit.
    let mut final_args: Vec<String> = Vec::new();
    if provider.stdin_prompt {
        final_args.extend(provider.args.iter().cloned());
    } else {
        let argv_prompt = truncate_for_argv(&prompt, MAX_ARGV_PROMPT_BYTES);
        let mut replaced = false;
        for a in &provider.args {
            if a.contains("{prompt}") {
                final_args.push(a.replace("{prompt}", &argv_prompt));
                replaced = true;
            } else {
                final_args.push(a.clone());
            }
        }
        if !replaced {
            final_args.push(argv_prompt.into_owned());
        }
    }

    let request_id = state.next_id.fetch_add(1, Ordering::Relaxed);

    let mut cmd = Command::new(&bin_path);
    cmd.args(&final_args)
        .stdin(if provider.stdin_prompt {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    // Clean the AppImage pollution and hand the CLI the user's real PATH so it
    // can find its own runtime (node, etc.), mirroring a terminal launch.
    crate::env_fix::sanitize(&mut cmd);
    // Windows: don't pop up a console window while the CLI runs.
    crate::env_fix::no_window(&mut cmd);
    cmd.env("PATH", crate::env_fix::user_path());
    if let Some(env_var) = &provider.key_env {
        if !provider.api_key.trim().is_empty() {
            cmd.env(env_var, &provider.api_key);
        }
    }

    let stream_json = provider.stream_json;
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("spawn {}: {e}", provider.command))?;

    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "stdout pipe missing".to_string())?;
    // Drain stderr from the start: if the CLI fills the pipe (~64 KB) while we
    // only read stdout, it blocks on write and never finishes.
    let stderr_reader = child.stderr.take().map(|mut s| {
        thread::spawn(move || {
            const KEEP: usize = 256 * 1024;
            let mut kept: Vec<u8> = Vec::new();
            let mut buf = [0u8; 8192];
            while let Ok(n) = s.read(&mut buf) {
                if n == 0 {
                    break;
                }
                if kept.len() < KEEP {
                    kept.extend_from_slice(&buf[..n.min(KEEP - kept.len())]);
                }
            }
            String::from_utf8_lossy(&kept).trim().to_string()
        })
    });

    // Feed the prompt from its own thread so a large prompt can't deadlock
    // against the CLI's output; dropping stdin sends EOF.
    if provider.stdin_prompt {
        if let Some(mut stdin) = child.stdin.take() {
            thread::spawn(move || {
                let _ = stdin.write_all(prompt.as_bytes());
            });
        }
    }

    state.children.lock().insert(request_id, child);

    {
        let app = app.clone();
        let manager = state.inner().clone();
        thread::spawn(move || {
            stream_stdout(app.clone(), request_id, stdout, stream_json);
            // Wait for the child to fully exit (this also reaps a child that
            // `ai_cancel` killed), then signal completion or error.
            let mut child_opt = manager.children.lock().remove(&request_id);
            let status = child_opt.as_mut().and_then(|c| c.wait().ok());
            let stderr_text = stderr_reader
                .and_then(|h| h.join().ok())
                .unwrap_or_default();
            // Cancelled: the UI already moved on, report neither done nor error.
            if manager.cancelled.lock().remove(&request_id) {
                return;
            }
            let success = match child_opt {
                Some(_) => status.map(|s| s.success()).unwrap_or(false),
                None => true,
            };
            if success {
                let _ = app.emit("ai:done", AiDoneEvent { request_id });
            } else {
                let msg = if stderr_text.is_empty() {
                    err("providerFailed")
                } else {
                    stderr_text
                };
                let _ = app.emit(
                    "ai:error",
                    AiErrorEvent {
                        request_id,
                        message: msg,
                    },
                );
            }
        });
    }

    Ok(request_id)
}

/// Stream a completion from an OpenAI-compatible HTTP API. Mirrors the CLI path:
/// returns a request id immediately and emits ai:chunk / ai:done / ai:error from
/// a background thread. ureq is blocking, so a plain thread fits (no async).
fn api_request(
    app: AppHandle,
    state: State<'_, Arc<AiManager>>,
    api: ApiProvider,
    prompt: String,
) -> Result<u64, String> {
    if api.base_url.is_empty() {
        return Err(err("missingUrl"));
    }
    if api.api_key.is_empty() {
        return Err(err("missingKey"));
    }
    if api.model.is_empty() {
        return Err(err("missingModel"));
    }

    let request_id = state.next_id.fetch_add(1, Ordering::Relaxed);
    let cancel = Arc::new(AtomicBool::new(false));
    state.api_cancels.lock().insert(request_id, cancel.clone());
    let manager = state.inner().clone();

    thread::spawn(move || {
        let result = stream_api(&app, request_id, &api, &prompt, &cancel);
        manager.api_cancels.lock().remove(&request_id);
        if cancel.load(Ordering::Relaxed) {
            return; // cancelled by the user — stay silent
        }
        match result {
            Ok(()) => {
                let _ = app.emit("ai:done", AiDoneEvent { request_id });
            }
            Err(msg) => {
                let _ = app.emit(
                    "ai:error",
                    AiErrorEvent {
                        request_id,
                        message: msg,
                    },
                );
            }
        }
    });

    Ok(request_id)
}

fn stream_api(
    app: &AppHandle,
    request_id: u64,
    api: &ApiProvider,
    prompt: &str,
    cancel: &AtomicBool,
) -> Result<(), String> {
    let url = format!("{}/chat/completions", api.base_url);
    let body = serde_json::json!({
        "model": api.model,
        "stream": true,
        "messages": [{ "role": "user", "content": prompt }],
    });

    // Connect + per-read timeouts: without them an unreachable/stalled endpoint
    // parks this thread forever — the cancel flag is only re-checked between
    // reads, so ai_cancel never takes effect and each retry leaks a thread.
    // 120 s per read stays well clear of legitimate slow-model stalls.
    let agent = ureq::AgentBuilder::new()
        .timeout_connect(std::time::Duration::from_secs(10))
        .timeout_read(std::time::Duration::from_secs(120))
        .build();
    let resp = agent
        .post(&url)
        .set("Authorization", &format!("Bearer {}", api.api_key))
        .set("Content-Type", "application/json")
        .send_json(body);

    let resp = match resp {
        Ok(r) => r,
        Err(ureq::Error::Status(code, r)) => {
            let txt = r.into_string().unwrap_or_default();
            let snippet: String = txt.chars().take(300).collect();
            return Err(format!("HTTP {code} — {snippet}"));
        }
        Err(e) => return Err(err_arg("requestFailed", &e.to_string())),
    };

    // Quota left, straight off the response we just made — no extra request.
    // Two naming schemes in the wild: OpenAI-compatible `x-ratelimit-*` and
    // Anthropic's `anthropic-ratelimit-*`. Absent on local endpoints (Ollama),
    // which is correct: nothing is being metered there.
    let remaining_requests = resp
        .header("x-ratelimit-remaining-requests")
        .or_else(|| resp.header("anthropic-ratelimit-requests-remaining"))
        .map(str::to_string);
    let remaining_tokens = resp
        .header("x-ratelimit-remaining-tokens")
        .or_else(|| resp.header("anthropic-ratelimit-tokens-remaining"))
        .map(str::to_string);
    if remaining_requests.is_some() || remaining_tokens.is_some() {
        let _ = app.emit(
            "ai:usage",
            AiUsageEvent {
                request_id,
                model: Some(api.model.clone()),
                remaining_requests,
                remaining_tokens,
                ..Default::default()
            },
        );
    }

    // SSE: lines like `data: {json}`, terminated by `data: [DONE]`.
    let mut reader = std::io::BufReader::new(resp.into_reader());
    let mut line = String::new();
    loop {
        if cancel.load(Ordering::Relaxed) {
            return Ok(());
        }
        line.clear();
        let n = reader.read_line(&mut line).map_err(|e| e.to_string())?;
        if n == 0 {
            break; // EOF
        }
        let Some(data) = line.trim().strip_prefix("data:") else {
            continue;
        };
        let data = data.trim();
        if data == "[DONE]" {
            break;
        }
        if data.is_empty() {
            continue;
        }
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(data) {
            if let Some(delta) = v["choices"][0]["delta"]["content"].as_str() {
                if !delta.is_empty() {
                    let _ = app.emit(
                        "ai:chunk",
                        AiChunkEvent {
                            request_id,
                            delta: delta.to_string(),
                        },
                    );
                }
            }
        }
    }
    Ok(())
}

/// Read a CLI's stdout and turn it into ai:chunk events. Two shapes: plain
/// text (byte stream, split anywhere — including mid-codepoint) and the Claude
/// CLI's newline-delimited JSON, which also carries the usage numbers.
fn stream_stdout(
    app: AppHandle,
    request_id: u64,
    stdout: std::process::ChildStdout,
    stream_json: bool,
) {
    if stream_json {
        return stream_stdout_json(app, request_id, stdout);
    }
    stream_stdout_text(app, request_id, stdout)
}

/// Newline-delimited JSON events (`--output-format stream-json`). Text arrives
/// as `stream_event` deltas; consumption as `rate_limit_event` (the plan
/// window) and a final `result` (cost and tokens). Unknown event types are
/// skipped, so a CLI update that adds one can't break the stream.
fn stream_stdout_json(app: AppHandle, request_id: u64, stdout: std::process::ChildStdout) {
    let reader = std::io::BufReader::new(stdout);
    for line in reader.lines() {
        let Ok(line) = line else { break };
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        match parse_cli_event(&v) {
            Some(CliEvent::Text(t)) => {
                let _ = app.emit(
                    "ai:chunk",
                    AiChunkEvent {
                        request_id,
                        delta: t,
                    },
                );
            }
            Some(CliEvent::Usage(mut u)) => {
                u.request_id = request_id;
                let _ = app.emit("ai:usage", u);
            }
            None => {}
        }
    }
}

enum CliEvent {
    Text(String),
    Usage(AiUsageEvent),
}

/// Map one `stream-json` line to what the UI needs. Kept pure so the shapes
/// can be pinned by tests — a CLI update that renames a field would otherwise
/// degrade silently into "no text, no numbers" with nothing to catch it.
fn parse_cli_event(v: &serde_json::Value) -> Option<CliEvent> {
    match v["type"].as_str()? {
        "stream_event" => {
            let ev = &v["event"];
            if ev["type"] != "content_block_delta" || ev["delta"]["type"] != "text_delta" {
                return None;
            }
            let t = ev["delta"]["text"].as_str()?;
            (!t.is_empty()).then(|| CliEvent::Text(t.to_string()))
        }
        "rate_limit_event" => {
            let info = &v["rate_limit_info"];
            Some(CliEvent::Usage(AiUsageEvent {
                plan_window: info["rateLimitType"].as_str().map(str::to_string),
                plan_status: info["status"].as_str().map(str::to_string),
                plan_resets_at: info["resetsAt"].as_i64(),
                ..Default::default()
            }))
        }
        "result" => {
            let usage = &v["usage"];
            Some(CliEvent::Usage(AiUsageEvent {
                cost_usd: v["total_cost_usd"].as_f64(),
                input_tokens: usage["input_tokens"].as_u64(),
                output_tokens: usage["output_tokens"].as_u64(),
                cache_read_tokens: usage["cache_read_input_tokens"].as_u64(),
                // modelUsage is keyed by model name — the first key is the
                // model that actually served the request.
                model: v["modelUsage"]
                    .as_object()
                    .and_then(|m| m.keys().next().cloned()),
                ..Default::default()
            }))
        }
        _ => None,
    }
}

fn stream_stdout_text(app: AppHandle, request_id: u64, mut stdout: std::process::ChildStdout) {
    let mut leftover: Vec<u8> = Vec::new();
    let mut buf = [0u8; 4096];
    loop {
        match stdout.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                leftover.extend_from_slice(&buf[..n]);
                match std::str::from_utf8(&leftover) {
                    Ok(s) => {
                        let _ = app.emit(
                            "ai:chunk",
                            AiChunkEvent {
                                request_id,
                                delta: s.to_string(),
                            },
                        );
                        leftover.clear();
                    }
                    Err(e) => {
                        let valid_up_to = e.valid_up_to();
                        if valid_up_to > 0 {
                            // SAFETY: valid_up_to is guaranteed valid UTF-8 by from_utf8 contract.
                            let s =
                                unsafe { std::str::from_utf8_unchecked(&leftover[..valid_up_to]) }
                                    .to_string();
                            let _ = app.emit(
                                "ai:chunk",
                                AiChunkEvent {
                                    request_id,
                                    delta: s,
                                },
                            );
                        }
                        leftover.drain(..valid_up_to);
                    }
                }
            }
            Err(_) => break,
        }
    }
    if !leftover.is_empty() {
        let s = String::from_utf8_lossy(&leftover).to_string();
        let _ = app.emit(
            "ai:chunk",
            AiChunkEvent {
                request_id,
                delta: s,
            },
        );
    }
}

#[tauri::command]
pub fn ai_cancel(state: State<'_, Arc<AiManager>>, request_id: u64) -> Result<(), String> {
    // Kill but keep the Child in the map: its reader thread reaps it (wait)
    // and, seeing the cancelled mark, emits nothing.
    if let Some(child) = state.children.lock().get_mut(&request_id) {
        let _ = child.kill();
        state.cancelled.lock().insert(request_id);
    }
    if let Some(flag) = state.api_cancels.lock().get(&request_id) {
        flag.store(true, Ordering::Relaxed);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn truncate_for_argv_keeps_head_and_newest_tail() {
        let msgs: Vec<ChatMessage> = (0..50)
            .map(|i| ChatMessage {
                role: "user".into(),
                content: format!("msg{i} {}", "é".repeat(5000)),
            })
            .collect();
        let p = build_chat_prompt(&msgs, "en");
        assert!(p.len() > 100 * 1024);
        let t = truncate_for_argv(&p, 100 * 1024);
        assert!(t.len() <= 100 * 1024);
        assert!(t.starts_with("You are an AI assistant"));
        assert!(t.contains("earlier conversation truncated"));
        assert!(t.contains("msg49"));
        assert!(!t.contains("msg0 "));
        assert_eq!(truncate_for_argv("short", 100), "short");
    }

    #[test]
    fn build_prompt_includes_command_and_output() {
        let p = build_prompt("ls -la", "total 12\ndrwx user", 0, "en");
        assert!(p.contains("ls -la"));
        assert!(p.contains("total 12"));
        assert!(p.contains("Exit code: 0"));
        assert!(p.contains("Explain"));
    }

    #[test]
    fn build_prompt_failure_path() {
        let p = build_prompt("cd nonexistent", "no such file", 1, "en");
        assert!(p.contains("Exit code: 1"));
        assert!(p.contains("failed"));
    }

    #[test]
    fn build_prompt_truncates_long_output() {
        let big: String = "x".repeat(MAX_OUTPUT_CHARS + 5000);
        let p = build_prompt("dump", &big, 0, "en");
        assert!(p.contains("[…output truncated]"));
    }

    /// The UI language — not the codebase's language — drives the answer.
    #[test]
    fn prompts_follow_the_ui_language() {
        assert!(build_prompt("ls", "", 0, "en").contains("Answer in English"));
        assert!(build_prompt("ls", "", 0, "fr").contains("Answer in French"));
        assert!(build_prompt("ls", "", 1, "ja").contains("Answer in Japanese"));
        // Regional tags and unknown codes still resolve.
        assert!(build_prompt("ls", "", 0, "pt-BR").contains("Answer in Portuguese"));
        assert!(build_prompt("ls", "", 0, "xx").contains("Answer in English"));
        let chat = build_chat_prompt(
            &[ChatMessage {
                role: "user".into(),
                content: "what is ls?".into(),
            }],
            "de",
        );
        assert!(chat.contains("in German"));
    }

    /// Captured verbatim from `claude -p "/usage"`. The percentages only
    /// appear when non-essential traffic is allowed — the same output without
    /// them must yield an empty list, not garbage.
    #[test]
    fn parses_plan_usage_windows() {
        let text = "You are currently using your subscription to power your Claude Code usage\n\
            \n\
            Current session: 6% used · resets Sep 30, 2:49pm (Europe/Paris)\n\
            Current week (all models): 3% used · resets Oct 5, 3:59pm (Europe/Paris)\n\
            Current week (Fable): 0% used · resets Oct 5, 4pm (Europe/Paris)\n\
            \n\
            What's contributing to your limits usage?\n\
            Last 24h · 142 requests · 9 sessions\n\
              92% of your usage was at >150k context\n\
              Top skills: /claude-api 5%\n";
        let w = parse_plan_windows(text);
        assert_eq!(w.len(), 3, "only the three limit lines, not the prose");
        assert_eq!(w[0].label, "Current session");
        assert_eq!(w[0].percent_used, 6);
        assert_eq!(w[0].resets, "Sep 30, 2:49pm (Europe/Paris)");
        assert_eq!(w[1].label, "Current week (all models)");
        assert_eq!(w[2].percent_used, 0);

        // The blocked variant: same command, no limit lines at all.
        let blocked = "You are currently using your subscription to power your Claude Code usage\n\
            \n\
            What's contributing to your limits usage?\n\
            Last 24h · 96 requests · 8 sessions\n\
              87% of your usage was at >150k context\n";
        assert!(parse_plan_windows(blocked).is_empty());
    }

    /// Lines captured verbatim from `claude -p … --output-format stream-json
    /// --verbose --include-partial-messages`. If the CLI renames a field these
    /// break here rather than silently emptying the pill.
    #[test]
    fn parses_claude_stream_json_events() {
        let line = |s: &str| serde_json::from_str::<serde_json::Value>(s).unwrap();

        let text = line(
            r#"{"type":"stream_event","event":{"type":"content_block_delta","index":0,
               "delta":{"type":"text_delta","text":"1"}},"session_id":"x"}"#,
        );
        match parse_cli_event(&text) {
            Some(CliEvent::Text(t)) => assert_eq!(t, "1"),
            _ => panic!("expected a text delta"),
        }

        let plan = line(
            r#"{"type":"rate_limit_event","rate_limit_info":{"status":"allowed",
               "resetsAt":1790772600,"rateLimitType":"five_hour",
               "isUsingOverage":false}}"#,
        );
        match parse_cli_event(&plan) {
            Some(CliEvent::Usage(u)) => {
                assert_eq!(u.plan_status.as_deref(), Some("allowed"));
                assert_eq!(u.plan_window.as_deref(), Some("five_hour"));
                assert_eq!(u.plan_resets_at, Some(1790772600));
                assert_eq!(u.cost_usd, None);
            }
            _ => panic!("expected plan usage"),
        }

        let result = line(
            r#"{"type":"result","total_cost_usd":0.0988765,
               "usage":{"input_tokens":2,"output_tokens":14,
                        "cache_read_input_tokens":13793,
                        "cache_creation_input_tokens":9162},
               "modelUsage":{"claude-opus-5[1m]":{"costUSD":0.0988765}}}"#,
        );
        match parse_cli_event(&result) {
            Some(CliEvent::Usage(u)) => {
                assert_eq!(u.cost_usd, Some(0.0988765));
                assert_eq!(u.input_tokens, Some(2));
                assert_eq!(u.output_tokens, Some(14));
                assert_eq!(u.cache_read_tokens, Some(13793));
                assert_eq!(u.model.as_deref(), Some("claude-opus-5[1m]"));
            }
            _ => panic!("expected result usage"),
        }

        // Event kinds we don't consume must be skipped, not mishandled: the
        // CLI emits several per call and adds more over time.
        assert!(parse_cli_event(&line(r#"{"type":"system","subtype":"init"}"#)).is_none());
        assert!(parse_cli_event(&line(r#"{"type":"assistant","message":{}}"#)).is_none());
        assert!(parse_cli_event(&line(
            r#"{"type":"stream_event","event":{"type":"message_stop"}}"#
        ))
        .is_none());
    }

    /// The frontend parses these; `aiErrorText` in `src/ai.ts` must keep up.
    #[test]
    fn errors_are_i18n_keys_not_sentences() {
        assert_eq!(err("noProvider"), "lume.err:noProvider");
        assert_eq!(err_arg("notInPath", "my-llm"), "lume.err:notInPath|my-llm");
    }

    #[test]
    fn generate_prompt_includes_cwd_and_listing() {
        let p = build_generate_prompt(
            "count the Rust lines",
            Some("/home/user/project"),
            Some("dirs: src-tauri/ src/\nfiles: package.json"),
        );
        assert!(p.contains("Current directory: /home/user/project"));
        assert!(p.contains("src-tauri/"));
        assert!(p.contains("When referring to a path"));
    }

    #[test]
    fn generate_prompt_omits_context_when_missing() {
        let p = build_generate_prompt("ls", None, None);
        assert!(!p.contains("Context:"));
        assert!(!p.contains("Current directory"));
    }

    #[test]
    fn chat_prompt_formats_conversation() {
        let p = build_chat_prompt(
            &[
                ChatMessage {
                    role: "user".into(),
                    content: "what is ls?".into(),
                },
                ChatMessage {
                    role: "assistant".into(),
                    content: "ls lists files.".into(),
                },
                ChatMessage {
                    role: "user".into(),
                    content: "and -la?".into(),
                },
            ],
            "en",
        );
        assert!(p.contains("[USER]"));
        assert!(p.contains("[ASSISTANT]"));
        assert!(p.contains("what is ls"));
        assert!(p.contains("and -la"));
    }

    #[test]
    fn explain_prompt_includes_selected_context() {
        let ctx = BlockContext {
            cwd: Some("/p/palr".into()),
            branch: Some("main".into()),
            previous: Some(PreviousBlock {
                command: "composer install".into(),
                output: Some(format!("{}END-OF-PREV", "x".repeat(5000))),
                exit_code: Some(1),
            }),
        };
        let p = build_prompt_with_context("php artisan migrate", "boom", 1, "en", &ctx);
        assert!(p.contains("Working directory: /p/palr"));
        assert!(p.contains("Git branch: main"));
        assert!(p.contains("composer install"));
        assert!(
            p.contains("END-OF-PREV"),
            "keeps the tail of the previous output"
        );
        assert!(p.contains("Its exit code: 1"));
        assert!(p.len() < 5000 + 1000);
        // No context → identical to the historical prompt.
        assert_eq!(
            build_prompt_with_context("ls", "", 0, "en", &BlockContext::default()),
            build_prompt("ls", "", 0, "en")
        );
        assert!(!build_prompt("ls", "", 0, "en").contains("Environment"));
    }

    #[test]
    fn failure_prompt_keeps_output_tail_and_asks_one_command() {
        let out = format!("HEAD{}TAIL-ERROR", "x".repeat(MAX_OUTPUT_CHARS + 10));
        let p = build_failure_prompt("make", &out, 2, "en", &BlockContext::default());
        assert!(p.contains("Exit code: 2"));
        assert!(p.contains("TAIL-ERROR"));
        assert!(!p.contains("HEAD"));
        assert!(p.contains("```sh"));
        assert!(p.contains("ONE corrected command"));
    }

    fn red(s: &str) -> String {
        redact_secrets(s).0
    }

    #[test]
    fn redacts_private_key_blocks() {
        let t = "before\n-----BEGIN RSA PRIVATE KEY-----\nMIIEabc\ndef\n-----END RSA PRIVATE KEY-----\nafter";
        let (o, n) = redact_secrets(t);
        assert_eq!(o, "before\n[REDACTED]\nafter");
        assert_eq!(n, 1);
        // Truncated block (no END marker).
        let (o, n) = redact_secrets("x\n-----BEGIN PRIVATE KEY-----\nMIIE");
        assert_eq!((o.as_str(), n), ("x\n[REDACTED]", 1));
    }

    #[test]
    fn redacts_known_token_shapes() {
        // Fixtures are split with concat! so secret scanners don't flag the
        // source: every value below is synthetic (AWS's documented example key,
        // sequential letters/digits), none is a real credential.
        let cases = [
            concat!("AKIA", "IOSFODNN7EXAMPLE"),
            concat!("ASIA", "IOSFODNN7EXAMPLE"),
            concat!("ghp_", "abcdefghijklmnopqrstuvwxyz0123456789"),
            concat!("gho_", "abcdefghijklmnopqrstuvwxyz0123456789"),
            concat!("ghu_", "abcdefghijklmnopqrstuvwxyz0123456789"),
            concat!("ghs_", "abcdefghijklmnopqrstuvwxyz0123456789"),
            concat!("ghr_", "abcdefghijklmnopqrstuvwxyz0123456789"),
            concat!(
                "github_pat_",
                "11ABCDEFG0abcdefghij_klmnopqrstuvwxyz0123456789"
            ),
            concat!("glpa", "t-abcdefghij0123456789"),
            concat!("xoxb", "-123456789012-abcdefghij"),
            concat!("xoxp", "-123456789012-abcdefghij"),
            concat!("sk-a", "bcdefghijklmnopqrstuvwxyz012345"),
            concat!("sk-proj-", "abcdefghijklmnopqrstuvwxyz012345"),
            concat!("sk-ant-", "api03-abcdefghijklmnopqrstuvwxyz012345"),
            concat!("AIza", "SyA1234567890abcdefghijklmnopqrstuv"),
            concat!("sk_l", "ive_abcdefghij0123456789"),
            concat!("rk_l", "ive_abcdefghij0123456789"),
            concat!(
                "eyJ",
                "hbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N"
            ),
        ];
        for c in cases {
            let (o, n) = redact_secrets(&format!("use {c} now"));
            assert_eq!(o, "use [REDACTED] now", "case {c}");
            assert_eq!(n, 1, "case {c}");
        }
    }

    #[test]
    fn redacts_authorization_headers_keeping_the_scheme() {
        assert_eq!(
            red("curl -H 'Authorization: Bearer abc123def456' x"),
            "curl -H 'Authorization: Bearer [REDACTED]' x"
        );
        assert_eq!(
            red("Authorization: Basic dXNlcjpwYXNz"),
            "Authorization: Basic [REDACTED]"
        );
    }

    #[test]
    fn redacts_only_the_password_of_url_credentials() {
        assert_eq!(
            red("git clone https://hugo:s3cr3tpass@github.com/x/y.git"),
            "git clone https://hugo:[REDACTED]@github.com/x/y.git"
        );
        assert_eq!(red("ssh://git@host:22/repo"), "ssh://git@host:22/repo");
    }

    #[test]
    fn redacts_keyed_assignments_keeping_the_key() {
        assert_eq!(red("DB_PASSWORD=hunter2hunter2"), "DB_PASSWORD=[REDACTED]");
        assert_eq!(
            red("export API_KEY=abcdef123456"),
            "export API_KEY=[REDACTED]"
        );
        assert_eq!(red("secret: topsecretvalue"), "secret: [REDACTED]");
        assert_eq!(
            red(r#"{"access_token": "abc-def-ghi-jkl", "id": 4}"#),
            r#"{"access_token": "[REDACTED]", "id": 4}"#
        );
        // A literal "\n" (printf/echo argument) ends the value: the rest of
        // the command stays readable and the next secret is caught on its own.
        assert_eq!(
            red(
                r#"printf "DB_PASSWORD=hunter2hunter2\nAPI=ghp_abcdefghijklmnopqrstuvwxyz0123456789\nok""#
            ),
            r#"printf "DB_PASSWORD=[REDACTED]\nAPI=[REDACTED]\nok""#
        );
        assert_eq!(
            red("MY_PRIVATE_KEY='abc def ghi'"),
            "MY_PRIVATE_KEY='[REDACTED]'"
        );
        assert_eq!(red("SESSION_ID=abcdef123"), "SESSION_ID=[REDACTED]");
        assert_eq!(red("--passwd=abcdefgh"), "--passwd=[REDACTED]");
        assert_eq!(redact_secrets("a_credential=abcdefg b_auth=hijklmn").1, 2);
    }

    #[test]
    fn does_not_redact_harmless_text() {
        for t in [
            "commit 3f2b8c1d9e0a4b5c6d7e8f9a0b1c2d3e4f5a6b7c",
            "id 550e8400-e29b-41d4-a716-446655440000",
            "password=$PASS",
            "password=${PASS}",
            "TOKEN=[REDACTED]",
            "password=abc",
            "author: Jean-Pierre Martin",
            "Authentication: succeeded",
            "ls -la /home/hugo && echo ok",
            "task-force-with-a-very-long-name-here",
        ] {
            let (o, n) = redact_secrets(t);
            assert_eq!((o.as_str(), n), (t, 0), "case {t}");
        }
    }
}
