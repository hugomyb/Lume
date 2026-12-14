//! Remote control: a small HTTP + WebSocket server that mirrors and lets you
//! drive this Lume's terminals from another device (phone, browser, or
//! another Lume — see remote_client.rs), on the LAN or through a cloudflared
//! quick tunnel.
//!
//! Security model: opt-in (off by default). Devices are *paired* once by
//! scanning a QR code whose URL fragment carries a one-time secret (10 min,
//! single use); each paired device then holds its own key, can be revoked
//! from the desktop, and every byte after the handshake is end-to-end
//! encrypted (remote_proto.rs) — plain-HTTP LAN sniffers and the tunnel
//! provider only ever see ciphertext. The HTML page itself is public: it's
//! static code, and holds no secret until a device pairs.

use std::collections::HashMap;
use std::net::TcpListener as StdTcpListener;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        State as AxState,
    },
    response::{Html, IntoResponse, Response},
    routing::get,
    Router,
};
use futures_util::{SinkExt, StreamExt};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State};
use tokio::sync::{broadcast, mpsc, oneshot, watch};

use crate::config::Config;
use crate::pty::{pty_cwd, PtyManager};
use crate::remote_proto as proto;
use crate::remote_store as store;

/// How long a pairing QR code stays valid.
const PAIRING_TTL: Duration = Duration::from_secs(10 * 60);
/// A client must finish the handshake within this delay.
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
/// Connections still in the (unauthenticated) handshake, all clients together:
/// beyond this, new sockets are dropped right away.
const MAX_PENDING_HANDSHAKES: usize = 16;
/// WebSocket message / frame cap. Every legitimate frame is tiny (a sealed
/// keystroke chunk, a resize, a pairing request); this bounds what an
/// unauthenticated peer can make us buffer.
const MAX_WS_MESSAGE: usize = 64 * 1024;

/// One controllable terminal exposed to remote clients (a pane).
#[derive(Clone, Serialize, Deserialize)]
pub struct TabInfo {
    pub id: u64,
    pub title: String,
}

struct Pairing {
    secret: [u8; proto::KEY_LEN],
    expires: Instant,
}

/// A live, authenticated remote connection.
struct Conn {
    device_id: String,
    /// The pty this connection is bridged to — chosen per connection, so two
    /// devices can watch two different terminals.
    target: watch::Sender<Option<u64>>,
    kill: broadcast::Sender<()>,
}

/// Sends an event to the desktop frontend (abstracted for tests).
type EmitFn = Arc<dyn Fn(&str, serde_json::Value) + Send + Sync>;

pub struct RemoteState {
    inner: Mutex<RemoteInner>,
    /// Target for NEW connections (the desktop's active pane at share time).
    default_target: watch::Sender<Option<u64>>,
    /// The panes remote clients can switch between.
    tabs_tx: watch::Sender<Vec<TabInfo>>,
    /// Number of currently-connected remote clients.
    clients: Arc<AtomicUsize>,
    pairing: Arc<Mutex<Option<Pairing>>>,
    conns: Arc<Mutex<HashMap<u64, Conn>>>,
}

struct RemoteInner {
    running: bool,
    port: u16,
    shutdown: Option<oneshot::Sender<()>>,
    /// Aborts live WebSocket bridges on stop: axum's graceful shutdown only
    /// stops accepting NEW connections — upgraded sockets outlive it, so
    /// without this an already-connected client keeps driving the terminal.
    kill: Option<broadcast::Sender<()>>,
    /// cloudflared quick-tunnel child (cross-network public URL).
    tunnel_child: Option<std::process::Child>,
    /// Public https base URL once the tunnel is up; None until then.
    public_base: Arc<Mutex<Option<String>>>,
    tunnel_requested: bool,
    /// Listening on all interfaces (true) or loopback only.
    lan_access: bool,
}

impl RemoteState {
    pub fn new() -> Self {
        let (default_target, _rx) = watch::channel(None);
        let (tabs_tx, _trx) = watch::channel(Vec::new());
        Self {
            tabs_tx,
            inner: Mutex::new(RemoteInner {
                running: false,
                port: 0,
                shutdown: None,
                kill: None,
                tunnel_child: None,
                public_base: Arc::new(Mutex::new(None)),
                tunnel_requested: false,
                lan_access: true,
            }),
            default_target,
            clients: Arc::new(AtomicUsize::new(0)),
            pairing: Arc::new(Mutex::new(None)),
            conns: Arc::new(Mutex::new(HashMap::new())),
        }
    }
}

