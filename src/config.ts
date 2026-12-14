import { invoke } from "@tauri-apps/api/core";

export type Theme = {
  background: string;
  foreground: string;
  cursor: string;
  selection: string;
  accent: string;
  black: string;
  red: string;
  green: string;
  yellow: string;
  blue: string;
  magenta: string;
  cyan: string;
  white: string;
  brightBlack: string;
  brightRed: string;
  brightGreen: string;
  brightYellow: string;
  brightBlue: string;
  brightMagenta: string;
  brightCyan: string;
  brightWhite: string;
};

export type FontWeight = "normal" | "500" | "600" | "bold";

export type CursorStyle = "block" | "bar" | "underline";

export type Appearance = {
  fontFamily: string;
  fontSize: number;
  cursorBlink: boolean;
  cursorStyle: CursorStyle;
  scrollback: number;
  /** Row height as a multiple of the font height (1.0 to 2.0). */
  lineHeight: number;
  /** Extra horizontal space per cell, in px (-2 to 10). */
  letterSpacing: number;
  fontWeight: FontWeight;
  fontWeightBold: FontWeight;
  /** Bold text in ANSI colors 0-7 uses the bright 8-15 variants. */
  boldIsBright: boolean;
  /** Programming ligatures (Linux native renderer only for now). */
  ligatures: boolean;
  theme: Theme;
};

export type BehaviorConfig = {
  /** Focus the hovered pane without clicking (focus follows mouse). */
  focusFollowsMouse: boolean;
  /** Show the active pane's git branch on its tab. */
  showGitBranch: boolean;
  /** Keep each pane's recent command blocks across restarts. */
  persistBlocks: boolean;
};

export type RemoteSettings = {
  /** Preferred listening port (a free one is used if it's taken). */
  port: number;
  /** Open the cloudflared Internet tunnel automatically when installed. */
  autoTunnel: boolean;
  /** Listen on the local network. Off: only the Internet tunnel can reach this Lume. */
  lanAccess: boolean;
};

export type HistorySettings = {
  enabled: boolean;
  /** `*`/`?` patterns (case-insensitive) never recorded. */
  ignore: string[];
};

export type WorkspaceSettings = {
  /** Startup commands when opening a workspace. */
  runCommands: "always" | "ask" | "never";
};

export type SshSettings = {
  tmuxSession: string;
  tmuxByDefault: boolean;
};

export type ShellConfig = {
  program: string | null;
  args: string[];
};

export type NotificationsConfig = {
  /** Fire a desktop notification when a long command finishes unfocused. */
  enabled: boolean;
  /** Minimum command duration (seconds) before notifying. */
  minDurationSec: number;
  /** Play a sound with the notification. */
  sound: boolean;
};

export type AiConfig = {
  /** Active provider id: "claude" | "codex" | "custom". */
  provider: string;
  /** Optional model override for Claude (empty = default). */
  claudeModel: string;
  /** Optional model override for Codex (empty = default). */
  codexModel: string;
  /** API key for Codex, injected as OPENAI_API_KEY (optional). */
  codexApiKey: string;
  /** Custom CLI provider. */
  customCommand: string;
  customArgs: string[];
  customApiKey: string;
  customKeyEnv: string;
  /** API (OpenAI-compatible) providers. */
  openaiApiKey: string;
  openaiModel: string;
  deepseekApiKey: string;
  deepseekModel: string;
  apiBaseUrl: string;
  apiApiKey: string;
  apiModel: string;
  /** Mask secrets in every text sent to the AI provider. */
  redactSecrets: boolean;
  /** Explain a failed command automatically. */
  autoExplainFailures: boolean;
};

export type FileTreeConfig = {
  /** Command templates for the file-tree context menu. `{path}` is replaced
   *  (POSIX-quoted) by the clicked entry's path. */
  dirList: string;
  dirOpen: string;
  fileView: string;
  fileEdit: string;
  fileOpen: string;
};