impl RemoteState {
    /// Stop the tunnel child and cut live clients (app exit).
    pub fn shutdown(&self) {
        let mut inner = self.inner.lock();
        if let Some(kill) = inner.kill.take() {
            let _ = kill.send(());
        }
        if let Some(mut child) = inner.tunnel_child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

#[derive(Clone)]
struct AppState {
    pty: Arc<PtyManager>,
    default_target: watch::Sender<Option<u64>>,
    tabs_tx: watch::Sender<Vec<TabInfo>>,
    clients: Arc<AtomicUsize>,
    /// Subscribed by each bridge; fired by `remote_stop` to force-close it.
    kill_tx: broadcast::Sender<()>,
    pairing: Arc<Mutex<Option<Pairing>>>,
    conns: Arc<Mutex<HashMap<u64, Conn>>>,
    next_conn: Arc<AtomicU64>,
    server_id: String,
    server_name: String,
    /// To signal the desktop frontend (e.g. "create a new tab" from the phone).
    emit: EmitFn,
    /// Live connections that haven't authenticated yet.
    pending: Arc<AtomicUsize>,
    /// Appearance for the served page (cursor, theme).
    config: Arc<Mutex<Config>>,
}

/// Increments the live-client count for the lifetime of a connection.
struct ClientGuard(Arc<AtomicUsize>);
impl ClientGuard {
    fn new(c: Arc<AtomicUsize>) -> Self {
        c.fetch_add(1, Ordering::Relaxed);
        ClientGuard(c)
    }
}
impl Drop for ClientGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceInfo {
    pub id: String,
    pub name: String,
    pub created: i64,
    pub last_seen: Option<i64>,
    /// Live connections of this device right now.
    pub connections: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteInfo {
    pub running: bool,
    pub port: u16,
    pub ip: String,
    /// Whether the server listens on the LAN (`remote.lanAccess`). When false
    /// `url` and `pair_url` are empty / None: only the tunnel is reachable.
    pub lan_access: bool,
    /// LAN URL (same network), without pairing secret.
    pub url: String,
    /// LAN URL carrying the current pairing secret (for the QR code), while a
    /// pairing is open.
    pub pair_url: Option<String>,
    /// Public cross-network URL via cloudflared, once it's up.
    pub public_url: Option<String>,
    pub public_pair_url: Option<String>,
    /// Seconds left on the current pairing code.
    pub pairing_expires_in: Option<u64>,
    /// Whether a tunnel was requested for this session.
    pub tunnel_requested: bool,
    /// Whether `cloudflared` is installed (so the UI can offer cross-network).
    pub tunnel_available: bool,
    /// Number of remote clients currently connected.
    pub clients: usize,
    pub devices: Vec<DeviceInfo>,
    /// This Lume's name, as shown to clients.
    pub server_name: String,
}

fn pairing_fragment(remote: &RemoteState) -> Option<(String, u64)> {
    let mut p = remote.pairing.lock();
    match p.as_ref() {
        Some(pa) if pa.expires > Instant::now() => Some((
            format!("#p={}", proto::b64url(&pa.secret)),
            pa.expires
                .saturating_duration_since(Instant::now())
                .as_secs(),
        )),
        Some(_) => {
            *p = None;
            None
        }
        None => None,
    }
}

fn info(remote: &RemoteState, inner: &RemoteInner, tunnel_available: bool) -> RemoteInfo {
    let ip = if inner.lan_access {
        local_ip().unwrap_or_else(|| "127.0.0.1".to_string())
    } else {
        "127.0.0.1".to_string()
    };
    let url = if inner.running && inner.lan_access {
        format!("http://{}:{}/", ip, inner.port)
    } else {
        String::new()
    };
    let public_url = inner.public_base.lock().clone().map(|b| format!("{b}/"));
    let frag = if inner.running {
        pairing_fragment(remote)
    } else {
        None
    };
    let mut per_device: HashMap<String, usize> = HashMap::new();
    for c in remote.conns.lock().values() {
        *per_device.entry(c.device_id.clone()).or_default() += 1;
    }
    let mut devices: Vec<DeviceInfo> = store::devices()
        .into_iter()
        .map(|d| DeviceInfo {
            connections: per_device.get(&d.id).copied().unwrap_or(0),
            id: d.id,
            name: d.name,
            created: d.created,
            last_seen: d.last_seen,
        })
        .collect();
    devices.sort_by(|a, b| {
        b.last_seen
            .unwrap_or(b.created)
            .cmp(&a.last_seen.unwrap_or(a.created))
    });
    RemoteInfo {
        running: inner.running,
        port: inner.port,
        ip,
        lan_access: inner.lan_access,
        pair_url: frag
            .as_ref()
            .filter(|_| !url.is_empty())
            .map(|(f, _)| format!("{url}{f}")),
        public_pair_url: match (&public_url, &frag) {
            (Some(u), Some((f, _))) => Some(format!("{u}{f}")),
            _ => None,
        },
        pairing_expires_in: frag.map(|(_, s)| s),
        url,
        public_url,
        tunnel_requested: inner.tunnel_requested,
        tunnel_available,
        clients: remote.clients.load(Ordering::Relaxed),
        devices,
        server_name: store::host_name(),
    }
}

/// Platform binary name.
fn exe_name() -> &'static str {
    if cfg!(windows) {
        "cloudflared.exe"
    } else {
        "cloudflared"
    }
}

/// Lume-owned install directory for the bundled cloudflared, per OS.
fn lume_bin_dir() -> Option<String> {
    if cfg!(windows) {
        std::env::var("LOCALAPPDATA")
            .ok()
            .map(|d| format!("{d}\\lume\\bin"))
    } else if cfg!(target_os = "macos") {
        std::env::var("HOME")
            .ok()
            .map(|h| format!("{h}/Library/Application Support/lume/bin"))
    } else {
        std::env::var("HOME")
            .ok()
            .map(|h| format!("{h}/.local/share/lume/bin"))
    }
}

/// Resolve the `cloudflared` binary. The GUI process's PATH can be minimal, so
/// check well-known install locations before falling back to a PATH lookup.
fn cloudflared_bin() -> String {
    let name = exe_name();
    if let Some(dir) = lume_bin_dir() {
        let p = format!("{dir}/{name}");
        if std::path::Path::new(&p).is_file() {
            return p;
        }
    }
    if let Ok(home) = std::env::var("HOME") {
        let p = format!("{home}/.local/bin/{name}");
        if std::path::Path::new(&p).is_file() {
            return p;
        }
    }
    for d in ["/usr/local/bin", "/usr/bin", "/opt/homebrew/bin"] {
        let p = format!("{d}/{name}");
        if std::path::Path::new(&p).is_file() {
            return p;
        }
    }
    name.to_string()
}

/// Last probe of `cloudflared --version` and when it ran.
static CF_PROBE: Mutex<Option<(Instant, bool)>> = Mutex::new(None);
const CF_PROBE_TTL: Duration = Duration::from_secs(30);

/// Cached [`cloudflared_available`]: the UI polls the status every 2 s, which
/// must not spawn a process each time. Blocking on a cache miss — call it
/// from `spawn_blocking`, and never with a lock held.
fn cloudflared_available_cached() -> bool {
    if let Some((at, v)) = *CF_PROBE.lock() {
        if at.elapsed() < CF_PROBE_TTL {
            return v;
        }
    }
    let v = cloudflared_available();
    *CF_PROBE.lock() = Some((Instant::now(), v));
    v
}

/// Last known availability, never probing (for the commands that can't block).
fn cloudflared_last_known() -> bool {
    CF_PROBE.lock().map(|(_, v)| v).unwrap_or(false)
}

/// Is `cloudflared` available (on PATH or a known location)?
fn cloudflared_available() -> bool {
    let mut cmd = std::process::Command::new(cloudflared_bin());
    cmd.arg("--version")
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    crate::env_fix::no_window(&mut cmd);
    cmd.status().map(|s| s.success()).unwrap_or(false)
}

/// Extract a `https://*.trycloudflare.com` base URL from a cloudflared log line.
fn extract_trycloudflare(line: &str) -> Option<String> {
    let pos = line.find("https://")?;
    let rest = &line[pos..];
    let end = rest.find(|c: char| c.is_whitespace()).unwrap_or(rest.len());
    let base = &rest[..end];
    if base.contains(".trycloudflare.com") {
        Some(base.to_string())
    } else {
        None
    }
}

/// Best-effort LAN IP: open a UDP socket "to" a public address (no packets are
/// actually sent) and read which local interface the OS picked.
fn local_ip() -> Option<String> {
    let sock = std::net::UdpSocket::bind("0.0.0.0:0").ok()?;
    sock.connect("8.8.8.8:80").ok()?;
    sock.local_addr().ok().map(|a| a.ip().to_string())
}

/// Spawn a cloudflared quick tunnel pointing at the local server. A reader
/// thread scans its output for the public trycloudflare URL and stores its
/// base. Returns the child for later kill, or None if cloudflared isn't
/// available / failed to start.
fn start_tunnel(port: u16, public_base: Arc<Mutex<Option<String>>>) -> Option<std::process::Child> {
    use std::io::{BufRead, BufReader};
    use std::process::{Command, Stdio};

    let mut cmd = Command::new(cloudflared_bin());
    cmd.args([
        "tunnel",
        "--no-autoupdate",
        "--url",
        &format!("http://127.0.0.1:{port}"),
    ])
    .stdout(Stdio::piped())
    .stderr(Stdio::piped());
    crate::env_fix::no_window(&mut cmd);
    let mut child = cmd.spawn().ok()?;

    // cloudflared prints the URL to stderr; read both streams to be safe.
    let mut readers: Vec<Box<dyn std::io::Read + Send>> = Vec::new();
    if let Some(out) = child.stdout.take() {
        readers.push(Box::new(out));
    }
    if let Some(err) = child.stderr.take() {
        readers.push(Box::new(err));
    }
    // The URL is captured as soon as cloudflared prints it, but the tunnel
    // isn't reachable until a few seconds later (QUIC connection registers).
    // Publishing the URL too early causes Cloudflare error 1033. So we hold the
    // captured URL in `pending` and only publish it once a "registered tunnel
    // connection" log line appears (with an 8s fallback for log wording drift).
    let pending: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    for r in readers {
        let public_base = public_base.clone();
        let pending = pending.clone();
        std::thread::spawn(move || {
            let reader = BufReader::new(r);
            // Keep reading to the end — if we stop draining cloudflared's pipe
            // it blocks/dies on its next write and the tunnel drops.
            for line in reader.lines().map_while(Result::ok) {
                if pending.lock().is_none() {
                    if let Some(base) = extract_trycloudflare(&line) {
                        *pending.lock() = Some(base);
                    }
                }
                let low = line.to_lowercase();
                if low.contains("registered tunnel connection")
                    || low.contains("connection registered")
                    || low.contains("registered tunnel")
                {
                    if let Some(u) = pending.lock().clone() {
                        let mut pu = public_base.lock();
                        if pu.is_none() {
                            *pu = Some(u);
                        }
                    }
                }
            }
        });
    }
    // Fallback: publish after a delay in case the "registered" wording changes.
    {
        let public_base = public_base.clone();
        let pending = pending.clone();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_secs(8));
            if let Some(u) = pending.lock().clone() {
                let mut pu = public_base.lock();
                if pu.is_none() {
                    *pu = Some(u);
                }
            }
        });
    }
    Some(child)
}

#[tauri::command]
pub async fn remote_status(remote: State<'_, Arc<RemoteState>>) -> Result<RemoteInfo, String> {
    // The probe spawns a process: off the main thread and before taking the lock.
    let available = tauri::async_runtime::spawn_blocking(cloudflared_available_cached)
        .await
        .map_err(|e| e.to_string())?;
    let inner = remote.inner.lock();
    Ok(info(&remote, &inner, available))
}

/// Open a fresh pairing code (QR) — e.g. to add another device. Replaces any
/// pending one.
#[tauri::command]
pub fn remote_new_pairing(remote: State<'_, Arc<RemoteState>>) -> RemoteInfo {
    *remote.pairing.lock() = Some(Pairing {
        secret: proto::random(),
        expires: Instant::now() + PAIRING_TTL,
    });
    let inner = remote.inner.lock();
    info(&remote, &inner, cloudflared_last_known())
}

/// Forget a paired device and cut its live connections.
#[tauri::command]
pub fn remote_revoke_device(
    remote: State<'_, Arc<RemoteState>>,
    id: String,
) -> Result<RemoteInfo, String> {
    store::remove_device(&id)?;
    for c in remote.conns.lock().values() {
        if c.device_id == id {
            let _ = c.kill.send(());
        }
    }
    let inner = remote.inner.lock();
    Ok(info(&remote, &inner, cloudflared_last_known()))
}

/// Point remote clients at a pty. With `conn`, only that connection (the one
/// that asked for a new tab); without, the default for future connections —
/// and for live ones that have no target yet.
#[tauri::command]
pub fn remote_set_target(
    remote: State<'_, Arc<RemoteState>>,
    pty_id: Option<u64>,
    conn: Option<u64>,
) {
    match conn {
        Some(c) => {
            if let Some(conn) = remote.conns.lock().get(&c) {
                let _ = conn.target.send_replace(pty_id);
            }
        }
        None => {
            let _ = remote.default_target.send_replace(pty_id);
            for c in remote.conns.lock().values() {
                if c.target.borrow().is_none() {
                    let _ = c.target.send_replace(pty_id);
                }
            }
        }
    }
}

/// Publish the list of panes remote clients can switch between. Called by the
/// desktop whenever tabs/titles/panes change. A connection whose target no
/// longer exists falls back to the first pane so it isn't stuck.
#[tauri::command]
pub fn remote_set_tabs(remote: State<'_, Arc<RemoteState>>, tabs: Vec<TabInfo>) {
    let first = tabs.first().map(|t| t.id);
    let valid = |id: Option<u64>| id.is_some_and(|id| tabs.iter().any(|t| t.id == id));
    if !valid(*remote.default_target.borrow()) {
        let _ = remote.default_target.send_replace(first);
    }
    for c in remote.conns.lock().values() {
        if !valid(*c.target.borrow()) {
            let _ = c.target.send_replace(first);
        }
    }
    let _ = remote.tabs_tx.send_replace(tabs);
}

#[tauri::command]
pub fn remote_stop(remote: State<'_, Arc<RemoteState>>) -> RemoteInfo {
    let mut inner = remote.inner.lock();
    if let Some(tx) = inner.shutdown.take() {
        let _ = tx.send(());
    }
    // Disconnect every live client — stopping the share must revoke access.
    if let Some(kill) = inner.kill.take() {
        let _ = kill.send(());
    }
    if let Some(mut child) = inner.tunnel_child.take() {
        let _ = child.kill();
        // Reap it, or it lingers as a zombie until Lume exits.
        std::thread::spawn(move || {
            let _ = child.wait();
        });
    }
    *inner.public_base.lock() = None;
    *remote.pairing.lock() = None;
    inner.running = false;
    inner.tunnel_requested = false;
    info(&remote, &inner, cloudflared_last_known())
}

#[tauri::command]
pub fn remote_start(
    app: AppHandle,
    remote: State<'_, Arc<RemoteState>>,
    pty: State<'_, Arc<PtyManager>>,
    config: State<'_, Arc<Mutex<Config>>>,
    port: u16,
    tunnel: bool,
) -> Result<RemoteInfo, String> {
    let lan_access = config.lock().remote.lan_access;
    let mut inner = remote.inner.lock();
    if inner.running {
        return Ok(info(&remote, &inner, cloudflared_last_known()));
    }
    // NOTE: the client counter is NOT reset here — clients from a previous
    // session decrement it on disconnect, and zeroing it would underflow.

    // If the preferred port is taken (e.g. a leftover Lume instance still owns
    // it), fall back to any free port instead of failing — the actual port is
    // reported back and used to build the share URL.
    // Loopback only when LAN access is off: the cloudflared tunnel dials
    // 127.0.0.1 and keeps working.
    let bind_host = if lan_access { "0.0.0.0" } else { "127.0.0.1" };
    let std_listener = StdTcpListener::bind((bind_host, port))
        .or_else(|_| StdTcpListener::bind((bind_host, 0)))
        .map_err(|e| format!("bind: {e}"))?;
    let actual_port = std_listener.local_addr().map_err(|e| e.to_string())?.port();

    let (kill_tx, _) = broadcast::channel::<()>(1);
    let emit: EmitFn = {
        let app = app.clone();
        Arc::new(move |event: &str, payload: serde_json::Value| {
            let _ = app.emit(event, payload);
        })
    };
    let state = AppState {
        pty: pty.inner().clone(),
        default_target: remote.default_target.clone(),
        tabs_tx: remote.tabs_tx.clone(),
        clients: remote.clients.clone(),
        kill_tx: kill_tx.clone(),
        pairing: remote.pairing.clone(),
        conns: remote.conns.clone(),
        next_conn: Arc::new(AtomicU64::new(1)),
        server_id: store::server_id(),
        server_name: store::host_name(),
        emit,
        pending: Arc::new(AtomicUsize::new(0)),
        config: config.inner().clone(),
    };
    let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
    serve(std_listener, state, shutdown_rx)?;

    inner.running = true;
    inner.port = actual_port;
    inner.shutdown = Some(shutdown_tx);
    inner.kill = Some(kill_tx);
    inner.tunnel_requested = tunnel;
    inner.lan_access = lan_access;
    *inner.public_base.lock() = None;
    inner.tunnel_child = None;
    // A share always opens with a fresh QR code.
    *remote.pairing.lock() = Some(Pairing {
        secret: proto::random(),
        expires: Instant::now() + PAIRING_TTL,
    });
    if tunnel {
        let public_base = inner.public_base.clone();
        inner.tunnel_child = start_tunnel(actual_port, public_base);
    }
    Ok(info(&remote, &inner, cloudflared_last_known()))
}

fn serve(
    std_listener: StdTcpListener,
    state: AppState,
    shutdown_rx: oneshot::Receiver<()>,
) -> Result<(), String> {
    std_listener
        .set_nonblocking(true)
        .map_err(|e| e.to_string())?;
    let app = Router::new()
        .route("/", get(index))
        .route("/ws", get(ws_handler))
        .route(
            "/favicon.ico",
            get(|| async { axum::http::StatusCode::NO_CONTENT }),
        )
        .with_state(state);
    tauri::async_runtime::spawn(async move {
        let listener = match tokio::net::TcpListener::from_std(std_listener) {
            Ok(l) => l,
            Err(_) => return,
        };
        let _ = axum::serve(listener, app)
            .with_graceful_shutdown(async move {
                let _ = shutdown_rx.await;
            })
            .await;
    });
    Ok(())
}

async fn index(AxState(st): AxState<AppState>) -> Response {
    Html(render_index(&st.config.lock().appearance)).into_response()
}

/// The page with this Lume's cursor + theme injected into its xterm options.
fn render_index(a: &crate::config::AppearanceConfig) -> String {
    let t = &a.theme;
    let style = match a.cursor_style.as_str() {
        s @ ("block" | "bar" | "underline") => s,
        _ => "block",
    };
    let opts = serde_json::json!({
        "cursorBlink": a.cursor_blink,
        "cursorStyle": style,
        "theme": {
            "background": t.background, "foreground": t.foreground,
            "cursor": t.cursor, "selectionBackground": t.selection,
            "black": t.black, "red": t.red, "green": t.green, "yellow": t.yellow,
            "blue": t.blue, "magenta": t.magenta, "cyan": t.cyan, "white": t.white,
            "brightBlack": t.bright_black, "brightRed": t.bright_red,
            "brightGreen": t.bright_green, "brightYellow": t.bright_yellow,
            "brightBlue": t.bright_blue, "brightMagenta": t.bright_magenta,
            "brightCyan": t.bright_cyan, "brightWhite": t.bright_white,
        },
    });
    // Embedded in a <script>: keep a stray "</script>" in a value inert.
    let json = opts.to_string().replace('<', "\\u003c");
    INDEX_HTML.replace("__LUME_TERM_OPTS__", &json)
}

async fn ws_handler(ws: WebSocketUpgrade, AxState(st): AxState<AppState>) -> Response {
    ws.max_message_size(MAX_WS_MESSAGE)
        .max_frame_size(MAX_WS_MESSAGE)
        .on_upgrade(move |socket| bridge(socket, st))
}

/// Counts a connection as "unauthenticated" until dropped.
struct PendingGuard(Arc<AtomicUsize>);
impl PendingGuard {
    fn try_new(c: &Arc<AtomicUsize>) -> Option<Self> {
        let prev = c.fetch_add(1, Ordering::AcqRel);
        let g = PendingGuard(c.clone());
        // Dropping `g` on refusal gives the slot back.
        (prev < MAX_PENDING_HANDSHAKES).then_some(g)
    }
}
impl Drop for PendingGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}

type WsSink = futures_util::stream::SplitSink<WebSocket, Message>;
type WsStream = futures_util::stream::SplitStream<WebSocket>;

async fn send_json(sender: &mut WsSink, v: serde_json::Value) -> Option<()> {
    sender.send(Message::Text(v.to_string().into())).await.ok()
}

/// Next JSON text frame of the handshake (None on close / binary / garbage).
async fn next_json(receiver: &mut WsStream) -> Option<serde_json::Value> {
    loop {
        match receiver.next().await? {
            Ok(Message::Text(t)) => return serde_json::from_str(t.as_str()).ok(),
            Ok(Message::Ping(_)) | Ok(Message::Pong(_)) => continue,
            _ => return None,
        }
    }
}

async fn next_binary(receiver: &mut WsStream) -> Option<Vec<u8>> {
    loop {
        match receiver.next().await? {
            Ok(Message::Binary(b)) => return Some(b.to_vec()),
            Ok(Message::Ping(_)) | Ok(Message::Pong(_)) => continue,
            _ => return None,
        }
    }
}

/// Run the pairing / authentication handshake. On success, returns the
/// device id and the two sealed-channel halves.
async fn handshake(
    sender: &mut WsSink,
    receiver: &mut WsStream,
    st: &AppState,
) -> Option<(String, proto::Half, proto::Half)> {
    send_json(
        sender,
        serde_json::json!({ "t": "server", "v": 2, "id": st.server_id, "name": st.server_name }),
    )
    .await?;
    loop {
        let msg = next_json(receiver).await?;
        match msg.get("t")?.as_str()? {
            "pair" => {
                // Single use: a pairing code that worked is consumed.
                let payload = {
                    let mut p = st.pairing.lock();
                    match p.as_ref() {
                        Some(pa) if pa.expires > Instant::now() => {
                            let r = proto::open_pair_request(&pa.secret, &msg);
                            if r.is_some() {
                                *p = None;
                            }
                            r
                        }
                        _ => None,
                    }
                };
                let Some(pp) = payload else {
                    let _ = send_json(
                        sender,
                        serde_json::json!({ "t": "denied", "reason": "pairing" }),
                    )
                    .await;
                    return None;
                };
                let name = if pp.name.trim().is_empty() {
                    "?".to_string()
                } else {
                    pp.name
                };
                let device = store::Device {
                    id: pp.id,
                    name: name.clone(),
                    key: proto::b64(&pp.key),
                    created: store::now_ms(),
                    last_seen: None,
                };
                if store::add_device(device).is_err() {
                    let _ = send_json(
                        sender,
                        serde_json::json!({ "t": "denied", "reason": "storage" }),
                    )
                    .await;
                    return None;
                }
                (st.emit)("remote:paired", serde_json::json!({ "name": name }));
                send_json(sender, serde_json::json!({ "t": "paired" })).await?;
            }
            "hello" => {
                let id = msg.get("id")?.as_str()?.to_string();
                let nc = proto::unb64(msg.get("nc")?.as_str()?)?;
                if nc.len() != proto::NONCE_LEN {
                    return None;
                }
                let Some(device) = store::find_device(&id) else {
                    let _ = send_json(
                        sender,
                        serde_json::json!({ "t": "denied", "reason": "unknown" }),
                    )
                    .await;
                    return None;
                };
                let key = proto::to_array::<{ proto::KEY_LEN }>(&proto::unb64(&device.key)?)?;
                let ns = proto::random::<{ proto::NONCE_LEN }>();
                send_json(
                    sender,
                    serde_json::json!({ "t": "challenge", "ns": proto::b64(&ns) }),
                )
                .await?;
                let session = proto::session_key(&key, &nc, &ns);
                let tx = proto::Half::new(session, proto::SERVER_TO_CLIENT);
                let mut rx = proto::Half::new(session, proto::CLIENT_TO_SERVER);
                // The first sealed frame proves the client holds the key.
                let first = next_binary(receiver).await?;
                if rx.open(&first)? != proto::READY {
                    return None;
                }
                return Some((device.id, tx, rx));
            }
            _ => return None,
        }
    }
}