export type Config = {
  appearance: Appearance;
  behavior: BehaviorConfig;
  shell: ShellConfig;
  notifications: NotificationsConfig;
  ai: AiConfig;
  fileTree: FileTreeConfig;
  remote: RemoteSettings;
  history: HistorySettings;
  workspaces: WorkspaceSettings;
  ssh: SshSettings;
  /** UI language code ("en", "fr", …). */
  language: string;
  /** Action id → key combo overrides for remappable shortcuts. */
  keybindings: Record<string, string>;
};

export function loadConfig(): Promise<Config> {
  return invoke<Config>("get_config");
}

export function saveConfig(config: Config): Promise<void> {
  return invoke<void>("save_config", { config });
}

export const DEFAULT_THEME: Theme = {
  background: "#0e1014",
  foreground: "#e6e6e6",
  cursor: "#e6e6e6",
  selection: "#3a4150",
  accent: "#4ea1ff",
  black: "#2c303a",
  red: "#ff5c8d",
  green: "#56d364",
  yellow: "#e3b341",
  blue: "#4ea1ff",
  magenta: "#c678dd",
  cyan: "#56b6c2",
  white: "#c0c4ce",
  brightBlack: "#525866",
  brightRed: "#ff7ba0",
  brightGreen: "#7ce081",
  brightYellow: "#f0c674",
  brightBlue: "#73b5ff",
  brightMagenta: "#d49eea",
  brightCyan: "#7fc8d3",
  brightWhite: "#e6e9f0",
};

export const DEFAULT_CONFIG: Config = {
  appearance: {
    fontFamily:
      'Menlo, "DejaVu Sans Mono", "Liberation Mono", Consolas, monospace',
    fontSize: 14,
    cursorBlink: true,
    cursorStyle: "block",
    scrollback: 5000,
    lineHeight: 1,
    letterSpacing: 0,
    fontWeight: "normal",
    fontWeightBold: "bold",
    boldIsBright: true,
    ligatures: false,
    theme: DEFAULT_THEME,
  },
  behavior: { focusFollowsMouse: false, showGitBranch: true, persistBlocks: true },
  shell: { program: null, args: [] },
  notifications: { enabled: true, minDurationSec: 10, sound: true },
  ai: {
    provider: "claude",
    claudeModel: "",
    codexModel: "",
    codexApiKey: "",
    customCommand: "",
    customArgs: ["{prompt}"],
    customApiKey: "",
    customKeyEnv: "",
    openaiApiKey: "",
    openaiModel: "",
    deepseekApiKey: "",
    deepseekModel: "",
    apiBaseUrl: "",
    apiApiKey: "",
    apiModel: "",
    redactSecrets: true,
    autoExplainFailures: false,
  },
  fileTree: {
    dirList: "ls -la {path}",
    dirOpen: "${EDITOR:-nano} {path}",
    fileView: "cat {path}",
    fileEdit: "nano {path}",
    fileOpen: "${EDITOR:-nano} {path}",
  },
  remote: { port: 4530, autoTunnel: true, lanAccess: true },
  history: {
    enabled: true,
    ignore: ["*password*", "*passwd*", "*secret*", "*token*", "*api_key*", "*apikey*"],
  },
  workspaces: { runCommands: "always" },
  ssh: { tmuxSession: "lume", tmuxByDefault: false },
  language: "en",
  keybindings: {},
};

export function exportConfig(config: Config, path: string): Promise<void> {
  return invoke<void>("export_config", { path, config });
}

export function importConfig(path: string): Promise<Config> {
  return invoke<Config>("import_config", { path });
}

import type { ITheme } from "@xterm/xterm";

export function toXtermTheme(t: Theme): ITheme {
  return {
    background: t.background,
    foreground: t.foreground,
    cursor: t.cursor,
    cursorAccent: t.background,
    selectionBackground: t.selection,
    black: t.black,
    red: t.red,
    green: t.green,
    yellow: t.yellow,
    blue: t.blue,
    magenta: t.magenta,
    cyan: t.cyan,
    white: t.white,
    brightBlack: t.brightBlack,
    brightRed: t.brightRed,
    brightGreen: t.brightGreen,
    brightYellow: t.brightYellow,
    brightBlue: t.brightBlue,
    brightMagenta: t.brightMagenta,
    brightCyan: t.brightCyan,
    brightWhite: t.brightWhite,
  };
}