async fn bridge(socket: WebSocket, st: AppState) {
    let mut kill_all = st.kill_tx.subscribe();
    let (mut sender, mut receiver) = socket.split();
    let Some(pending) = PendingGuard::try_new(&st.pending) else {
        return;
    };
    let hs = tokio::select! {
        r = tokio::time::timeout(HANDSHAKE_TIMEOUT, handshake(&mut sender, &mut receiver, &st)) => r.ok().flatten(),
        _ = kill_all.recv() => None,
    };
    drop(pending);
    let Some((device_id, tx, rx)) = hs else {
        return;
    };
    {
        let id = device_id.clone();
        tokio::task::spawn_blocking(move || store::touch_device(&id));
    }
    let conn_id = st.next_conn.fetch_add(1, Ordering::Relaxed);
    let (target, _) = watch::channel(*st.default_target.borrow());
    let (conn_kill, mut conn_kill_rx) = broadcast::channel::<()>(1);
    st.conns.lock().insert(
        conn_id,
        Conn {
            device_id,
            target: target.clone(),
            kill: conn_kill,
        },
    );
    let _guard = ClientGuard::new(st.clients.clone());
    // Side channel for server→client control frames (completion listings),
    // produced by the input task and forwarded by the output task — the only
    // writer of the socket, which keeps the send-counter nonces in order.
    let (ctrl_tx, ctrl_rx) = mpsc::channel::<String>(16);
    let writer_tx = spawn_pty_writer(st.pty.clone());
    let mut out = tokio::spawn(output_task(sender, st.clone(), target.clone(), tx, ctrl_rx));
    let mut inp = tokio::spawn(input_task(
        receiver,
        st.clone(),
        conn_id,
        target,
        rx,
        ctrl_tx,
        writer_tx,
    ));
    // When either direction ends (client disconnects, pty closed) — or the
    // share is stopped / the device revoked — stop both.
    tokio::select! {
        _ = &mut out => inp.abort(),
        _ = &mut inp => out.abort(),
        _ = kill_all.recv() => {
            out.abort();
            inp.abort();
        }
        _ = conn_kill_rx.recv() => {
            out.abort();
            inp.abort();
        }
    }
    st.conns.lock().remove(&conn_id);
}

/// Seal and send one frame: `kind` b'T' (JSON control) or b'B' (output).
async fn send_sealed(sender: &mut WsSink, tx: &mut proto::Half, kind: u8, payload: &[u8]) -> bool {
    let mut msg = Vec::with_capacity(payload.len() + 1);
    msg.push(kind);
    msg.extend_from_slice(payload);
    sender
        .send(Message::Binary(tx.seal(&msg).into()))
        .await
        .is_ok()
}

/// pty output → websocket. Re-subscribes when this connection's target changes.
async fn output_task(
    mut sender: WsSink,
    st: AppState,
    target: watch::Sender<Option<u64>>,
    mut tx: proto::Half,
    mut ctrl_rx: mpsc::Receiver<String>,
) {
    let mut trx = target.subscribe();
    let mut tabs_rx = st.tabs_tx.subscribe();
    loop {
        let current = *trx.borrow_and_update();
        // Send the current tab list + active selection so the client can switch.
        let json = {
            let t = tabs_rx.borrow_and_update();
            tabs_json(&t, current)
        };
        if !send_sealed(&mut sender, &mut tx, b'T', json.as_bytes()).await {
            return;
        }
        match current.and_then(|id| st.pty.attach(id)) {
            Some((snapshot, _offset, mut rx)) => {
                let target_id = current.unwrap_or_default();
                // Replay the current screen + recent scrollback so a (re)connecting
                // client doesn't see a blank terminal.
                if !snapshot.is_empty() && !send_sealed(&mut sender, &mut tx, b'B', &snapshot).await
                {
                    return;
                }
                loop {
                    tokio::select! {
                        msg = rx.recv() => match msg {
                            Ok(chunk) => {
                                if !send_sealed(&mut sender, &mut tx, b'B', &chunk.data).await {
                                    return;
                                }
                            }
                            Err(broadcast::error::RecvError::Lagged(_)) => {
                                // This client fell behind and bytes were dropped:
                                // its screen no longer matches. Reset it and replay
                                // a fresh snapshot, like the initial attach.
                                match st.pty.attach(target_id) {
                                    Some((snap, _, new_rx)) => {
                                        rx = new_rx;
                                        if !send_sealed(&mut sender, &mut tx, b'B', b"\x1bc").await
                                            || (!snap.is_empty()
                                                && !send_sealed(&mut sender, &mut tx, b'B', &snap).await)
                                        {
                                            return;
                                        }
                                    }
                                    None => break,
                                }
                            }
                            Err(broadcast::error::RecvError::Closed) => break,
                        },
                        ctl = ctrl_rx.recv() => {
                            if let Some(txt) = ctl {
                                if !send_sealed(&mut sender, &mut tx, b'T', txt.as_bytes()).await {
                                    return;
                                }
                            }
                        },
                        ch = tabs_rx.changed() => {
                            if ch.is_err() {
                                return;
                            }
                            let json = {
                                let t = tabs_rx.borrow();
                                tabs_json(&t, *trx.borrow())
                            };
                            if !send_sealed(&mut sender, &mut tx, b'T', json.as_bytes()).await {
                                return;
                            }
                        },
                        ch = trx.changed() => {
                            if ch.is_err() {
                                return;
                            }
                            break; // re-evaluate the target on the outer loop
                        }
                    }
                }
            }
            None => {
                // No target: the client still sees the tab list and can pick one.
                tokio::select! {
                    ch = trx.changed() => { if ch.is_err() { return; } }
                    ch = tabs_rx.changed() => { if ch.is_err() { return; } }
                    ctl = ctrl_rx.recv() => {
                        if let Some(txt) = ctl {
                            if !send_sealed(&mut sender, &mut tx, b'T', txt.as_bytes()).await {
                                return;
                            }
                        }
                    }
                }
            }
        }
    }
}

/// JSON control frame: `{"t":"tabs","items":[{"id","title"}],"active":<id|null>}`.
fn tabs_json(tabs: &[TabInfo], active: Option<u64>) -> String {
    let items: Vec<serde_json::Value> = tabs
        .iter()
        .map(|t| serde_json::json!({ "id": t.id, "title": t.title }))
        .collect();
    serde_json::json!({ "t": "tabs", "items": items, "active": active }).to_string()
}

/// Pinned cloudflared release. "latest" made installs unreproducible and
/// unverifiable — a hijacked release (or MITM'd TLS via a corporate CA) would
/// have executed an arbitrary binary. Bump the version AND the sums together.
const CLOUDFLARED_VERSION: &str = "2026.9.1";

/// Per-asset SHA-256, cross-checked against the sums Cloudflare publishes in
/// the release notes. Exception: the darwin .tgz sums differ in the notes
/// (generated before those assets were re-uploaded, e.g. re-notarized) — the
/// two are pinned to the actually-served assets instead. Unknown asset →
/// install refused (fail closed).
fn cloudflared_asset_sha256(asset: &str) -> Option<&'static str> {
    Some(match asset {
        "cloudflared-linux-amd64" => {
            "03f1f25d1cc93b9ad6c60569d44060bc4f17ed97075760ed8cfca4b12dcd68cc"
        }
        "cloudflared-linux-arm64" => {
            "3d97437c71848bd8df68041e12436b484a661d95073ea1937f01a845ce88faa3"
        }
        "cloudflared-linux-arm" => {
            "093ffa3638ab2b636de63c43a8c68f96a69cf71f9699dd8277a91b160b0f4fc0"
        }
        "cloudflared-linux-386" => {
            "5d66134cf7646cb98f33aeee7bcc8b97d8feacd76db279f5903f9585226e0922"
        }
        "cloudflared-windows-amd64.exe" => {
            "2837888cc0f5d58f15b6dc478376de90b4d3ba5241c7947455d1e0a0df429712"
        }
        "cloudflared-windows-386.exe" => {
            "11b6e4b2d306950bd87e7caa4deee8e80a32d71ffee555a96237a76651eeae4c"
        }
        "cloudflared-darwin-amd64.tgz" => {
            "ff0d3b51d5ff70eceef89d6b32145fee985018a2174596a5dbe405e2766e2ac4"
        }
        "cloudflared-darwin-arm64.tgz" => {
            "c27ab8fd0aa489449e3d201eb02f957ef460a13b613662928b1b23394bf1bcfe"
        }
        _ => return None,
    })
}

fn sha256_hex(path: &str) -> Result<String, String> {
    use sha2::{Digest, Sha256};
    let bytes = std::fs::read(path).map_err(|e| e.to_string())?;
    Ok(format!("{:x}", Sha256::digest(&bytes)))
}

/// Download `asset` next to `dest` and verify its pinned SHA-256 BEFORE
/// letting the caller touch it. On mismatch the file is deleted.
fn download_verified(asset: &str, dest: &str) -> Result<(), String> {
    let expected = cloudflared_asset_sha256(asset)
        .ok_or_else(|| format!("Pas de checksum épinglé pour {asset}."))?;
    let url = format!(
        "https://github.com/cloudflare/cloudflared/releases/download/{CLOUDFLARED_VERSION}/{asset}"
    );
    if !download(&url, dest) {
        return Err("Échec du téléchargement (curl ou wget requis).".into());
    }
    let actual = sha256_hex(dest)?;
    if actual != expected {
        let _ = std::fs::remove_file(dest);
        return Err(format!(
            "Checksum inattendu pour {asset} (obtenu {actual}) — binaire rejeté."
        ));
    }
    Ok(())
}

/// Download + install the `cloudflared` binary into a Lume-owned location so
/// cross-network tunnels work without the user touching a terminal. Picks the
/// right asset for the current OS + architecture; the download is pinned to
/// CLOUDFLARED_VERSION and checksum-verified before being made executable.
#[tauri::command]
pub async fn remote_install_cloudflared() -> Result<(), String> {
    // Download + checksum + chmod + probe: all blocking work.
    let r = tauri::async_runtime::spawn_blocking(install_cloudflared)
        .await
        .map_err(|e| e.to_string())?;
    // Whatever happened, the next status must re-probe.
    *CF_PROBE.lock() = None;
    r
}

fn install_cloudflared() -> Result<(), String> {
    let arch = match std::env::consts::ARCH {
        "x86_64" => "amd64",
        "aarch64" => "arm64",
        "arm" => "arm",
        "x86" => "386",
        other => return Err(format!("Architecture non supportée : {other}")),
    };

    let dir = lume_bin_dir().ok_or("Dossier d'installation introuvable.")?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let dest = format!("{dir}/{}", exe_name());

    match std::env::consts::OS {
        "linux" => {
            download_verified(&format!("cloudflared-linux-{arch}"), &dest)?;
            chmod_exec(&dest)?;
        }
        "windows" => {
            download_verified(&format!("cloudflared-windows-{arch}.exe"), &dest)?;
        }
        "macos" => {
            // Darwin assets ship as a .tgz containing the `cloudflared` binary.
            let tgz = format!("{dir}/cloudflared.tgz");
            download_verified(&format!("cloudflared-darwin-{arch}.tgz"), &tgz)?;
            let ok = std::process::Command::new("tar")
                .args(["-xzf", &tgz, "-C", &dir])
                .status()
                .map(|s| s.success())
                .unwrap_or(false);
            let _ = std::fs::remove_file(&tgz);
            if !ok {
                return Err("Extraction de l'archive échouée.".into());
            }
            chmod_exec(&dest)?;
        }
        other => return Err(format!("OS non supporté : {other}")),
    }

    if !cloudflared_available() {
        return Err("Binaire installé mais non exécutable.".to_string());
    }
    Ok(())
}

fn chmod_exec(path: &str) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755))
            .map_err(|e| e.to_string())?;
    }
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

fn download(url: &str, dest: &str) -> bool {
    use std::process::{Command, Stdio};
    let run = |cmd: &mut Command| {
        crate::env_fix::no_window(cmd);
        cmd.stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    };
    // curl / wget on unix; PowerShell on Windows.
    if run(Command::new("curl").args(["-fsSL", url, "-o", dest])) {
        return true;
    }
    if run(Command::new("wget").args(["-q", url, "-O", dest])) {
        return true;
    }
    #[cfg(windows)]
    {
        return run(Command::new("powershell").args([
            "-NoProfile",
            "-Command",
            &format!("Invoke-WebRequest -Uri '{url}' -OutFile '{dest}'"),
        ]));
    }
    #[allow(unreachable_code)]
    false
}

/// Handle one client→server message. A 2-byte sentinel (NUL, SOH) — which
/// typed input can't produce as a chunk — marks a resize control "<cols>x<rows>";
/// everything else is raw terminal input. Works for both Text and Binary frames.
fn handle_input(writer: &mpsc::UnboundedSender<PtyOp>, id: u64, data: &[u8]) {
    if let Some(rest) = data.strip_prefix(&[0x00u8, 0x01u8]) {
        if let Ok(s) = std::str::from_utf8(rest) {
            if let Some((c, r)) = s.split_once('x') {
                if let (Ok(cols), Ok(rows)) = (c.parse::<u16>(), r.parse::<u16>()) {
                    let _ = writer.send(PtyOp::Resize(id, rows, cols));
                    return;
                }
            }
        }
    }
    let _ = writer.send(PtyOp::Write(id, data.to_vec()));
}

/// A pty operation queued by a connection's input task.
enum PtyOp {
    Write(u64, Vec<u8>),
    Resize(u64, u16, u16),
}

/// Ordered, off-runtime pty writes for one connection. `write_bytes` blocks
/// when the foreground process stops reading its stdin; doing that on the
/// async runtime would stall a worker thread, so each op runs on the blocking
/// pool — one at a time, to keep keystrokes in order. The task ends when the
/// connection's input task (the sender) is dropped.
fn spawn_pty_writer(pty: Arc<PtyManager>) -> mpsc::UnboundedSender<PtyOp> {
    let (tx, mut rx) = mpsc::unbounded_channel::<PtyOp>();
    tokio::spawn(async move {
        while let Some(op) = rx.recv().await {
            let pty = pty.clone();
            let _ = tokio::task::spawn_blocking(move || match op {
                PtyOp::Write(id, bytes) => {
                    pty.write_bytes(id, &bytes);
                }
                PtyOp::Resize(id, rows, cols) => pty.resize_pty(id, rows, cols),
            })
            .await;
        }
    });
    tx
}

/// websocket → pty input (resize + completion control messages + raw input).
async fn input_task(
    mut receiver: WsStream,
    st: AppState,
    conn_id: u64,
    target: watch::Sender<Option<u64>>,
    mut rx: proto::Half,
    ctrl_tx: mpsc::Sender<String>,
    writer_tx: mpsc::UnboundedSender<PtyOp>,
) {
    while let Some(Ok(msg)) = receiver.next().await {
        let boxed = match msg {
            Message::Binary(b) => b,
            Message::Close(_) => break,
            _ => continue,
        };
        // A frame that doesn't open was forged, replayed or reordered: drop
        // the connection rather than guess.
        let Some(bytes) = rx.open(&boxed) else {
            break;
        };
        if bytes == proto::READY {
            continue;
        }
        // New tab: NUL,EOT → ask the desktop frontend to create one, and to
        // point THIS connection at it once its pty exists.
        if bytes == [0x00u8, 0x04u8] {
            (st.emit)("remote:new-tab", serde_json::json!({ "conn": conn_id }));
            continue;
        }
        // Tab switch: NUL,ETX + the target pty id → repoint this bridge. Only
        // to a pane the desktop actually shares (never e.g. a Lume ↔ Lume
        // session this Lume itself is a client of).
        if let Some(rest) = bytes.strip_prefix(&[0x00u8, 0x03u8]) {
            if let Ok(id) = String::from_utf8_lossy(rest).parse::<u64>() {
                if st.tabs_tx.borrow().iter().any(|t| t.id == id) {
                    let _ = target.send_replace(Some(id));
                }
            }
            continue;
        }
        let Some(id) = *target.borrow() else { continue };
        // Completion request: NUL,STX + the word being typed → reply with a
        // directory listing for the target pane's cwd (off-thread, best-effort).
        if let Some(tok) = bytes.strip_prefix(&[0x00u8, 0x02u8]) {
            let token = String::from_utf8_lossy(tok).into_owned();
            let cwd = pty_cwd(&st.pty, id);
            let tx = ctrl_tx.clone();
            tokio::task::spawn_blocking(move || {
                let _ = tx.try_send(build_listing_json(cwd.as_deref(), &token));
            });
            continue;
        }
        handle_input(&writer_tx, id, &bytes);
    }
}

/// JSON listing of the cwd entries matching `token`'s directory + prefix.
/// Shape: `{"t":"ls","items":[["name",isDir], …]}` (dirs first, capped).
fn build_listing_json(cwd: Option<&str>, token: &str) -> String {
    let items = list_entries(cwd, token);
    let arr: Vec<serde_json::Value> = items
        .into_iter()
        .map(|(n, d)| serde_json::json!([n, d]))
        .collect();
    serde_json::json!({ "t": "ls", "items": arr }).to_string()
}

fn list_entries(cwd: Option<&str>, token: &str) -> Vec<(String, bool)> {
    let cwd = match cwd {
        Some(c) if !c.is_empty() => c,
        _ => return vec![],
    };
    // Expand a leading ~ to $HOME.
    let token = match token.strip_prefix('~') {
        Some(rest) => match std::env::var("HOME") {
            Ok(h) => format!("{h}{rest}"),
            Err(_) => token.to_string(),
        },
        None => token.to_string(),
    };
    // Split into the directory to list and the name prefix to match.
    let (dir_part, prefix) = if token.ends_with('/') {
        (token.trim_end_matches('/').to_string(), String::new())
    } else {
        match token.rsplit_once('/') {
            Some((d, p)) => (d.to_string(), p.to_string()),
            None => (String::new(), token.clone()),
        }
    };
    let dir_path = {
        let p = std::path::Path::new(&dir_part);
        if dir_part.is_empty() {
            std::path::PathBuf::from(cwd)
        } else if p.is_absolute() {
            p.to_path_buf()
        } else {
            std::path::Path::new(cwd).join(p)
        }
    };
    let Ok(rd) = std::fs::read_dir(&dir_path) else {
        return vec![];
    };
    let show_hidden = prefix.starts_with('.');
    let mut out: Vec<(String, bool)> = Vec::new();
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') && !show_hidden {
            continue;
        }
        // Case-sensitive prefix so the client can append the exact remainder.
        if !prefix.is_empty() && !name.starts_with(&prefix) {
            continue;
        }
        let is_dir = e.file_type().map(|t| t.is_dir()).unwrap_or(false);
        out.push((name, is_dir));
        if out.len() >= 200 {
            break;
        }
    }
    // Directories first, then case-insensitive alphabetical.
    out.sort_by(|a, b| {
        b.1.cmp(&a.1)
            .then_with(|| a.0.to_lowercase().cmp(&b.0.to_lowercase()))
    });
    out.truncate(60);
    out
}

const INDEX_HTML: &str = r##"<!doctype html>
<html lang="fr">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no"/>
<title>Lume Remote</title>
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/@xterm/xterm@5.5.0/css/xterm.min.css" integrity="sha384-tStR1zLfWgsiXCF3IgfB3lBa8KmBe/lG287CL9WCeKgQYcp1bjb4/+mwN6oti4Co" crossorigin="anonymous"/>
<style>
  html,body{margin:0;height:100%;background:#0e1014;overflow:hidden;font:13px system-ui,sans-serif}
  #app{position:fixed;left:0;top:0;right:0;display:flex;flex-direction:column;overflow:hidden}
  #bar{flex:0 0 30px;display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12px;color:#fff;background:#1b2330;padding:0 10px}
  #msg{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  #dc{background:#3a2330;color:#ff9bb0;border:1px solid #6b3347;border-radius:5px;padding:3px 9px;font-size:12px}
  #tabs{flex:0 0 auto;display:flex;gap:5px;overflow-x:auto;background:#11161f;padding:4px 6px;white-space:nowrap;-webkit-overflow-scrolling:touch}
  #tabs:empty{display:none}
  .tab{flex:0 0 auto;background:#1a2230;color:#9aa4b2;border:1px solid #283242;border-radius:6px;padding:5px 11px;font-size:12.5px;max-width:150px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .tab.on{background:#16243a;color:#e8f2ff;border-color:#4ea1ff;box-shadow:0 0 9px rgba(78,161,255,.35)}
  .tab.add{display:flex;align-items:center;justify-content:center;width:30px;padding:0;color:#4ea1ff;border-color:#33405a;font-weight:700;font-size:17px}
  #term{flex:1 1 auto;min-height:0;padding:2px;overflow:hidden}
  .xterm{height:100%}
  #assist{flex:0 0 auto;background:#141a24;border-top:1px solid #232c3a}
  #chips{display:flex;gap:6px;overflow-x:auto;padding:5px 6px;white-space:nowrap;-webkit-overflow-scrolling:touch}
  #chips:empty{display:none}
  .chip{flex:0 0 auto;background:#1f2937;color:#cbd5e1;border:1px solid #2b3647;border-radius:6px;padding:5px 9px;font-size:13px;font-family:ui-monospace,monospace}
  .chip.d{color:#8ab4ff;border-color:#33405a}
  #keys{display:flex;gap:5px;overflow-x:auto;padding:5px 6px;white-space:nowrap;-webkit-overflow-scrolling:touch}
  .key{flex:0 0 auto;background:#222b39;color:#e6e6e6;border:1px solid #2f3a4c;border-radius:6px;padding:7px 11px;font-size:13px;min-width:30px;text-align:center;user-select:none;-webkit-user-select:none}
  .key:active{background:#2d3a4d}
  .key.on{background:#2b6cff;border-color:#2b6cff;color:#fff}
  #overlay{display:none;position:fixed;inset:0;z-index:50;background:rgba(8,10,14,0.93);align-items:center;justify-content:center;padding:26px}
  #overlay .box{max-width:330px;text-align:center;color:#e6e6e6}
  #ov-icon{margin-bottom:10px;color:#ffb454}
  #ov-icon svg{width:42px;height:42px}
  .dot{display:inline-block;width:7px;height:7px;border-radius:50%;background:#56d364;margin-right:6px;vertical-align:1px}
  #ov-title{font-size:19px;font-weight:600;margin-bottom:6px}
  #ov-sub{font-size:13px;color:#9aa4b2;margin-bottom:20px;line-height:1.45}
  #reconnect{background:#101a2b;color:#e8f2ff;border:1px solid #4ea1ff;border-radius:10px;padding:12px 26px;font-size:15px;font-weight:600;letter-spacing:.02em;box-shadow:0 0 0 1px rgba(78,161,255,.25), 0 0 20px rgba(78,161,255,.45), inset 0 0 14px rgba(78,161,255,.12);animation:rcGlow 2.4s ease-in-out infinite;transition:background .15s}
  #reconnect:active{background:#16243a;animation:none;box-shadow:0 0 0 1px rgba(78,161,255,.55), 0 0 30px rgba(78,161,255,.7), inset 0 0 16px rgba(78,161,255,.2)}
  @keyframes rcGlow{0%,100%{box-shadow:0 0 0 1px rgba(78,161,255,.22), 0 0 14px rgba(78,161,255,.32), inset 0 0 12px rgba(78,161,255,.10)}50%{box-shadow:0 0 0 1px rgba(78,161,255,.4), 0 0 28px rgba(78,161,255,.62), inset 0 0 16px rgba(78,161,255,.16)}}
</style>
</head>
<body>
<div id="app">
  <div id="bar"><span id="msg">Connexion…</span><button id="dc" style="display:none">Déconnecter</button></div>
  <div id="tabs"></div>
  <div id="term"></div>
  <div id="assist"><div id="chips"></div><div id="keys"></div></div>
</div>
<div id="overlay"><div class="box"><div id="ov-icon"></div><div id="ov-title">Connexion perdue</div><div id="ov-sub"></div><button id="reconnect">Reconnecter</button></div></div>
<script src="https://cdn.jsdelivr.net/npm/@xterm/xterm@5.5.0/lib/xterm.min.js" integrity="sha384-J4qzUjBl1FxyLsl/kQPQIOeINsmp17OHYXDOMpMxlKX53ZfYsL+aWHpgArvOuof9" crossorigin="anonymous"></script>
<script src="https://cdn.jsdelivr.net/npm/@xterm/addon-fit@0.10.0/lib/addon-fit.min.js" integrity="sha384-XGqKrV8Jrukp1NITJbOEHwg01tNkuXr6uB6YEj69ebpYU3v7FvoGgEg23C1Gcehk" crossorigin="anonymous"></script>
<script src="https://cdn.jsdelivr.net/npm/tweetnacl@1.0.3/nacl-fast.min.js" integrity="sha384-05+sicyRJQ56XpL4U9HJ8YbtSzFDvAg7apPKOGV6A0JsAJKFM68jp5oLnUjG5mEp" crossorigin="anonymous"></script>
<script>
(function(){
  var $=function(id){return document.getElementById(id);};
  // --- end-to-end encryption (see remote_proto.rs for the protocol) ---
  // The pairing secret travels in the URL fragment, which browsers never send
  // to the server (nor to the tunnel). Once paired, this device's own key
  // lives in localStorage, per server id.
  var CREDS_KEY='lume.remote.v2';
  var pairSecret=null;
  (function(){ var m=/[#&]p=([A-Za-z0-9_-]+)/.exec(location.hash); if(m){ pairSecret=b64urld(m[1]); } })();
  function b64e(u8){ var s=''; for(var i=0;i<u8.length;i++) s+=String.fromCharCode(u8[i]); return btoa(s); }
  function b64d(str){ var s=atob(str), u=new Uint8Array(s.length); for(var i=0;i<s.length;i++) u[i]=s.charCodeAt(i); return u; }
  function b64urld(str){ str=str.replace(/-/g,'+').replace(/_/g,'/'); while(str.length%4) str+='='; return b64d(str); }
  function cat(){ var n=0,i; for(i=0;i<arguments.length;i++) n+=arguments[i].length; var o=new Uint8Array(n), k=0; for(i=0;i<arguments.length;i++){ o.set(arguments[i],k); k+=arguments[i].length; } return o; }
  function loadCreds(){ try{ return JSON.parse(localStorage.getItem(CREDS_KEY)||'{}')||{}; }catch(e){ return {}; } }
  function saveCreds(c){ try{ localStorage.setItem(CREDS_KEY, JSON.stringify(c)); }catch(e){} }
  function hexId(){ var b=nacl.randomBytes(12), s=''; for(var i=0;i<b.length;i++) s+=('0'+b[i].toString(16)).slice(-2); return s; }
  function deviceName(){ var u=navigator.userAgent; return /iPhone/.test(u)?'iPhone':/iPad/.test(u)?'iPad':/Android/.test(u)?'Android':/Mac/.test(u)?'Mac':/Windows/.test(u)?'Windows':/Linux/.test(u)?'Linux':'Navigateur'; }
  function nonce(dir, ctr){ var n=new Uint8Array(24), hi=Math.floor(ctr/4294967296), lo=ctr>>>0; n[0]=dir; n[16]=hi>>>24&255; n[17]=hi>>>16&255; n[18]=hi>>>8&255; n[19]=hi&255; n[20]=lo>>>24&255; n[21]=lo>>>16&255; n[22]=lo>>>8&255; n[23]=lo&255; return n; }
  function Half(key, dir){ this.key=key; this.dir=dir; this.ctr=0; }
  Half.prototype.seal=function(m){ var b=nacl.secretbox(m, nonce(this.dir,this.ctr), this.key); this.ctr++; return b; };
  Half.prototype.open=function(b){ var m=nacl.secretbox.open(b, nonce(this.dir,this.ctr), this.key); if(!m) return null; this.ctr++; return m; };
  var enc=new TextEncoder(), dec=new TextDecoder();
  var txh=null, rxh=null, ready=false;
  // Every client→server frame after the handshake is sealed.
  function wsSend(data){ if(!ws || ws.readyState!==1 || !ready) return; var bytes = typeof data==='string' ? enc.encode(data) : data; ws.send(txh.seal(bytes)); }
  var msg=$('msg'), dc=$('dc'), termEl=$('term'), app=$('app'), chipsEl=$('chips'), keysEl=$('keys'), tabsEl=$('tabs');
  var lastActive=null;
  var closedByUser=false;
  var small = Math.min(window.innerWidth, window.innerHeight) < 480;
  var term = new Terminal(Object.assign({ fontSize: small?12:14, fontFamily:'ui-monospace,monospace', scrollback:2000 }, __LUME_TERM_OPTS__));
  var fit = new FitAddon.FitAddon();
  term.loadAddon(fit); term.open(termEl);
  var proto = location.protocol === 'https:' ? 'wss' : 'ws';
  var ws;

  // --- line tracking (best-effort, for path completion) ---
  var curLine='';
  function track(s){
    if(s.indexOf('\x1b')>=0) return;            // escape seq (arrows...) — skip
    for(var i=0;i<s.length;i++){
      var code=s.charCodeAt(i);
      if(code===13||code===10){ curLine=''; }                       // Enter
      else if(code===127||code===8){ curLine=curLine.slice(0,-1); } // backspace
      else if(code===3||code===21){ curLine=''; }                   // ^C / ^U
      else if(code>=32){ curLine+=s[i]; }
    }
  }
  function curToken(){ if(curLine.indexOf(' ')<0) return null; var p=curLine.split(/\s+/); return p[p.length-1]; }

  // --- send helper (used by keyboard + buttons) ---
  function send(s){ wsSend(s); track(s); scheduleComplete(); }

  // --- completion chips ---
  var ct; function scheduleComplete(){ clearTimeout(ct); ct=setTimeout(reqComplete,140); }
  function reqComplete(){ var t=curToken(); if(t===null){ chipsEl.innerHTML=''; return; } wsSend(String.fromCharCode(0,2)+t); }
  function renderChips(items){
    chipsEl.innerHTML='';
    var t=curToken(); var base = t===null?'':t.split('/').pop();
    items.forEach(function(it){
      var name=it[0], isDir=it[1];
      var c=document.createElement('div'); c.className='chip'+(isDir?' d':''); c.textContent=name+(isDir?'/':'');
      bindTap(c, function(){
        var suffix = name.indexOf(base)===0 ? name.slice(base.length) : name;
        suffix = suffix.replace(/ /g,'\\ ');
        if(isDir) suffix += '/';
        send(suffix); term.focus();
      });
      chipsEl.appendChild(c);
    });
  }

  // --- tab bar (switch between the desktop's terminals) ---
  function onTabs(items, active){
    if(active!==lastActive){ try{term.reset();}catch(e){} curLine=''; chipsEl.innerHTML=''; lastActive=active; }
    tabsEl.innerHTML='';
    (items||[]).forEach(function(it){
      var b=document.createElement('div'); b.className='tab'+(it.id===active?' on':''); b.textContent=it.title||('#'+it.id);
      bindTap(b, function(){ if(it.id!==active) wsSend(String.fromCharCode(0,3)+it.id); });
      tabsEl.appendChild(b);
    });
    var add=document.createElement('div'); add.className='tab add'; add.textContent='+';
    bindTap(add, function(){ wsSend(String.fromCharCode(0,4)); });
    tabsEl.appendChild(add);
  }

  // --- extra keys (Termux-style) ---
  var ctrlPending=false, ctrlBtn=null;
  var KEYS=[['Esc','\x1b'],['Tab','\t'],['Ctrl','CTRL'],['←','\x1b[D'],['↑','\x1b[A'],['↓','\x1b[B'],['→','\x1b[C'],['Home','\x1b[H'],['End','\x1b[F'],['|','|'],['~','~'],['/','/'],['-','-'],['_','_'],['^C','\x03'],['^L','\x0c'],['^D','\x04']];
  // Trigger on a tap, but let a horizontal drag scroll the row. touchstart/move
  // stay passive (so native scroll works); only a no-move touchend fires the
  // action (and preventDefault keeps the keyboard open). `touched` blocks the
  // synthesized mouse events that follow a touch.
  function bindTap(el, fn){
    var sx=0, sy=0, moved=false, touched=false;
    el.addEventListener('touchstart', function(e){ touched=true; var t=e.touches[0]; sx=t.clientX; sy=t.clientY; moved=false; }, {passive:true});
    el.addEventListener('touchmove', function(e){ var t=e.touches[0]; if(Math.abs(t.clientX-sx)>8 || Math.abs(t.clientY-sy)>8) moved=true; }, {passive:true});
    el.addEventListener('touchend', function(e){ if(!moved){ e.preventDefault(); fn(); } }, {passive:false});
    el.addEventListener('mousedown', function(e){ if(touched) return; e.preventDefault(); fn(); });
  }
  KEYS.forEach(function(k){
    var b=document.createElement('div'); b.className='key'; b.textContent=k[0];
    if(k[1]==='CTRL'){ ctrlBtn=b; bindTap(b,function(){ ctrlPending=!ctrlPending; b.classList.toggle('on',ctrlPending); }); }
    else bindTap(b,function(){ send(k[1]); term.focus(); });
    keysEl.appendChild(b);
  });

  term.onData(function(d){
    if(ctrlPending && d.length===1){
      var code=d.toUpperCase().charCodeAt(0);
      if(code>=64 && code<=95) d=String.fromCharCode(code & 0x1f);
      ctrlPending=false; if(ctrlBtn) ctrlBtn.classList.remove('on');
    }
    send(d);
  });

  // Swipe horizontally on the terminal to move the cursor (←/→); vertical swipes
  // still scroll the scrollback. Decide the axis on the first move, then lock it.
  (function(){
    var x0=0,y0=0,lastX=0,mode=0,STEP=16;   // mode: 0=undecided,1=horizontal,2=vertical
    termEl.addEventListener('touchstart',function(e){ if(e.touches.length!==1) return; var t=e.touches[0]; x0=t.clientX; y0=t.clientY; lastX=t.clientX; mode=0; },{passive:true});
    termEl.addEventListener('touchmove',function(e){
      if(e.touches.length!==1) return;
      var t=e.touches[0], dx=t.clientX-x0, dy=t.clientY-y0;
      if(mode===0){ if(Math.abs(dx)>10 && Math.abs(dx)>Math.abs(dy)*1.3){ mode=1; lastX=t.clientX; } else if(Math.abs(dy)>10){ mode=2; } }
      if(mode===1){
        e.preventDefault();
        var d=t.clientX-lastX;
        while(d>=STEP){ wsSend('\x1b[C'); lastX+=STEP; d-=STEP; }
        while(d<=-STEP){ wsSend('\x1b[D'); lastX-=STEP; d+=STEP; }
      }
    },{passive:false});
  })();

  var overlay=$('overlay'), ovTitle=$('ov-title'), ovSub=$('ov-sub'), ovIcon=$('ov-icon');
  var WARN_SVG='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>';
  var PLUG_SVG='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 2v6M15 2v6"/><path d="M6 8h12v3a6 6 0 0 1-6 6 6 6 0 0 1-6-6z"/><line x1="12" y1="17" x2="12" y2="22"/></svg>';
  // kind: 'user' (Déconnecter), 'lost' (network), or a {title, sub, retry} object.
  function showOverlay(kind){
    var o = kind==='user' ? {icon:PLUG_SVG, title:'Déconnecté', sub:"Tu es déconnecté du terminal distant.", retry:true}
          : kind==='lost' ? {icon:WARN_SVG, title:'Connexion perdue', sub:"Le tunnel ou le réseau s'est interrompu.", retry:true}
          : kind;
    ovIcon.innerHTML = o.icon || WARN_SVG;
    ovTitle.textContent = o.title; ovSub.textContent = o.sub;
    $('reconnect').style.display = o.retry ? '' : 'none';
    overlay.style.display='flex';
  }
  function hideOverlay(){ overlay.style.display='none'; }
  var fatal=null; // a handshake refusal: shown instead of "connection lost"
  function connect(){
    closedByUser=false; fatal=null; ready=false; txh=rxh=null; hideOverlay(); msg.textContent='Connexion…';
    try{ term.reset(); }catch(e){}   // clear so the server's replay rebuilds cleanly
    curLine=''; lastActive=null;
    var serverId=null, deviceKey=null, nc=null;
    ws = new WebSocket(proto + '://' + location.host + '/ws');
    ws.binaryType = 'arraybuffer';
    function hello(){
      var c=loadCreds()[serverId];
      if(!c){ fatal={title:'Appareil non appairé', sub:'Scanne le QR code affiché par Lume (clic droit sur un terminal → Contrôle à distance) pour appairer cet appareil.', retry:false}; ws.close(); return; }
      deviceKey=b64d(c.key); nc=nacl.randomBytes(24);
      ws.send(JSON.stringify({t:'hello', id:c.id, nc:b64e(nc)}));
    }
    ws.onmessage = function(e){
      if(typeof e.data === 'string'){
        var m; try{ m=JSON.parse(e.data); }catch(_){ return; }
        if(m.t==='server'){
          serverId=m.id; document.title='Lume — '+(m.name||'Remote');
          if(pairSecret){
            var id=hexId(), key=nacl.randomBytes(32), n=nacl.randomBytes(24);
            var payload=enc.encode(JSON.stringify({id:id, key:b64e(key), name:deviceName()}));
            var all=loadCreds(); all[serverId]={id:id, key:b64e(key), pending:true}; saveCreds(all);
            ws.send(JSON.stringify({t:'pair', n:b64e(n), box:b64e(nacl.secretbox(payload, n, pairSecret))}));
            msg.textContent='Appairage…';
          } else hello();
        } else if(m.t==='paired'){
          pairSecret=null;
          var all=loadCreds(); if(all[serverId]) delete all[serverId].pending; saveCreds(all);
          // Drop the one-time secret from the address bar (and from bookmarks).
          try{ history.replaceState(null,'',location.pathname+location.search); }catch(_){}
          hello();
        } else if(m.t==='challenge'){
          var s=nacl.hash(cat(deviceKey, nc, b64d(m.ns))).subarray(0,32);
          txh=new Half(s,0); rxh=new Half(s,1); ready=true;
          wsSend(new Uint8Array([0,5]));
          msg.innerHTML='<i class="dot"></i>Connecté (chiffré)'; dc.style.display=''; layout(); term.focus();
        } else if(m.t==='denied'){
          if(m.reason==='unknown'){ var a=loadCreds(); delete a[serverId]; saveCreds(a); fatal={title:'Appareil révoqué', sub:"Cet appareil n'est plus autorisé. Rescanne le QR code affiché par Lume pour l'appairer à nouveau.", retry:false}; }
          else if(m.reason==='pairing'){ var b=loadCreds(); if(b[serverId] && b[serverId].pending) delete b[serverId]; saveCreds(b); pairSecret=null; fatal={title:'QR code expiré', sub:'Ce QR code a expiré ou a déjà servi. Affiche un nouveau QR code dans Lume.', retry:false}; }
          else fatal={title:'Connexion refusée', sub:'Lume a refusé la connexion.', retry:true};
        }
        return;
      }
      if(!ready) return;
      var plain=rxh.open(new Uint8Array(e.data));
      if(!plain){ fatal={title:'Erreur de chiffrement', sub:'Trame invalide reçue — connexion fermée.', retry:true}; ws.close(); return; }
      if(plain[0]===84){ // 'T'
        try{ var c=JSON.parse(dec.decode(plain.subarray(1))); if(c.t==='ls'){ renderChips(c.items||[]); } else if(c.t==='tabs'){ onTabs(c.items, c.active); } }catch(_){}
        return;
      }
      term.write(plain.subarray(1));
    };
    ws.onclose = function(){ ready=false; msg.textContent = closedByUser ? 'Déconnecté' : fatal ? fatal.title : 'Connexion perdue'; dc.style.display='none'; showOverlay(fatal || (closedByUser ? 'user' : 'lost')); };
    ws.onerror = function(){ msg.textContent='Erreur de connexion'; };
  }
  dc.onclick = function(){ closedByUser = true; if(ws) ws.close(); };
  $('reconnect').onclick = function(){ connect(); };
  connect();

  function sendResize(){ wsSend(String.fromCharCode(0,1)+term.cols+'x'+term.rows); }
  function layout(){
    var vv=window.visualViewport;
    var h = vv?vv.height:window.innerHeight, top = vv?vv.offsetTop:0;
    app.style.height=h+'px'; app.style.transform='translateY('+top+'px)';
    try{fit.fit();}catch(e){} sendResize();
  }
  var rt; function relayout(){ clearTimeout(rt); rt=setTimeout(layout,100); }
  window.addEventListener('resize', relayout);
  window.addEventListener('orientationchange', relayout);
  if (window.visualViewport){ window.visualViewport.addEventListener('resize', relayout); window.visualViewport.addEventListener('scroll', relayout); }
  window.addEventListener('load', layout);
  setTimeout(layout, 300);
})();
</script>
</body>
</html>"##;

/// Test harness: a server on 127.0.0.1 with an open pairing, recording the
/// events it would send to the desktop frontend.
#[cfg(test)]
pub(crate) struct TestServer {
    pub port: u16,
    pub secret: [u8; proto::KEY_LEN],
    pub events: Arc<Mutex<Vec<(String, serde_json::Value)>>>,
    pub tabs_tx: watch::Sender<Vec<TabInfo>>,
    conns: Arc<Mutex<HashMap<u64, Conn>>>,
    _shutdown: oneshot::Sender<()>,
}

#[cfg(test)]
impl TestServer {
    pub fn start() -> Self {
        let std_listener = StdTcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = std_listener.local_addr().unwrap().port();
        let secret = proto::random();
        let events: Arc<Mutex<Vec<(String, serde_json::Value)>>> = Arc::new(Mutex::new(Vec::new()));
        let ev = events.clone();
        let (default_target, _) = watch::channel(None);
        let (tabs_tx, _) = watch::channel(Vec::new());
        let (kill_tx, _) = broadcast::channel(1);
        let conns: Arc<Mutex<HashMap<u64, Conn>>> = Arc::new(Mutex::new(HashMap::new()));
        let clients = Arc::new(AtomicUsize::new(0));
        let state = AppState {
            pty: Arc::new(PtyManager::new()),
            default_target,
            tabs_tx: tabs_tx.clone(),
            clients,
            kill_tx,
            pairing: Arc::new(Mutex::new(Some(Pairing {
                secret,
                expires: Instant::now() + PAIRING_TTL,
            }))),
            conns: conns.clone(),
            next_conn: Arc::new(AtomicU64::new(1)),
            server_id: store::server_id(),
            server_name: "test-host".into(),
            emit: Arc::new(move |e: &str, v: serde_json::Value| ev.lock().push((e.to_string(), v))),
            pending: Arc::new(AtomicUsize::new(0)),
            config: Arc::new(Mutex::new(Config::default())),
        };
        let (shutdown, rx) = oneshot::channel();
        serve(std_listener, state, rx).unwrap();
        Self {
            port,
            secret,
            events,
            tabs_tx,
            conns,
            _shutdown: shutdown,
        }
    }

    /// Cut every live connection of a device (what revoke does).
    pub fn kill_device(&self, id: &str) {
        for c in self.conns.lock().values() {
            if c.device_id == id {
                let _ = c.kill.send(());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn sha256_hex_known_vector() {
        let p = std::env::temp_dir().join("lume_sha256_test.bin");
        fs::write(&p, b"abc").unwrap();
        let h = sha256_hex(p.to_str().unwrap()).unwrap();
        assert_eq!(
            h,
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        let _ = fs::remove_file(&p);
    }

    #[test]
    fn cloudflared_checksums_fail_closed() {
        // Every supported asset has a pinned sum; anything else is refused.
        assert!(cloudflared_asset_sha256("cloudflared-linux-amd64").is_some());
        assert!(cloudflared_asset_sha256("cloudflared-darwin-arm64.tgz").is_some());
        assert!(cloudflared_asset_sha256("cloudflared-freebsd-amd64").is_none());
        // 64 lowercase hex chars each.
        for a in [
            "cloudflared-linux-amd64",
            "cloudflared-linux-arm64",
            "cloudflared-linux-arm",
            "cloudflared-linux-386",
            "cloudflared-windows-amd64.exe",
            "cloudflared-windows-386.exe",
            "cloudflared-darwin-amd64.tgz",
            "cloudflared-darwin-arm64.tgz",
        ] {
            let h = cloudflared_asset_sha256(a).unwrap();
            assert_eq!(h.len(), 64, "{a}");
            assert!(h.bytes().all(|b| b.is_ascii_hexdigit()), "{a}");
        }
    }

    #[test]
    fn list_entries_filters_orders_and_descends() {
        let base = std::env::temp_dir().join("lume_remote_le_test");
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(base.join("src")).unwrap();
        fs::create_dir_all(base.join("scripts")).unwrap();
        fs::write(base.join("setup.txt"), b"x").unwrap();
        fs::write(base.join("readme.md"), b"x").unwrap();
        fs::write(base.join(".hidden"), b"x").unwrap();
        fs::write(base.join("src").join("main.rs"), b"x").unwrap();
        let cwd = base.to_string_lossy().to_string();

        // prefix "s" → src, scripts (dirs first), then setup.txt; not readme.md
        let items = list_entries(Some(&cwd), "s");
        let names: Vec<&str> = items.iter().map(|(n, _)| n.as_str()).collect();
        assert!(
            names.contains(&"src") && names.contains(&"scripts") && names.contains(&"setup.txt")
        );
        assert!(!names.contains(&"readme.md"));
        assert!(items[0].1 && items[1].1, "directories should sort first");

        // hidden files only when the prefix starts with '.'
        assert!(!list_entries(Some(&cwd), "")
            .iter()
            .any(|(n, _)| n == ".hidden"));
        assert!(list_entries(Some(&cwd), ".")
            .iter()
            .any(|(n, _)| n == ".hidden"));

        // trailing slash descends into the sub-directory
        assert!(list_entries(Some(&cwd), "src/")
            .iter()
            .any(|(n, _)| n == "main.rs"));

        // no cwd → empty
        assert!(list_entries(None, "x").is_empty());

        let _ = fs::remove_dir_all(&base);
    }
}
