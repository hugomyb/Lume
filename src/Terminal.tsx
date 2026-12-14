import {
  createEffect,
  createSignal,
  getOwner,
  onCleanup,
  onMount,
  runWithOwner,
  Show,
} from "solid-js";
import { Portal } from "solid-js/web";
import {
  Terminal as XTerm,
  type IDisposable,
  type IMarker,
} from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { SearchAddon } from "@xterm/addon-search";
import { SerializeAddon } from "@xterm/addon-serialize";
import { Channel, invoke } from "@tauri-apps/api/core";
import { openUrl, revealItemInDir } from "@tauri-apps/plugin-opener";
import { copyText } from "./clipboard";
import { scanBuffer, startQuickSelect } from "./quickSelect";
import { listen } from "@tauri-apps/api/event";
import {
  subscribeGlobalPaneEvent,
  subscribePaneEvent,
  type PaneSubscription,
} from "./paneEvents";
import "@xterm/xterm/css/xterm.css";
import { type Appearance, toXtermTheme } from "./config";
import { IconChevronDown, IconChevronUp, IconX } from "./icons";
import { t } from "./i18n";
import type { PtyBlock } from "./blocks";
import Autocomplete, { type AcPosition } from "./Autocomplete";
import {
  aliasSuggestions,
  commandSuggestions,
  ghostCompletion,
  mergeSuggestions,
  orderSuggestionLists,
  pathSuggestions,
  recordAliases,
  type AliasItem,
  type Suggestion,
} from "./suggestions";

type PtyExit = { id: number };

export type RemoteConnectInfo = { id: number; serverName: string; url: string };

/** "remoteClient.err.connect: detail" → translated message (+ detail). */
function remoteErrorText(raw: string): string {
  const m = /^(remoteClient\.err\.[a-zA-Z]+)(?::\s*(.*))?$/s.exec(raw.trim());
  if (!m) return raw;
  return m[2] ? `${t(m[1])} (${m[2]})` : t(m[1]);
}

type TerminalProps = {
  active: () => boolean;
  appearance: Appearance;
  /** Directory to spawn the shell in (session restore). Falls back to $HOME. */
  initialCwd?: string | null;
  /** When set, this pane shows a terminal of ANOTHER Lume (Lume ↔ Lume)
   *  reached at this address, instead of spawning a local shell. */
  remoteUrl?: string | null;
  /** The remote connection is up (server name + address without secret). */
  onRemoteConnected?: (info: RemoteConnectInfo) => void;
  onExit?: () => void;
  onBlock?: (event: PtyBlock) => void;
  onSpawned?: (ptyId: number) => void;
  onFocusReady?: (focus: () => void) => void;
  onScrollReady?: (
    scrollTo: (startMarkerId: number, endMarkerIdHint: number | null) => void
  ) => void;
  /** Called for each detected prompt marker (OSC 133;A). `markerId` is an
   * opaque handle: Lume stores it on the corresponding Block, and later passes
   * it back through `onScrollReady` to ask the Terminal to scroll. The handle
   * is necessary because xterm trims old scrollback rows and their absolute
   * indices shift — only an `IMarker` survives that. */
  onBlockLine?: (markerId: number) => void;
  /** Called when the shell emits OSC 7 with a new working directory. */
  onCwd?: (cwd: string) => void;
  /** Exposes a getter for the terminal's current text selection (for copy). */
  onSelectionReady?: (getSelection: () => string) => void;
  /** Exposes a fn that pastes text through xterm (bracketed paste + newline
   *  normalization), so pasted text behaves like in any other terminal. */
  onPasteReady?: (paste: (text: string) => void) => void;
  /** Exposes a getter for whether the alternate screen is active (a fullscreen
   *  app like nano/vim owns the keyboard — app shortcuts should step aside). */
  onAltScreenReady?: (isAltScreen: () => boolean) => void;
  /** Exposes a fn that opens the in-terminal scrollback search bar. */
  onSearchReady?: (openSearch: () => void) => void;
  /** Exposes a fn that starts quick select (labelled hints on the viewport). */
  onQuickSelectReady?: (start: () => void) => void;
  /** Shows a short app-level toast. */
  onToast?: (msg: string) => void;
  /** Fired when the per-block copy button is clicked, with the block's opaque
   *  marker id (see `onBlockLine`). */
  onCopyBlock?: (markerId: number) => void;
  /** Whether a block (by marker id) has a command worth copying — the hover
   *  copy button is suppressed otherwise (e.g. the bare prompt of a fresh
   *  terminal). */
  canCopyMarker?: (markerId: number) => boolean;
  /** Exposes a function that triggers fit() + refresh() — used by the parent
   * when a tab becomes visible (display:none → display:flex). xterm's WebGL
   * canvas doesn't paint while hidden, so we need an explicit kick after the
   * container is re-laid out. */
  onRefreshReady?: (refresh: () => void) => void;
};

// Optional autocomplete tracing. Enable from the devtools console with:
//   localStorage.setItem("lume.debugAutocomplete", "1")  (then reload)
const AC_DEBUG = (() => {
  try {
    return localStorage.getItem("lume.debugAutocomplete") === "1";
  } catch {
    return false;
  }
})();
const acLog = (...args: unknown[]) => {
  if (AC_DEBUG) console.debug("[lume-ac]", ...args);
};

// Optional dead-key / input-method tracing. Enable from the devtools console
// with: localStorage.setItem("lume.debugIme", "1")  (then reload)
const IME_DEBUG = (() => {
  try {
    return localStorage.getItem("lume.debugIme") === "1";
  } catch {
    return false;
  }
})();
const imeLog = (...args: unknown[]) => {
  if (IME_DEBUG) console.debug("[lume-ime]", ...args);
};

// Appended after the user's font so xterm — which has weak built-in glyph
// fallback — can still find icons/symbols missing from the chosen font (e.g.
// Powerline/Nerd glyphs, or the dashed arrows ⇡⇣ P10k uses). Only the fonts
// actually installed take effect; the rest are ignored by the browser.
const FONT_FALLBACKS =
  '"Symbols Nerd Font Mono", "Symbols Nerd Font", "MesloLGS NF", "Noto Sans Symbols2", "Noto Sans Symbols", "Noto Color Emoji", "DejaVu Sans Mono", "Unifont CSUR", "Unifont Sample", "Unifont", monospace';

function withFallbacks(family: string): string {
  return family ? `${family}, ${FONT_FALLBACKS}` : FONT_FALLBACKS;
}

function bytesToB64(bytes: Uint8Array): string {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(
      ...bytes.subarray(i, Math.min(i + chunk, bytes.length))
    );
  }
  return btoa(bin);
}

// Native grid renderer (Linux): the terminal is painted by a Rust-side model
// under a transparent WebView (docs/native-renderer-plan.md) — ~1-4 ms
// pty→pixel instead of ~14 ms through WebKit's compositor. xterm.js keeps
// running as the interaction model (input, autocomplete anchors, selection,
// search); its canvases are only revealed for states the grid does not
// render: active selection, scrolled-back viewport, open search.
// Default on Linux — kill-switch:
//   localStorage.setItem("lume.noNativeGrid", "1") + reload.
const NATIVE_GRID = (() => {
  try {
    return (
      navigator.userAgent.includes("Linux") &&
      localStorage.getItem("lume.noNativeGrid") !== "1"
    );
  } catch {
    return false;
  }
})();

// One shared slow tick for every native-grid pane (instead of one interval
// per pane): catches position-only moves (e.g. a sidebar opening shifts the
// pane without resizing it, which ResizeObserver can't see). Runs only while
// at least one watcher is registered; each watcher skips hidden panes.
const layoutWatchers = new Set<() => void>();
let layoutTimer: ReturnType<typeof setInterval> | undefined;
const runLayoutWatchers = () => {
  for (const fn of layoutWatchers) fn();
};
function watchLayout(fn: () => void): () => void {
  layoutWatchers.add(fn);
  layoutTimer ??= setInterval(() => {
    if (!document.hidden) runLayoutWatchers();
  }, 500);
  window.addEventListener("resize", runLayoutWatchers);
  return () => {
    layoutWatchers.delete(fn);
    if (layoutWatchers.size === 0) {
      if (layoutTimer) clearInterval(layoutTimer);
      layoutTimer = undefined;
      window.removeEventListener("resize", runLayoutWatchers);
    }
  };
}

function onAliases(p: { items?: AliasItem[] }) {
  if (p.items?.length) recordAliases(p.items);
}

export default function Terminal(props: TerminalProps) {
  let containerRef: HTMLDivElement | undefined;
  let term: XTerm | undefined;
  let fit: FitAddon | undefined;
  let ptyId: number | undefined;
  let nativeGridAttached = false;
  let nativeGridUnwatch: (() => void) | undefined;
  // Set by the native-grid attach: called from the selection-service refresh
  // patch below so the native highlight follows the drag LIVE (xterm's public
  // onSelectionChange only fires on mouseup).
  let nativeSelectionSync: (() => void) | null = null;
  // Set by the native-grid attach: the live-apply appearance effect calls it
  // so font/theme changes reach the native painter (attach carries the style
  // and is idempotent — it replaces the model and retires the glyph cache).
  let nativeGridReattach: (() => void) | null = null;
  let nativeGridReattachTimer: ReturnType<typeof setTimeout> | undefined;
  // Shared dispatcher subscriptions (one Tauri listener per event name).
  let unlistenExit: PaneSubscription | undefined;
  let unlistenBlock: PaneSubscription | undefined;
  let unlistenCwd: PaneSubscription | undefined;
  let unlistenAliases: (() => void) | undefined;
  const encoder = new TextEncoder();
  // Markers indexed by an opaque id we hand to Tabs. The id is sequential and
  // stable for the lifetime of the session; the underlying IMarker tracks the
  // actual buffer row through scrollback evictions.
  const markers = new Map<number, IMarker>();
  let nextMarkerId = 0;
  // Marker of the most recent prompt: replaced (not stacked) when the shell
  // redraws an idle prompt (SIGWINCH, empty Enter).
  let lastPromptMarkerId: number | null = null;
  // Assigned inside onMount; let the render/top-level effect reach the popup
  // controls that live in onMount's scope.
  let closeAcRef: (() => void) | null = null;
  let acceptAcRef: (() => void) | null = null;

  // --- Scrollback search state ---
  let searchAddon: SearchAddon | undefined;
  let searchInputRef: HTMLInputElement | undefined;
  const [searchOpen, setSearchOpen] = createSignal(false);
  const [searchQuery, setSearchQuery] = createSignal("");
  const [searchResults, setSearchResults] = createSignal({ index: 0, count: 0 });
  const [searchPos, setSearchPos] = createSignal({ top: 0, right: 0 });

  const runSearch = (forward: boolean) => {
    if (!searchAddon) return;
    const q = searchQuery();
    if (!q) {
      searchAddon.clearDecorations();
      setSearchResults({ index: 0, count: 0 });
      return;
    }
    const th = props.appearance.theme;
    const opts = {
      caseSensitive: false,
      decorations: {
        matchBackground: th.selection,
        matchBorder: th.selection,
        matchOverviewRuler: th.accent,
        activeMatchBackground: th.accent,
        activeMatchBorder: th.accent,
        activeMatchColorOverviewRuler: th.accent,
      },
    };
    if (forward) searchAddon.findNext(q, opts);
    else searchAddon.findPrevious(q, opts);
  };

  /** Open an OSC 8 target: http(s)/mailto through the opener, file:// only
   *  when local (revealed in the file manager, which the default opener
   *  permissions allow). Anything else is ignored. */
  const openOscLink = (uri: string) => {
    let u: URL;
    try {
      u = new URL(uri);
    } catch {
      return;
    }
    if (["http:", "https:", "mailto:"].includes(u.protocol)) {
      openUrl(uri).catch(console.error);
    } else if (
      u.protocol === "file:" &&
      (u.hostname === "" || u.hostname === "localhost")
    ) {
      const path = decodeURIComponent(u.pathname).replace(/^\/([A-Za-z]:)/, "$1");
      revealItemInDir(path).catch(console.error);
    }
  };

  /** Quick select: label the URLs / paths / hashes / IPs / e-mails of the
   *  viewport; a label copies, Shift+label types the text at the prompt. */
  const startHints = () => {
    if (!term || !containerRef) return;
    const screen = containerRef.querySelector(".xterm-screen");
    if (!screen) return;
    const buf = term.buffer.active;
    const matches = scanBuffer(buf, term.cols, buf.viewportY, term.rows).map(
      (m) => ({ ...m, row: m.row - buf.viewportY })
    );
    if (!matches.length) {
      props.onToast?.(t("quickSelect.none"));
      return;
    }
    const r = screen.getBoundingClientRect();
    startQuickSelect({
      matches,
      originX: r.left,
      originY: r.top,
      cellW: r.width / term.cols,
      cellH: r.height / term.rows,
      onCopy: (text) => {
        void copyText(text);
        props.onToast?.(t("quickSelect.copied", { text }));
      },
      onInsert: (text) => {
        if (ptyId === undefined) return;
        invoke("pty_write", {
          id: ptyId,
          dataB64: bytesToB64(encoder.encode(text)),
        }).catch(console.error);
      },
      onDone: () => term?.focus(),
    });
  };

  const openSearchBar = () => {
    if (containerRef) {
      const r = containerRef.getBoundingClientRect();
      setSearchPos({
        top: Math.max(8, r.top + 8),
        right: Math.max(8, window.innerWidth - r.right + 12),
      });
    }
    const sel = term?.getSelection();
    if (sel && !sel.includes("\n")) setSearchQuery(sel);
    setSearchOpen(true);
    queueMicrotask(() => {
      searchInputRef?.focus();
      searchInputRef?.select();
      if (searchQuery()) runSearch(true);
    });
  };

  const closeSearchBar = () => {
    setSearchOpen(false);
    searchAddon?.clearDecorations();
    term?.focus();
  };

  // --- Inline autocomplete state ---
  const [acItems, setAcItems] = createSignal<Suggestion[]>([]);
  const [acIndex, setAcIndex] = createSignal(0);
  const [acOpen, setAcOpen] = createSignal(false);
  const [acPos, setAcPos] = createSignal<AcPosition>({
    x: 0,
    y: 0,
    above: false,
    maxWidth: 360,
  });
  // Absolute buffer row/col where the editable command line begins. `null`
  // means "not at a prompt" → no suggestions. It's set two ways:
  //   - precisely by the OSC 133;B handler (prompt end), when the shell emits it;
  //   - prompt-agnostically on the first keystroke after a prompt (works with
  //     dynamic prompts like Powerlevel10k/starship that never emit B), reading
  //     the cursor position the shell left at the start of the command line.
  let anchorRow: number | null = null;
  let anchorCol = 0;
  // Armed on OSC 133;A (new prompt incoming); the next onData captures the
  // anchor from the cursor, then disarms.
  let awaitingFirstInput = false;
  let currentCwd = "";
  // Input we last dismissed with Esc; suppresses reopening until it changes.
  let dismissedInput: string | null = null;
  // True once the user types a printable char at the current prompt. Line
  // rewrites that aren't typing (history recall via ↑/↓, shell echo, output)
  // may refresh an already-open popup but must never pop it open on their own —
  // otherwise recalling a completable command steals the arrow keys.
  let typedSincePrompt = false;
  // Monotonic counter to discard stale async path-completion responses.
  let acReqSeq = 0;
  // True once the user moved the selection with the arrows / mouse: only then
  // is the highlighted row preserved across a list re-render.
  let acUserPicked = false;
  // Fish-style ghost text (best history continuation) drawn after the cursor.
  // The DOM node is imperative (like the copy button), the signal only drives
  // the popup's "→ history" footer hint.
  let ghostEl: HTMLDivElement | undefined;
  let ghostSuffix = "";
  const [acGhost, setAcGhost] = createSignal(false);
  let acRaf = 0;

  // onMount below is async; past the first `await` Solid's reactive owner is
  // gone, so an onCleanup() registered there is "outside a root" and never
  // runs (leaking listeners/observers). Capture the owner now and re-enter it
  // to register cleanups that actually dispose on unmount.
  const owner = getOwner();
  // Set by the top-level onCleanup: the async onMount continuation checks it
  // after every await — a pane closed mid-mount must release whatever the
  // already-run cleanup couldn't see (listeners, the spawned PTY, the grid).
  let disposed = false;
  const addCleanup = (fn: () => void) => {
    // Registering on a disposed owner would silently never run: dispose now.
    if (disposed) return fn();
    return owner ? runWithOwner(owner, () => onCleanup(fn)) : onCleanup(fn);
  };

  onMount(async () => {
    if (!containerRef) return;

    term = new XTerm({
      fontFamily: withFallbacks(props.appearance.fontFamily),
      fontSize: props.appearance.fontSize,
      cursorBlink: props.appearance.cursorBlink,
      cursorStyle: props.appearance.cursorStyle,
      allowProposedApi: true,
      scrollback: props.appearance.scrollback,
      // Disable smooth scrolling — it's a noticeable lag tax on WebKit2GTK.
      smoothScrollDuration: 0,
      lineHeight: props.appearance.lineHeight,
      letterSpacing: props.appearance.letterSpacing,
      fontWeight: props.appearance.fontWeight,
      fontWeightBold: props.appearance.fontWeightBold,
      drawBoldTextInBrightColors: props.appearance.boldIsBright,
      // OSC 8 hyperlinks (ls --hyperlink, gcc, ...): same Ctrl/Cmd+click
      // gesture as the URL links below.
      linkHandler: {
        activate: (event, text) => {
          if (event.ctrlKey || event.metaKey) openOscLink(text);
        },
      },
      theme: toXtermTheme(props.appearance.theme),
    });
    fit = new FitAddon();
    term.loadAddon(fit);
    let serialize: SerializeAddon | undefined;
    if (NATIVE_GRID) {
      // Used to resync the native grid model from xterm's real buffer after
      // resizes (the two terminals' reflow algorithms differ).
      serialize = new SerializeAddon();
      term.loadAddon(serialize);
    }
    term.open(containerRef);

    // xterm on Linux re-extracts the ENTIRE selection text on every mousemove
    // of a drag (twice, via the `selectionText` getter) and mirrors it into its
    // hidden textarea (`value` + `select()`), just to keep the X11 PRIMARY
    // selection live for middle-click paste. That's O(selected rows) work at
    // mouse-event rate — measured 45% WebProcess CPU for a ~45-row drag vs 12%
    // for a 1-row one. Middle-click paste only needs PRIMARY to be correct once
    // the drag ENDS, so: strip the per-move sync (refresh(false)) and replay a
    // single genuine refresh(true) on mouseup.
    {
      const selSvc = (
        term as unknown as {
          _core?: { _selectionService?: { refresh: (linux?: boolean) => void } };
        }
      )._core?._selectionService;
      if (selSvc) {
        const origRefresh = selSvc.refresh.bind(selSvc);
        selSvc.refresh = () => {
          origRefresh(false);
          // refresh() fires on every mousemove of a drag: mirror the live
          // selection into the native grid (no-op when the grid is off).
          nativeSelectionSync?.();
        };
        const syncPrimaryOnMouseUp = (e: MouseEvent) => {
          if (e.button === 0 && term?.hasSelection()) origRefresh(true);
        };
        // Document-level: the drag can end outside the terminal (or window).
        document.addEventListener("mouseup", syncPrimaryOnMouseUp);
        addCleanup(() =>
          document.removeEventListener("mouseup", syncPrimaryOnMouseUp)
        );
      }
    }

    // With the native grid (Linux) xterm is only the input/selection model:
    // its screen is hidden, so neither the WebGL renderer nor the forced
    // synchronous render are worth their cost. They are installed up front
    // when the web renderer paints, or lazily if the native attach fails
    // (xterm then becomes the painter again).
    let painterInstalled = false;
    const installXtermPainter = () => {
      if (painterInstalled || disposed || !term) return;
      painterInstalled = true;
      // xterm coalesces redraws behind a requestAnimationFrame (RenderDebouncer):
      // a keystroke echo parsed at time T is drawn at the next rAF (~+8ms avg)
      // and WebKit composites the canvas one frame later (~+8ms) — two frame
      // quantizations on every echo. Measured pty-write→paint: 31ms median on
      // the release build vs 1.1ms for gnome-terminal on the same machine. An
      // interactive echo is a tiny redraw, so draw it synchronously as soon as
      // its chunk is parsed and let the already-scheduled rAF no-op. Under flood
      // (builds, `yes`) keep the rAF batching: if we sync-rendered <8ms ago,
      // fall through to the pending frame instead of redrawing per chunk.
      // Kill-switch: `localStorage.setItem("lume.noSyncRender","1")` + reload.
      {
        const deb = (
          term as unknown as {
            _core?: {
              _renderService?: {
                _renderDebouncer?: {
                  _animationFrame?: number;
                  _innerRefresh: () => void;
                };
              };
            };
          }
        )._core?._renderService?._renderDebouncer;
        const syncRenderOff = (() => {
          try {
            return localStorage.getItem("lume.noSyncRender") === "1";
          } catch {
            return false;
          }
        })();
        if (deb?._innerRefresh && !syncRenderOff) {
          let lastSyncRender = 0;
          const flushSub = term.onWriteParsed(() => {
            // No pending frame means the parse dirtied no rows — nothing to do.
            // (Also the steady state for hidden panes: their render service is
            // paused, so nothing schedules frames until the pane is shown.)
            if (deb._animationFrame === undefined) return;
            const now = performance.now();
            if (now - lastSyncRender < 8) return;
            lastSyncRender = now;
            cancelAnimationFrame(deb._animationFrame);
            deb._animationFrame = undefined;
            deb._innerRefresh();
          });
          addCleanup(() => flushSub.dispose());
        }
      }
      // The WebGL renderer is fast but has glyph-rendering gaps (some Nerd Font /
      // icon glyphs render as tofu where the DOM renderer would fall back fine).
      // Allow disabling it: `localStorage.setItem("lume.noWebgl","1")` + reload.
      const useWebgl = (() => {
        try {
          return localStorage.getItem("lume.noWebgl") !== "1";
        } catch {
          return true;
        }
      })();
      if (useWebgl) {
        // Context losses happen (GPU reset, VRAM pressure, suspend/resume —
        // common with DisplayLink); without a retry the terminal silently runs
        // on the much slower DOM renderer until an app restart.
        let webglRetries = 0;
        let webglRetryTimer: ReturnType<typeof setTimeout> | undefined;
        const loadWebgl = () => {
          if (disposed || !term) return;
          try {
            const webgl = new WebglAddon();
            webgl.onContextLoss(() => {
              console.warn("[lume] WebGL context lost, disposing addon");
              webgl.dispose();
              if (webglRetries++ < 3) {
                webglRetryTimer = setTimeout(loadWebgl, 2000 * webglRetries);
              }
            });
            term!.loadAddon(webgl);
          } catch (e) {
            console.warn("[lume] WebGL addon failed, falling back to DOM renderer", e);
          }
        };
        loadWebgl();
        addCleanup(() => {
          if (webglRetryTimer) clearTimeout(webglRetryTimer);
        });
      }
    };
    if (!NATIVE_GRID) installXtermPainter();

    // Clickable links: Ctrl/Cmd+click opens URLs externally (via the OS), like
    // VS Code's terminal — a plain click stays available for text selection.
    term.loadAddon(
      new WebLinksAddon((event, uri) => {
        if (event.ctrlKey || event.metaKey) openUrl(uri).catch(console.error);
      })
    );

    // Scrollback search.
    searchAddon = new SearchAddon();
    term.loadAddon(searchAddon);
    searchAddon.onDidChangeResults((r) =>
      setSearchResults({ index: (r?.resultIndex ?? -1) + 1, count: r?.resultCount ?? 0 })
    );
    // Wait one frame so flex layout has time to compute the container's real
    // size — otherwise fit() reads 0x0 (or the default 80x24) and we spawn
    // the shell at the wrong dimensions.
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => resolve())
    );
    if (disposed) return;
    if (containerRef) {
      const rect = containerRef.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        try {
          fit.fit();
        } catch {}
      }
    }

    // --- Autocomplete helpers (defined before the OSC handler so it can call
    // them; only ever invoked once PTY data starts flowing) ---

    // Force xterm to repaint its viewport. The WebGL canvas only redraws on
    // terminal changes, so when an overlay appears/disappears the compositor can
    // leave the canvas blank until the next draw — this kicks one explicitly.
    const requestRepaint = () => {
      requestAnimationFrame(() => {
        try {
          if (term) term.refresh(0, term.rows - 1);
        } catch {
          /* ignore */
        }
      });
    };

    const closeAutocomplete = () => {
      const wasOpen = acOpen();
      if (wasOpen) setAcOpen(false);
      if (acItems().length) setAcItems([]);
      setAcIndex(0);
      acUserPicked = false;
      if (wasOpen) requestRepaint();
    };

    const cellSize = (): { w: number; h: number } => {
      const cell = (
        term as unknown as {
          _core?: {
            _renderService?: {
              dimensions?: { css?: { cell?: { width?: number; height?: number } } };
            };
          };
        }
      )._core?._renderService?.dimensions?.css?.cell;
      if (cell?.width && cell?.height) return { w: cell.width, h: cell.height };
      const w = containerRef ? containerRef.clientWidth / (term?.cols || 80) : 8;
      const h = containerRef ? containerRef.clientHeight / (term?.rows || 24) : 16;
      return { w, h };
    };

    // Read the command line the user is typing: the buffer text from the anchor
    // to the cursor. `atEnd` is false when the cursor sits left of the typed
    // text's end (mid-line edit) — we only complete when appending is safe.
    const readInput = (): { text: string; atEnd: boolean } | null => {
      if (!term || anchorRow === null) return null;
      const buf = term.buffer.active;
      const curRow = buf.baseY + buf.cursorY;
      const curCol = buf.cursorX;
      // V1 handles single-row command lines (the overwhelming majority).
      if (curRow !== anchorRow || curCol < anchorCol) return null;
      const line = buf.getLine(curRow);
      if (!line) return null;
      const text = line.translateToString(false, anchorCol, curCol);
      // "At end" = no command-line text immediately right of the cursor. We only
      // inspect the single cell at the cursor (NOT the whole trimmed line):
      // a space/empty cell is fine — it's trailing input or padding before a
      // right-aligned prompt (Powerlevel10k's RPROMPT lives on this same row).
      // A non-space means the cursor is mid-line (left-arrow edit), where a
      // suffix-append would be wrong, so we suppress suggestions.
      const nextChars = line.getCell(curCol)?.getChars() ?? "";
      const atEnd = nextChars === "" || nextChars === " ";
      return { text, atEnd };
    };

    const positionFor = (count: number): AcPosition => {
      const fallback: AcPosition = { x: 0, y: 0, above: false, maxWidth: 360 };
      if (!term || !containerRef) return fallback;
      const buf = term.buffer.active;
      const rowInView = buf.baseY + buf.cursorY - buf.viewportY;
      const { w, h } = cellSize();
      const rect = containerRef.getBoundingClientRect();
      const x = Math.max(
        8,
        Math.min(rect.left + anchorCol * w, window.innerWidth - 240)
      );
      const lineTop = rect.top + rowInView * h;
      const belowY = lineTop + h;
      const estHeight = Math.min(count, 8) * 26 + 30;
      const above =
        belowY + estHeight > window.innerHeight - 8 && lineTop - estHeight > 8;
      const maxWidth = Math.max(220, Math.min(560, window.innerWidth - x - 12));
      return { x, y: above ? lineTop : belowY, above, maxWidth };
    };

    const showSuggestions = (items: Suggestion[]) => {
      if (items.length === 0) {
        closeAutocomplete();
        return;
      }
      acLog("show", items.length, items.map((s) => s.value));
      const wasOpen = acOpen();
      // Follow the user's pick across a re-render (the async path pass lands
      // after the sync one) — but ONLY if they actually moved: otherwise the
      // auto-selected first row is tracked by value and the highlight ends up
      // on an arbitrary row once the list is reordered.
      const prevSel =
        wasOpen && acUserPicked ? acItems()[acIndex()]?.value : undefined;
      setAcItems(items);
      const found = prevSel ? items.findIndex((s) => s.value === prevSel) : -1;
      setAcIndex(found >= 0 ? found : 0);
      setAcPos(positionFor(items.length));
      if (!wasOpen) {
        setAcOpen(true);
        requestRepaint();
      }
    };

    // --- Ghost text: the best history line, drawn dim after the cursor ---
    // A plain DOM child of the host (like the copy button / block flash) so the
    // WebGL canvas is untouched; reported as an overlay rect so the native grid
    // leaves those pixels alone (see OVERLAY_SEL in Tabs.tsx).
    const hideGhost = () => {
      if (!ghostSuffix) return;
      ghostSuffix = "";
      setAcGhost(false);
      if (ghostEl) ghostEl.style.display = "none";
      window.dispatchEvent(new Event("lume-overlay-sync"));
    };

    const updateGhost = (input: string) => {
      const suffix = ghostCompletion(input);
      if (!suffix || !term || !containerRef) {
        hideGhost();
        return;
      }
      const buf = term.buffer.active;
      const rowInView = buf.baseY + buf.cursorY - buf.viewportY;
      const { w, h } = cellSize();
      // Never spill past the pane's right edge — it would sit on the DOM
      // border ring and, under the native grid, on pixels nobody repaints.
      const room = Math.max(0, (term.cols - buf.cursorX) * w);
      if (room < w) {
        hideGhost();
        return;
      }
      if (!ghostEl) {
        ghostEl = document.createElement("div");
        ghostEl.className = "lume-ghost";
        containerRef.appendChild(ghostEl);
      }
      ghostSuffix = suffix;
      ghostEl.textContent = suffix;
      ghostEl.style.left = `${buf.cursorX * w}px`;
      ghostEl.style.top = `${rowInView * h}px`;
      ghostEl.style.height = `${h}px`;
      ghostEl.style.lineHeight = `${h}px`;
      ghostEl.style.maxWidth = `${room}px`;
      ghostEl.style.fontFamily = withFallbacks(props.appearance.fontFamily);
      ghostEl.style.fontSize = `${props.appearance.fontSize}px`;
      // Opaque background in the terminal's own color: under the native grid
      // the pixels behind an overlay rect are not painted by the grid.
      ghostEl.style.background = props.appearance.theme.background;
      ghostEl.style.display = "";
      setAcGhost(true);
      window.dispatchEvent(new Event("lume-overlay-sync"));
    };

    /** Append the ghost's suffix to the shell's line (fish's → / End). */
    const acceptGhost = () => {
      const suffix = ghostSuffix;
      hideGhost();
      closeAutocomplete();
      if (!suffix || ptyId === undefined) return;
      const bytes = encoder.encode(suffix);
      invoke("pty_write", { id: ptyId, dataB64: bytesToB64(bytes) }).catch(
        console.error
      );
    };

    const recompute = () => {
      const r = readInput();
      acLog("recompute", { anchor: anchorRow, cwd: currentCwd, result: r });
      if (!r || !r.atEnd || r.text.trim().length === 0) {
        hideGhost();
        closeAutocomplete();
        return;
      }
      // Only a genuine keystroke may OPEN the popup (or raise the ghost). A
      // line that changed for any other reason — shell history recall with
      // ↑/↓, output redraw — leaves both closed, so arrow-key history
      // navigation isn't hijacked and → keeps moving the cursor.
      if (!acOpen() && !typedSincePrompt) {
        hideGhost();
        return;
      }
      const input = r.text;
      if (dismissedInput !== null) {
        if (input === dismissedInput) return;
        dismissedInput = null;
      }
      const firstToken = /\s/.test(input) ? "" : input;
      // History renders as ghost text after the cursor (fish-style), NOT in
      // the popup: → accepts the ghost, Tab accepts the popup selection.
      updateGhost(input);
      // Synchronous sources render instantly; the async path source augments.
      showSuggestions(
        mergeSuggestions(
          input,
          orderSuggestionLists(input, {
            aliases: aliasSuggestions(firstToken),
            commands: commandSuggestions(firstToken),
          })
        )
      );
      const req = ++acReqSeq;
      cachedPathSuggestions(input, currentCwd)
        .then((paths) => {
          if (req !== acReqSeq || dismissedInput === input) return;
          const latest = readInput();
          if (!latest || latest.text !== input || !latest.atEnd) return;
          showSuggestions(
            mergeSuggestions(
              input,
              orderSuggestionLists(input, {
                aliases: aliasSuggestions(firstToken),
                commands: commandSuggestions(firstToken),
                paths,
              })
            )
          );
        })
        .catch(() => {});
    };

    // fs_complete hits the disk through IPC: coalesce keystroke bursts
    // (50 ms debounce) and remember recent answers per (cwd, input) for a few
    // seconds — typing then backspacing re-asks the same questions. The
    // debounce resolves superseded calls with [] (the caller's `req` check
    // discards them anyway).
    const PATH_CACHE_TTL = 4000;
    const pathCache = new Map<string, { at: number; paths: Suggestion[] }>();
    let pathTimer: ReturnType<typeof setTimeout> | undefined;
    let pathPending: ((v: Suggestion[]) => void) | undefined;
    const cachedPathSuggestions = (
      input: string,
      cwd: string
    ): Promise<Suggestion[]> => {
      const key = `${cwd}\0${input}`;
      const hit = pathCache.get(key);
      if (hit && performance.now() - hit.at < PATH_CACHE_TTL) {
        return Promise.resolve(hit.paths);
      }
      pathPending?.([]);
      if (pathTimer) clearTimeout(pathTimer);
      return new Promise<Suggestion[]>((resolve) => {
        pathPending = resolve;
        pathTimer = setTimeout(() => {
          pathTimer = undefined;
          pathPending = undefined;
          pathSuggestions(input, cwd)
            .then((paths) => {
              const now = performance.now();
              if (pathCache.size >= 64) {
                for (const [k, v] of pathCache) {
                  if (now - v.at >= PATH_CACHE_TTL) pathCache.delete(k);
                }
                if (pathCache.size >= 64) pathCache.clear();
              }
              pathCache.set(key, { at: now, paths });
              resolve(paths);
            })
            .catch(() => resolve([]));
        }, 50);
      });
    };
    addCleanup(() => {
      if (pathTimer) clearTimeout(pathTimer);
    });

    const scheduleRecompute = () => {
      if (acRaf) return;
      acRaf = requestAnimationFrame(() => {
        acRaf = 0;
        try {
          recompute();
        } catch (err) {
          acLog("recompute error", err);
          closeAutocomplete();
        }
      });
    };

    const acceptCurrent = () => {
      const it = acItems()[acIndex()];
      const r = readInput();
      closeAutocomplete();
      if (!it || !r || !it.value.startsWith(r.text)) return;
      const suffix = it.value.slice(r.text.length);
      if (suffix && ptyId !== undefined) {
        const bytes = encoder.encode(suffix);
        invoke("pty_write", { id: ptyId, dataB64: bytesToB64(bytes) }).catch(
          console.error
        );
      }
    };

    const dismissAutocomplete = () => {
      const r = readInput();
      dismissedInput = r ? r.text : "";
      hideGhost();
      closeAutocomplete();
    };

    // OSC 133 handler: fires synchronously when xterm processes an OSC 133
    // marker. We forward 133;A (prompt start) and 133;B (prompt end) from Rust;
    // the rest are stripped there.
    //   - A: register an IMarker on the prompt row so xterm follows it through
    //     scrollback trimming (block click→scroll); also invalidate the stale
    //     autocomplete anchor since a new prompt is incoming.
    //   - B: record the cursor position as the command-line anchor.
    term.parser.registerOscHandler(133, (data: string): boolean => {
      if (!term) return true;
      const kind = data.split(";")[0];
      acLog("OSC 133;" + kind);
      if (kind === "A") {
        anchorRow = null;
        awaitingFirstInput = true;
        typedSincePrompt = false;
        closeAutocomplete();
        // Prompt REDRAW dedupe: the shell re-emits the whole prompt (with
        // its OSC 133;A) on every SIGWINCH and empty Enter. If the previous
        // prompt never ran a command, this A is a redraw of the same idle
        // prompt, not a new block — drop the stale marker instead of
        // stacking one block per redraw.
        if (lastPromptMarkerId !== null) {
          const prev = markers.get(lastPromptMarkerId);
          if (
            prev &&
            !prev.isDisposed &&
            !(props.canCopyMarker?.(lastPromptMarkerId) ?? true)
          ) {
            prev.dispose();
          }
        }
        const buf = term.buffer.active;
        // Cursor mid-line? Most shells will emit a CR/LF before drawing the
        // prompt, so the prompt lands one row below the current cursor row.
        const bump = buf.cursorX > 0 ? 1 : 0;
        const marker = term.registerMarker(bump);
        if (marker) {
          const id = nextMarkerId++;
          markers.set(id, marker);
          marker.onDispose(() => markers.delete(id));
          lastPromptMarkerId = id;
          props.onBlockLine?.(id);
        }
      } else if (kind === "B") {
        const buf = term.buffer.active;
        anchorRow = buf.baseY + buf.cursorY;
        anchorCol = buf.cursorX;
        awaitingFirstInput = false;
        dismissedInput = null;
        scheduleRecompute();
      }
      return true;
    });

    // xterm defers the first write of an idle buffer to a `setTimeout` task
    // unless the data directly follows user input (its `_didUserInput` fast
    // path parses synchronously). Upstream only arms that flag from its own
    // textarea input, which never happens here — our keystrokes round-trip
    // through the PTY and come back as regular writes. Arm it ourselves on
    // every chunk: when the buffer is idle (the interactive case — a keystroke
    // echo) the chunk parses synchronously; mid-burst the flag is ignored and
    // batching behaves exactly as before.
    const writeBufForFastPath = (
      term as unknown as {
        _core?: { _writeBuffer?: { _didUserInput?: boolean } };
      }
    )._core?._writeBuffer;
    // Absolute count of PTY stream bytes xterm has fully parsed. Sent along
    // with native-grid resync dumps so the Rust side can replay exactly the
    // bytes its model has applied beyond the dump (its feed runs ahead of
    // xterm's write queue). The write callback fires synchronously after the
    // chunk is parsed, so (buffer state, counter) are always consistent.
    let ptyBytesParsed = 0;
    const fastWrite = (bytes: Uint8Array) => {
      if (writeBufForFastPath) writeBufForFastPath._didUserInput = true;
      const n = bytes.length;
      term?.write(bytes, () => {
        ptyBytesParsed += n;
      });
    };

    // Raw output arrives on a per-pane channel (created below, passed to
    // pty_spawn): point-to-point ArrayBuffer delivery, no base64, no JSON
    // envelope, no event broadcast for the other panes to filter out. Channel
    // messages are ordered and buffered from the moment the channel object
    // exists, so — unlike the events below — the shell's first bytes (banner,
    // first prompt) can't be missed and need no pending-queue dance.
    const outputChannel = new Channel<ArrayBuffer>();
    outputChannel.onmessage = (buf) => fastWrite(new Uint8Array(buf));

    // Register listeners BEFORE spawning the PTY so we don't miss the shell's
    // initial output (banner, first prompt). The Rust reader thread starts
    // as soon as the PTY is spawned, and on a busy event loop the listener
    // registration after the await could miss those early bytes.
    const pendingBlocks: PtyBlock[] = [];
    const pendingCwd: { id: number; cwd: string }[] = [];

    unlistenExit = await subscribePaneEvent<PtyExit>("pty:exit", (p) => {
      if (p.id !== ptyId) return;
      term?.write("\r\n\x1b[2m[process exited]\x1b[0m\r\n");
      props.onExit?.();
    });

    unlistenBlock = await subscribePaneEvent<PtyBlock>("pty:block", (p) => {
      if (ptyId === undefined) {
        pendingBlocks.push(p);
        return;
      }
      if (p.id !== ptyId) return;
      // The command line is submitted (output starting) or a new prompt is
      // starting — either way the autocomplete anchor is no longer valid.
      if (p.kind === "outputStart" || p.kind === "promptStart") {
        anchorRow = null;
        pathCache.clear(); // a command ran: the disk may have changed
        closeAutocomplete();
      }
      props.onBlock?.(p);
    });

    unlistenCwd = await subscribePaneEvent<{ id: number; cwd: string }>("pty:cwd", (p) => {
      if (ptyId === undefined) {
        pendingCwd.push(p);
        return;
      }
      if (p.id !== ptyId) return;
      currentCwd = p.cwd;
      props.onCwd?.(p.cwd);
    });

    // Aliases are user-global and pushed once per shell at startup; record them
    // whenever they arrive (no ptyId gate — every pane reports the same set).
    // Module-level handler: all panes share one call per event.
    unlistenAliases = await subscribeGlobalPaneEvent<{
      id: number;
      items: AliasItem[];
    }>("pty:aliases", onAliases);

    // Closed while the listens above were in flight: the top-level onCleanup
    // already ran and saw nothing to release — undo what was just created.
    // (Whatever it DID see has been unlistened already; a second call is a
    // no-op.)
    if (disposed) {
      unlistenExit?.dispose();
      unlistenBlock?.dispose();
      unlistenCwd?.dispose();
      unlistenAliases?.();
      return;
    }

    // From now on each subscription only receives its own PTY's events.
    const bindPaneEvents = () => {
      if (ptyId === undefined) return;
      unlistenExit?.bind(ptyId);
      unlistenBlock?.bind(ptyId);
      unlistenCwd?.bind(ptyId);
    };

    const { cols, rows } = term;
    if (props.remoteUrl) {
      term.write(`\x1b[2m${t("remoteClient.connecting")}\x1b[0m\r\n`);
      try {
        const info = await invoke<RemoteConnectInfo>("remote_client_connect", {
          url: props.remoteUrl,
          rows,
          cols,
          onOutput: outputChannel,
        });
        ptyId = info.id;
        bindPaneEvents();
        props.onRemoteConnected?.(info);
        // Connection drops / reconnects / revocation, as status lines.
        const un = await listen<{ id: number; status: string }>(
          "remote-client:status",
          (e) => {
            if (e.payload.id !== ptyId) return;
            const st = e.payload.status;
            const color = st === "revoked" ? "31" : "2";
            term?.write(
              `\r\n\x1b[${color}m[${t(`remoteClient.status.${st}`)}]\x1b[0m\r\n`
            );
          }
        );
        addCleanup(un);
      } catch (e) {
        // Keep the pane: the message says what to do (pair, check address…).
        term?.write(`\r\n\x1b[31m${remoteErrorText(String(e))}\x1b[0m\r\n`);
        return;
      }
    } else {
      ptyId = await invoke<number>("pty_spawn", {
        rows,
        cols,
        cwd: props.initialCwd ?? null,
        onOutput: outputChannel,
      });
      bindPaneEvents();
    }
    // Closed while spawning: nobody owns this shell anymore — kill it now.
    if (disposed) {
      invoke("pty_kill", { id: ptyId }).catch(() => {});
      return;
    }
    props.onSpawned?.(ptyId);
    props.onFocusReady?.(() => term?.focus());
    props.onSelectionReady?.(() => term?.getSelection() ?? "");
    props.onPasteReady?.((text) => term?.paste(text));
    props.onAltScreenReady?.(() => term?.buffer.active.type === "alternate");
    props.onSearchReady?.(openSearchBar);
    props.onQuickSelectReady?.(startHints);

    // Native grid renderer (Linux) — attach this pane's grid. On failure we
    // simply keep xterm visible (web fallback), nothing else changes.
    if (NATIVE_GRID && containerRef) {
      const th = props.appearance.theme;
      // ANY layout change (sidebar toggles, split drags, window resizes,
      // panel switches…) shifts this pane's rect: the grid follows every
      // observed change live, then resyncs its model from a full xterm
      // buffer dump once the layout has been stable for 250 ms. One generic
      // mechanism instead of per-trigger heuristics.
      const gridRect = () => {
        const r = containerRef!.getBoundingClientRect();
        // xterm's real cell size (CSS px): the grid must use the exact same
        // glyph grid or the two renderings drift apart (rect/cols includes
        // padding and rounding).
        const cell = (
          term as unknown as {
            _core?: {
              _renderService?: {
                dimensions?: { css?: { cell?: { width?: number; height?: number } } };
              };
            };
          }
        )._core?._renderService?.dimensions?.css?.cell;
        return {
          id: ptyId,
          x: Math.round(r.left),
          y: Math.round(r.top),
          width: Math.round(r.width),
          height: Math.round(r.height),
          cols: term?.cols ?? 80,
          rows: term?.rows ?? 24,
          cellW: cell?.width ?? 0,
          cellH: cell?.height ?? 0,
          // CSS px → device px ratio. WebKit zooms the page for Xft.dpi
          // (fractional scaling, common on i3): DOM coords are then SMALLER
          // than what GTK paints in — the grid rescales by dpr/scale_factor.
          dpr: window.devicePixelRatio || 1,
        };
      };
      // Push the pane's rect/dims to the grid, with a serialized dump of
      // xterm's FULL buffer, scrollback included (colors too): the model is
      // rebuilt from it, so the native rows — and the native scrollback the
      // viewport offset indexes into — can never drift from xterm's after
      // reflow (alacritty and xterm resize/rewrap buffers differently).
      let dumpCols = -1;
      let dumpRows = -1;
      const gridUpdate = () => {
        let dump: string | undefined;
        dumpCols = term?.cols ?? -1;
        dumpRows = term?.rows ?? -1;
        try {
          dump = serialize?.serialize({
            scrollback: props.appearance.scrollback,
          });
        } catch {
          /* addon mid-teardown */
        }
        invoke("native_grid_update", {
          ...gridRect(),
          dump,
          // Stream position the dump corresponds to (bytes xterm has parsed).
          dumpOffset: ptyBytesParsed,
        }).catch(() => {});
      };
      // Mirror xterm's viewport scroll position into the grid: the grid is
      // the ONLY painter of the terminal area (xterm is never revealed), so
      // scrollback viewing happens by offsetting the native display. The two
      // histories stay line-for-line aligned via the full-buffer dumps.
      let offsetRaf = 0;
      const syncOffset = () => {
        if (offsetRaf) return;
        offsetRaf = requestAnimationFrame(() => {
          offsetRaf = 0;
          if (!term || ptyId === undefined) return;
          const buf = term.buffer.active;
          invoke("native_grid_set_offset", {
            id: ptyId,
            offset: Math.max(0, buf.baseY - buf.viewportY),
          }).catch(() => {});
        });
      };
      let lastVisible: boolean | null = null;
      const updateVisibility = () => {
        if (!term || !containerRef || ptyId === undefined) return;
        // Grid visibility = the pane is laid out (its tab is shown; hidden
        // tabs collapse the rect to 0). There is NO fallback to xterm
        // anymore: scrollback, search and selection are all painted
        // natively, DOM overlays stay visible through overlay rects.
        // NOTE: props.active() is the FOCUSED pane, not tab visibility — all
        // panes of the visible tab must show their grid.
        const r = containerRef.getBoundingClientRect();
        const visible = r.width > 0 && r.height > 0;
        if (visible !== lastVisible) {
          lastVisible = visible;
          invoke("native_grid_set_visible", { id: ptyId, visible }).catch(
            () => {}
          );
        }
      };
      // Everything the native painter needs to (re)build a pane's style —
      // sent at first attach, and again on appearance changes via
      // `nativeGridReattach` (the grid learns font/theme ONLY through attach).
      const attachPayload = () => ({
        ...gridRect(),
        // The WHOLE stack, not just its head: the first family of the default
        // config is "Menlo", which exists on macOS only — on Linux fontconfig
        // substitutes it with an arbitrary (often proportional) face, while
        // xterm sizes its cells from the first family that actually resolves
        // further down the list. The grid then painted a different font than
        // the one the grid geometry was measured for. Pango's set_family()
        // takes a comma-separated list and walks it like CSS does, so passing
        // the stack verbatim makes both renderers land on the same face.
        // The CSS generics are dropped here rather than passed through: the
        // grid appends its own tail (Unifont CSUR for nerd/powerline glyphs,
        // then monospace), and a `monospace` sitting in the middle of the
        // list would resolve first and swallow that fallback.
        fontFamily: (props.appearance.fontFamily || "monospace")
          .split(",")
          .map((f) => f.replace(/["']/g, "").trim())
          .filter((f) => f && !/^(monospace|sans-serif|serif|system-ui)$/i.test(f))
          .join(","),
        fontPx: props.appearance.fontSize,
        lineHeight: props.appearance.lineHeight,
        letterSpacing: props.appearance.letterSpacing,
        fontWeight: props.appearance.fontWeight,
        fontWeightBold: props.appearance.fontWeightBold,
        boldIsBright: props.appearance.boldIsBright,
        ligatures: props.appearance.ligatures,
        cursorBlink: props.appearance.cursorBlink,
        cursorStyle: props.appearance.cursorStyle,
        // Native scrollback sized like xterm's: the mirrored viewport offset
        // must index the same history depth on both sides.
        history: props.appearance.scrollback,
        theme: {
          background: th.background,
          foreground: th.foreground,
          cursor: th.cursor,
          selection: th.selection,
          ansi: [
            th.black,
            th.red,
            th.green,
            th.yellow,
            th.blue,
            th.magenta,
            th.cyan,
            th.white,
            th.brightBlack,
            th.brightRed,
            th.brightGreen,
            th.brightYellow,
            th.brightBlue,
            th.brightMagenta,
            th.brightCyan,
            th.brightWhite,
          ],
        },
      });
      const doAttach = () =>
        invoke("native_grid_attach", attachPayload())
        .then(() => {
          // Attach resolved after the pane closed: the cleanup ran with
          // nativeGridAttached=false — release the Rust model, wire nothing.
          if (disposed) {
            invoke("native_grid_detach", { id: ptyId }).catch(() => {});
            return;
          }
          nativeGridAttached = true;
          containerRef?.classList.add("native-grid");
          updateVisibility();

          // The Rust feed fell behind the PTY broadcast and lost bytes: its
          // model is corrupt until rebuilt, so send a full dump right away.
          // Coalesced, and only once xterm has drained its write queue: a dump
          // taken mid-flood lags the Rust model by more than its replay
          // buffer and can't be reconciled (Rust then asks again).
          let resyncTimer: ReturnType<typeof setTimeout> | undefined;
          addCleanup(() => {
            if (resyncTimer) clearTimeout(resyncTimer);
          });
          void subscribePaneEvent<{ id: number }>("grid:resync", (p) => {
            if (p.id !== ptyId || !nativeGridAttached || resyncTimer) return;
            resyncTimer = setTimeout(() => {
              term?.write("", () => {
                resyncTimer = undefined;
                if (nativeGridAttached) gridUpdate();
              });
            }, 150);
          }).then((sub) => {
            sub.bind(ptyId!);
            addCleanup(() => sub.dispose());
          });

          // Mirror the selection into the grid (xterm keeps owning the
          // state: copy & PRIMARY behave exactly as before).
          let selRaf = 0;
          let lastSelKey = "";
          const syncSelection = () => {
            if (selRaf) return;
            selRaf = requestAnimationFrame(() => {
              selRaf = 0;
              syncSelectionNow();
            });
          };
          const syncSelectionNow = () => {
            if (!term || ptyId === undefined) return;
            const pos = term.getSelectionPosition();
            // Despite the typings claiming 1-based coords, the selection
            // model is 0-based (verified on-screen: -1 highlighted the row
            // above). end.x is exclusive. Rows are sent relative to the
            // CURRENT viewport top (viewportY, not baseY): the grid mirrors
            // xterm's scroll offset, so selections made or shown while
            // scrolled back land on the right painted rows.
            const viewTop = term.buffer.active.viewportY;
            const sel = pos
              ? [
                  pos.start.y - viewTop,
                  pos.start.x,
                  pos.end.y - viewTop,
                  pos.end.x,
                ]
              : null;
            // refresh() fires per mousemove but most moves stay inside the
            // same cell: skip the IPC (and the repaint behind it) when the
            // mirrored coords haven't changed.
            const key = sel ? sel.join(",") : "";
            if (key === lastSelKey) return;
            lastSelKey = key;
            invoke("native_grid_set_selection", { id: ptyId, sel }).catch(
              () => {}
            );
          };
          const selSub = term!.onSelectionChange(syncSelection);
          nativeSelectionSync = syncSelection;
          // Appearance edits (font/theme/scrollback) land here: re-attach
          // with the new style — the model is rebuilt and the glyph cache
          // retired — WITHOUT re-running the one-time wiring around this
          // block. Then restore what the rebuild dropped: the authoritative
          // buffer dump, the mirrored selection (dedup cache busted — the
          // fresh model has no selection) and the scroll offset.
          nativeGridReattach = () => {
            invoke("native_grid_attach", attachPayload())
              .then(() => {
                gridUpdate();
                lastSelKey = " ";
                syncSelectionNow();
                syncOffset();
                // The fresh Rust model defaults to visible — re-mirror the
                // DOM-derived state (hidden tabs must stay hidden).
                lastVisible = null;
                updateVisibility();
              })
              .catch(() => {});
          };
          addCleanup(() => {
            nativeSelectionSync = null;
            nativeGridReattach = null;
            if (selRaf) cancelAnimationFrame(selRaf);
          });

          // Drag-selection autoscroll: dragging past the pane's top/bottom
          // edge scrolls the hidden text into view while selecting. xterm has
          // this built in, but it never engages under the native grid — so
          // drive it here through the PROVEN mirrors: term.scrollLines() is
          // the wheel path (offset mirrored via onScroll→syncOffset), and the
          // selection is extended to the freshly revealed edge row exactly
          // like xterm's own _dragScroll, then mirrored via the patched
          // refresh(). Speed scales with overshoot distance, like xterm's.
          let dragY = 0;
          let dragScrollTimer: ReturnType<typeof setInterval> | undefined;
          const dragMove = (e: MouseEvent) => {
            dragY = e.clientY;
          };
          const dragStop = () => {
            document.removeEventListener("mousemove", dragMove, true);
            document.removeEventListener("mouseup", dragStop, true);
            if (dragScrollTimer) {
              clearInterval(dragScrollTimer);
              dragScrollTimer = undefined;
            }
          };
          const dragStart = (e: MouseEvent) => {
            if (e.button !== 0 || dragScrollTimer) return;
            dragY = e.clientY;
            // Capture phase: xterm's own document-level mousemove handler
            // stopImmediatePropagation()s every move during a drag, which
            // starves any bubble-phase listener registered after it.
            document.addEventListener("mousemove", dragMove, true);
            document.addEventListener("mouseup", dragStop, true);
            dragScrollTimer = setInterval(() => {
              if (!term || !containerRef) return;
              const svc = (
                term as unknown as {
                  _core?: {
                    _selectionService?: {
                      _model?: {
                        selectionStart?: unknown;
                        selectionEnd?: [number, number] | null;
                      };
                      refresh?: () => void;
                    };
                  };
                }
              )._core?._selectionService;
              // Only while xterm is actually tracking a selection drag (not
              // plain clicks, scrollbar grabs…).
              if (!svc?._model?.selectionStart) return;
              const r = containerRef.getBoundingClientRect();
              let amount = 0;
              if (dragY < r.top) {
                amount = -(1 + Math.min(14, Math.floor((r.top - dragY) / 25)));
              } else if (dragY > r.bottom) {
                amount = 1 + Math.min(14, Math.floor((dragY - r.bottom) / 25));
              }
              if (!amount) return;
              term.scrollLines(amount);
              const buf = term.buffer.active;
              svc._model.selectionEnd =
                amount < 0
                  ? [0, buf.viewportY]
                  : [
                      term.cols,
                      Math.min(buf.viewportY + term.rows, buf.length - 1),
                    ];
              svc.refresh?.();
            }, 50);
          };
          containerRef!.addEventListener("mousedown", dragStart);
          addCleanup(() => {
            containerRef?.removeEventListener("mousedown", dragStart);
            dragStop();
          });
          // Scrolls move the viewport: mirror the offset and re-express the
          // selection in the new viewport-relative coordinates.
          const scrollSub = term!.onScroll(() => {
            syncOffset();
            syncSelection();
          });
          // Mid-drag resizes are frequent: cheap in-place update only, the
          // authoritative full-buffer dump happens at the layout settle.
          const resizeSub = term!.onResize(() =>
            invoke("native_grid_update", gridRect()).catch(() => {})
          );
          addCleanup(() => {
            selSub.dispose();
            scrollSub.dispose();
            resizeSub.dispose();
          });
          if (owner) {
            runWithOwner(owner, () => {
              createEffect(() => {
                // Popup opened/moved/closed: resync the overlay rects NOW
                // (the mousemove-driven reporter is too slow for typing).
                acOpen();
                acPos();
                acItems();
                window.dispatchEvent(new Event("lume-overlay-sync"));
              });
              createEffect(() => {
                const focused = props.active();
                if (ptyId !== undefined)
                  invoke("native_grid_set_focused", {
                    id: ptyId,
                    focused,
                  }).catch(() => {});
              });
            });
          }
          const onOverlayChange = () => updateVisibility();
          window.addEventListener("lume-overlay-change", onOverlayChange);
          addCleanup(() =>
            window.removeEventListener("lume-overlay-change", onOverlayChange)
          );
          // NOTE: no "holes" anymore — block rows are ordinary terminal text
          // (the shell's own prompt), painted natively like everything else.
          // The only DOM affordances over a pane (copy button, flash,
          // popups) go through the overlay-rects mechanism.

          let settleTimer: ReturnType<typeof setTimeout> | undefined;
          let lastRect = "";
          const onLayoutChange = () => {
            // The grid never hides during churn anymore: glue it to the
            // pane's rect on every observed change (cheap, in-place) so it
            // follows divider drags live, then send the authoritative
            // full-buffer dump once the layout has settled.
            invoke("native_grid_update", gridRect()).catch(() => {});
            updateVisibility();
            if (settleTimer) clearTimeout(settleTimer);
            settleTimer = setTimeout(() => {
              const g = gridRect();
              lastRect = `${g.x},${g.y},${g.width},${g.height}`;
              const resync = () => {
                gridUpdate();
                // Selection coords and the scroll offset may have shifted
                // with the reflow: resync them against the fresh model. The
                // rebuild cleared the model's selection — bust the dedup
                // cache so the mirror is re-sent even if unchanged.
                lastSelKey = "\0";
                syncSelectionNow();
                syncOffset();
              };
              // Did the terminal dims change since the last full dump?
              const dimsChanged = () =>
                term?.cols !== dumpCols || term?.rows !== dumpRows;
              const needHeal = dimsChanged();
              resync();
              updateVisibility();
              // Second pass once the stream is quiet: the debounced
              // pty_resize fires around the same time as this settle, and
              // the shell's SIGWINCH prompt redraw can land right across
              // the first dump. A heal dump after the round trip closes
              // that race for good. The race only exists when the dims changed
              // (no SIGWINCH otherwise): skip the second full-scrollback dump
              // for pure moves / unchanged dims.
              settleTimer = setTimeout(() => {
                if (needHeal || dimsChanged()) resync();
              }, 600);
            }, 250);
          };
          const ro = new ResizeObserver(() => onLayoutChange());
          ro.observe(containerRef!);
          addCleanup(() => {
            ro.disconnect();
            if (settleTimer) clearTimeout(settleTimer);
          });
          // Safety net for position-only moves (rect size unchanged): the
          // observer can't see them. Shared tick, hidden panes skipped (their
          // reappearance is a size change the observer does report).
          nativeGridUnwatch = watchLayout(() => {
            if (!containerRef) return;
            if (containerRef.offsetWidth === 0 || containerRef.offsetHeight === 0)
              return;
            const g = gridRect();
            const key = `${g.x},${g.y},${g.width},${g.height}`;
            if (key !== lastRect) {
              lastRect = key;
              onLayoutChange();
            }
          });
        })
        .catch((e) => {
          console.warn("[lume] native grid attach failed", e);
          // xterm is the painter again: give it its fast renderers back.
          if (!nativeGridAttached) installXtermPainter();
        });
      // Hidden panes (other tabs) have a 0-sized rect at mount: wait for the
      // first real layout before attaching.
      const bigEnough = () => {
        const r = containerRef!.getBoundingClientRect();
        return r.width > 40 && r.height > 20;
      };
      if (bigEnough()) {
        doAttach();
      } else {
        const waitAttach = setInterval(() => {
          if (!containerRef) return clearInterval(waitAttach);
          if (bigEnough()) {
            clearInterval(waitAttach);
            doAttach();
          }
        }, 400);
        addCleanup(() => clearInterval(waitAttach));
      }
    }

    // Flush any events that arrived between listener registration and PTY id
    // being assigned.
    for (const p of pendingBlocks) {
      if (p.id === ptyId) props.onBlock?.(p);
    }
    pendingBlocks.length = 0;
    for (const p of pendingCwd) {
      if (p.id === ptyId) {
        currentCwd = p.cwd;
        props.onCwd?.(p.cwd);
      }
    }
    pendingCwd.length = 0;
    props.onScrollReady?.((
      startMarkerId: number,
      endMarkerIdHint: number | null
    ) => {
      if (!term || !containerRef) return;

      const startMarker = markers.get(startMarkerId);
      if (!startMarker || startMarker.isDisposed) {
        console.warn(
          "[lume] scrollToBlock: start marker missing or disposed",
          startMarkerId
        );
        return;
      }
      const startLine = startMarker.line;

      // Resolve endLine from the next block's marker if we have one, else use
      // the current cursor position. Note: cursor's absolute buffer row is
      // `baseY + cursorY` (here baseY = ybase = where the cursor area starts).
      let endLine: number;
      if (endMarkerIdHint !== null) {
        const endMarker = markers.get(endMarkerIdHint);
        if (endMarker && !endMarker.isDisposed) {
          endLine = endMarker.line - 1;
        } else {
          const buf = term.buffer.active;
          endLine = buf.baseY + buf.cursorY - 1;
        }
      } else {
        const buf = term.buffer.active;
        endLine = buf.baseY + buf.cursorY - 1;
      }
      if (endLine < startLine) endLine = startLine;

      // Always scroll so the prompt lands a few rows below the top of the
      // viewport. scrollToLine updates `viewportY` (= ydisp), NOT `baseY`
      // (= ybase, which only moves when new content is written).
      const margin = 3;
      term.scrollToLine(Math.max(0, startLine - margin));

      const cell = (term as unknown as {
        _core?: {
          _renderService?: {
            dimensions?: { css?: { cell?: { height?: number } } };
          };
        };
      })._core?._renderService?.dimensions?.css?.cell;
      const fallback = containerRef.clientHeight / term.rows;
      const cellH = cell?.height ?? fallback;
      if (!cellH || cellH <= 0) return;

      // For positioning the overlay, the "top of what's visible" is
      // `viewportY`, NOT `baseY`. Using baseY here was the bug that produced
      // negative startVY values when the user wasn't sitting at the cursor.
      const viewTop = term.buffer.active.viewportY;
      const startVY = startLine - viewTop;
      const endVY = endLine - viewTop;
      const clampedStart = Math.max(0, startVY);
      const clampedEnd = Math.min(term.rows - 1, endVY);
      if (clampedEnd < 0 || clampedStart >= term.rows) return;

      const yPx = clampedStart * cellH;
      const heightPx = (clampedEnd - clampedStart + 1) * cellH;

      const overlay = document.createElement("div");
      overlay.className = "lume-block-flash";
      overlay.style.top = `${yPx}px`;
      overlay.style.height = `${heightPx}px`;
      containerRef.appendChild(overlay);
      setTimeout(() => overlay.remove(), 1500);
    });

    // Reclaim the host PTY size after a remote client resized the shared PTY.
    let lastSizeAssert = 0;
    const reassertHostSize = () => {
      if (ptyId === undefined || !term) return;
      const now = performance.now();
      if (now - lastSizeAssert < 250) return;
      lastSizeAssert = now;
      invoke("pty_resize", {
        id: ptyId,
        rows: term.rows,
        cols: term.cols,
      }).catch(() => {});
    };
    // Also when the user clicks back into this terminal.
    term.textarea?.addEventListener("focus", () => reassertHostSize());

    term.onData((data) => {
      // A remote-control client may have shrunk the shared PTY to its own
      // size. As soon as the host types again, reclaim the host's dimensions
      // so this terminal renders at full width (throttled).
      reassertHostSize();
      // First keystroke after a prompt: the cursor still sits at the start of
      // the command line (the keystroke hasn't echoed back yet), so this is the
      // anchor. Prompt-agnostic — the only fallback when OSC 133;B is absent.
      if (awaitingFirstInput && term) {
        const buf = term.buffer.active;
        anchorRow = buf.baseY + buf.cursorY;
        anchorCol = buf.cursorX;
        awaitingFirstInput = false;
        dismissedInput = null;
        acLog("anchor set on first input", { anchorRow, anchorCol });
      }
      // Distinguish real typing from control/navigation sequences so only a
      // keystroke can open the completion popup. Enter submits → reset for the
      // next prompt; printable insert → mark as typed.
      const code0 = data.charCodeAt(0);
      if (data === "\r" || data === "\n") {
        typedSincePrompt = false;
      } else if (!data.startsWith("\x1b") && code0 >= 0x20 && code0 !== 0x7f) {
        typedSincePrompt = true;
      }
      if (ptyId === undefined) return;
      const bytes = encoder.encode(data);
      invoke("pty_write", { id: ptyId, dataB64: bytesToB64(bytes) }).catch(
        console.error
      );
    });

    // Debounced: divider drags refit xterm at every mousemove step, and each
    // pty_resize raises a SIGWINCH the shell answers with a full prompt
    // redraw — a drag used to shower the pty with ~15 SIGWINCHs, stacking
    // one redrawn prompt (and one block) per step. One trailing resize per
    // settle is what the shell actually needs.
    let ptyResizeTimer: ReturnType<typeof setTimeout> | undefined;
    term.onResize(({ cols, rows }) => {
      if (ptyId === undefined) return;
      if (ptyResizeTimer) clearTimeout(ptyResizeTimer);
      ptyResizeTimer = setTimeout(() => {
        invoke("pty_resize", { id: ptyId, rows, cols }).catch(console.error);
      }, 150);
    });
    addCleanup(() => {
      if (ptyResizeTimer) clearTimeout(ptyResizeTimer);
    });

    // Recompute autocomplete after the buffer changes (shell echo, output) or
    // the cursor moves (arrow-key editing). A cheap no-op when not at a prompt.
    const acWriteSub: IDisposable = term.onWriteParsed(() => scheduleRecompute());
    const acCursorSub: IDisposable = term.onCursorMove(() => scheduleRecompute());
    addCleanup(() => {
      acWriteSub.dispose();
      acCursorSub.dispose();
      if (acRaf) cancelAnimationFrame(acRaf);
    });

    // Intercept navigation/accept keys only while the suggestion popup is open.
    // Otherwise every key flows through untouched — including a bare Tab, so the
    // shell's own completion still works when Lume has nothing to offer.
    term.attachCustomKeyEventHandler((e) => {
      // Already consumed by the app (Tabs.tsx shortcuts call preventDefault):
      // xterm must not forward it to the shell.
      if (e.defaultPrevented) return false;
      if (e.type !== "keydown") return true;
      // Ghost text is accepted with → / End (fish, zsh-autosuggestions) and
      // works whether or not the popup is open — the two surfaces never
      // compete for a key. At end-of-line both are no-ops in the shell, so
      // swallowing them costs nothing when a ghost is showing.
      if (ghostSuffix && (e.key === "ArrowRight" || e.key === "End")) {
        const r = readInput();
        if (r && r.atEnd) {
          e.preventDefault();
          acceptGhost();
          return false;
        }
      }
      if (!acOpen()) return true;
      const len = acItems().length;
      switch (e.key) {
        case "ArrowDown":
          e.preventDefault();
          acUserPicked = true;
          setAcIndex((i) => (i + 1) % len);
          return false;
        case "ArrowUp":
          e.preventDefault();
          acUserPicked = true;
          setAcIndex((i) => (i - 1 + len) % len);
          return false;
        case "Tab":
          e.preventDefault();
          acceptCurrent();
          return false;
        case "ArrowRight": {
          // No ghost to take (handled above): → still accepts the popup's
          // selection at end-of-line, where the key would do nothing anyway.
          const r = readInput();
          if (r && r.atEnd) {
            e.preventDefault();
            acceptCurrent();
            return false;
          }
          return true;
        }
        case "Escape":
          e.preventDefault();
          dismissAutocomplete();
          return false;
        case "Enter":
          // Let the command run; just drop the overlay and stale anchor.
          anchorRow = null;
          hideGhost();
          closeAutocomplete();
          return true;
        default:
          return true;
      }
    });

    // --- Dead keys (^ ¨ ` ~ on fr/de/es layouts) ---
    // Broken in xterm 6 under WebKit2GTK. When the platform input method
    // handles a key, WebKit reports the keydown as keyCode 229 ("the IM is
    // processing this") and fires NO keypress; the composed character arrives
    // later as an `input` event. All three of xterm's text consumers miss it:
    //   - _keyPress never runs, so its String.fromCharCode path is dead;
    //   - _inputEvent requires `!e.composed || !_keyDownSeen`, but `input` is
    //     always composed:true and _keyDownSeen only clears on keyup — so the
    //     character is dropped and left sitting in the hidden textarea;
    //   - CompositionHelper.keydown() sees 229 and falls back to
    //     _handleAnyTextareaChanges(), which diffs that textarea against a
    //     snapshot inside a setTimeout(0) using `next.replace(prev, "")` —
    //     a racy first-occurrence removal over a value nothing ever clears.
    // Net effect: "^e" comes out duplicated, reordered or swallowed.
    // So take the sequence over: hide the dead-key keydown and the key that
    // completes it from xterm, then write exactly what the IM committed.
    // A real preedit-based IME (CJK) still goes through CompositionHelper —
    // we stand down as soon as a compositionstart proves one is involved.
    if (term.textarea) {
      const ta = term.textarea;
      // containerRef is the capture root: xterm binds its own key and
      // composition listeners on the textarea itself, and a capture listener
      // on an ancestor always runs first — the only place from which an event
      // can be stopped before xterm sees it.
      let deadPending = false; // dead key seen, waiting for the next key
      let commitPending = false; // that key hidden too, waiting for the commit
      let imeComposing = false; // a real preedit is up: xterm owns the keys
      const forget = () => {
        deadPending = false;
        commitPending = false;
      };
      const onKeyDown = (e: KeyboardEvent) => {
        if (e.target !== ta || imeComposing) return;
        if (deadPending) {
          deadPending = false;
          // A printable key completes the sequence (^+e → ê, ^+space → ^).
          // Anything else aborts it (Escape, Enter, arrows): hand the key back
          // to xterm so it keeps its normal meaning.
          if (e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey) {
            commitPending = true;
            e.stopPropagation();
            imeLog("hold completion", e.key);
          }
          return;
        }
        if (e.key === "Dead" || e.keyCode === 229) {
          deadPending = true;
          e.stopPropagation();
          imeLog("dead", { key: e.key, keyCode: e.keyCode });
        }
      };
      // Only reached if WebKit does emit a keypress for the composed char, in
      // which case xterm's _keyPress would send it a second time.
      const onKeyPress = (e: KeyboardEvent) => {
        if (commitPending) e.stopPropagation();
      };
      const onInput = (e: Event) => {
        if (!deadPending && !commitPending) return;
        const data = (e as InputEvent).data;
        imeLog("commit", data);
        e.stopPropagation();
        forget();
        // The IM inserted the text into the hidden textarea, which xterm only
        // clears on Enter / Ctrl-C / blur. Leaving it there is what its
        // composition diffing chokes on, so drop it now.
        ta.value = "";
        if (data) term?.input(data, true);
      };
      // A preedit means a full IME, not a bare dead key: give the whole
      // sequence back to CompositionHelper rather than double-sending it.
      const onCompositionStart = () => {
        imeComposing = true;
        forget();
        imeLog("compositionstart → standing down");
      };
      const onCompositionEnd = () => {
        imeComposing = false;
      };
      containerRef.addEventListener("keydown", onKeyDown, true);
      containerRef.addEventListener("keypress", onKeyPress, true);
      containerRef.addEventListener("input", onInput, true);
      containerRef.addEventListener(
        "compositionstart",
        onCompositionStart,
        true
      );
      containerRef.addEventListener("compositionend", onCompositionEnd, true);
      addCleanup(() => {
        containerRef?.removeEventListener("keydown", onKeyDown, true);
        containerRef?.removeEventListener("keypress", onKeyPress, true);
        containerRef?.removeEventListener("input", onInput, true);
        containerRef?.removeEventListener(
          "compositionstart",
          onCompositionStart,
          true
        );
        containerRef?.removeEventListener(
          "compositionend",
          onCompositionEnd,
          true
        );
      });
    }

    // Expose the close fn so the top-level active() effect can drop the popup
    // when this pane is deactivated (createEffect can't be created here — we're
    // past `await`, so there's no reactive owner anymore).
    closeAcRef = closeAutocomplete;
    acceptAcRef = acceptCurrent;

    // --- Per-block copy button (hover affordance over the terminal) ---
    // Rendered as a raw DOM child of the host (like the flash overlay) so it
    // doesn't disturb the WebGL canvas; repositioned imperatively on hover.
    let copyBtnEl: HTMLButtonElement | undefined;
    let copyBtnMarkerId: number | null = null;
    let copyHideTimer: ReturnType<typeof setTimeout> | undefined;

    const clearCopyHide = () => {
      if (copyHideTimer) {
        clearTimeout(copyHideTimer);
        copyHideTimer = undefined;
      }
    };
    const hideCopyBtn = () => {
      clearCopyHide();
      if (copyBtnEl) copyBtnEl.style.display = "none";
      copyBtnMarkerId = null;
    };
    const scheduleHideCopyBtn = () => {
      clearCopyHide();
      copyHideTimer = setTimeout(hideCopyBtn, 160);
    };
    const ensureCopyBtn = () => {
      if (copyBtnEl || !containerRef) return;
      const btn = document.createElement("button");
      btn.className = "lume-block-copy";
      btn.title = t("term.copyBlock");
      // Built by hand (this button lives outside the Solid tree, hovering the
      // xterm viewport): both icons ship in the markup and .copied swaps which
      // one is displayed — same shapes as the ones in icons.tsx.
      btn.innerHTML =
        '<svg class="i-copy" width="13" height="13" viewBox="0 0 24 24" fill="none" ' +
        'stroke="currentColor" stroke-width="2" stroke-linecap="round" ' +
        'stroke-linejoin="round" aria-hidden="true">' +
        '<rect x="9" y="9" width="12" height="12" rx="2" ry="2"/>' +
        '<path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>' +
        '<svg class="i-check" width="13" height="13" viewBox="0 0 24 24" fill="none" ' +
        'stroke="currentColor" stroke-width="2" stroke-linecap="round" ' +
        'stroke-linejoin="round" aria-hidden="true">' +
        '<polyline points="20 6 9 17 4 12"/></svg>';
      btn.style.display = "none";
      btn.addEventListener("mouseenter", clearCopyHide);
      btn.addEventListener("mouseleave", scheduleHideCopyBtn);
      btn.addEventListener("mousedown", (e) => e.stopPropagation());
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (copyBtnMarkerId !== null) props.onCopyBlock?.(copyBtnMarkerId);
        btn.classList.add("copied");
        setTimeout(() => btn.classList.remove("copied"), 1000);
      });
      containerRef.appendChild(btn);
      copyBtnEl = btn;
    };

    // The block containing an absolute buffer row = the prompt marker with the
    // greatest line still at or above that row.
    const blockMarkerAtRow = (
      absRow: number
    ): { id: number; line: number } | null => {
      let best: { id: number; line: number } | null = null;
      for (const [id, marker] of markers) {
        if (marker.isDisposed) continue;
        const line = marker.line;
        if (line <= absRow && (!best || line > best.line)) {
          best = { id, line };
        }
      }
      return best;
    };

    const hostMoveNow = (buttons: number, clientY: number) => {
      // Button held = selection drag in progress: a hover affordance is
      // pointless and this handler's layout reads would interleave with
      // xterm's per-frame selection redraws.
      if (buttons & 1) {
        hideCopyBtn();
        return;
      }
      if (!term || !containerRef || markers.size === 0) {
        hideCopyBtn();
        return;
      }
      const rect = containerRef.getBoundingClientRect();
      const { h: cellH } = cellSize();
      if (cellH <= 0) return;
      const viewTop = term.buffer.active.viewportY;
      const absRow = viewTop + Math.floor((clientY - rect.top) / cellH);
      const block = blockMarkerAtRow(absRow);
      // No block under the cursor, or the block has no command yet (bare prompt)
      // → no copy affordance.
      if (!block || !(props.canCopyMarker?.(block.id) ?? true)) {
        scheduleHideCopyBtn();
        return;
      }
      clearCopyHide();
      ensureCopyBtn();
      if (!copyBtnEl) return;
      copyBtnMarkerId = block.id;
      const top = (block.line - viewTop) * cellH + 2;
      copyBtnEl.style.top = `${Math.max(2, top)}px`;
      copyBtnEl.style.display = "";
    };

    // Coalesce to one pass per frame: each pass does a layout read plus a
    // full scan of `markers` (one per prompt in scrollback), and mousemove
    // fires well above frame rate.
    let hostMoveRaf = 0;
    const onHostMove = (e: MouseEvent) => {
      if (hostMoveRaf) return;
      const { buttons, clientY } = e;
      hostMoveRaf = requestAnimationFrame(() => {
        hostMoveRaf = 0;
        hostMoveNow(buttons, clientY);
      });
    };

    containerRef.addEventListener("mousemove", onHostMove);
    containerRef.addEventListener("mouseleave", scheduleHideCopyBtn);
    const copyScrollSub = term.onScroll(() => hideCopyBtn());
    addCleanup(() => {
      containerRef?.removeEventListener("mousemove", onHostMove);
      containerRef?.removeEventListener("mouseleave", scheduleHideCopyBtn);
      if (hostMoveRaf) cancelAnimationFrame(hostMoveRaf);
      copyScrollSub.dispose();
      clearCopyHide();
    });

    const refit = () => {
      if (!fit || !term || !containerRef) return;
      const rect = containerRef.getBoundingClientRect();
      // Skip when the container is hidden (display:none parent) — fit would
      // either error or shrink the terminal to 0x0 and break the renderer.
      if (rect.width <= 0 || rect.height <= 0) return;
      try {
        fit.fit();
      } catch {
        // ignore
      }
    };

    const refitAndRefresh = () => {
      refit();
      // Force xterm to re-render its viewport. Without this, the WebGL canvas
      // can stay blank after the container becomes visible again — the GPU
      // never received a draw call while we were display:none.
      try {
        if (term) term.refresh(0, term.rows - 1);
      } catch {}
    };

    props.onRefreshReady?.(refitAndRefresh);

    // rAF-throttle: drag-resizing the sidebar fires container resizes at
    // ~60 Hz. Coalesce to one fit per frame. We DO refit even when the pane
    // isn't the active one — because in a split layout, all panes within the
    // active tab are visible simultaneously and each needs its own fit when
    // its container shrinks/grows after a split.
    let rafPending = 0;
    const scheduleRefit = () => {
      if (rafPending) return;
      rafPending = requestAnimationFrame(() => {
        rafPending = 0;
        refit();
      });
    };
    const ro = new ResizeObserver(scheduleRefit);
    ro.observe(containerRef);
    addCleanup(() => {
      ro.disconnect();
      if (rafPending) cancelAnimationFrame(rafPending);
    });

    // A brand-new tab (opened from a menu, the palette, a workspace…) is
    // mounted while its portal wrapper is still display:none, and focusing a
    // hidden textarea is a silent no-op — the pane would show no cursor and
    // swallow no keys. The focus effect below can't help: it ran before
    // `term` existed. Retry across frames until the pane is laid out.
    if (props.active()) {
      let attempts = 30;
      const kick = () =>
        requestAnimationFrame(() => {
          if (!term || !containerRef || !props.active()) return;
          const r = containerRef.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) {
            if (attempts-- > 0) kick();
            return;
          }
          term.focus();
        });
      kick();
    }
  });

  // Live-apply appearance changes from Settings. Reading every field (incl. all
  // theme colors via toXtermTheme) up front registers the reactive deps even on
  // the first run before `term` exists, so later changes always re-run this.
  createEffect(() => {
    const a = props.appearance;
    const next = {
      fontFamily: withFallbacks(a.fontFamily),
      fontSize: a.fontSize,
      cursorBlink: a.cursorBlink,
      cursorStyle: a.cursorStyle,
      scrollback: a.scrollback,
      lineHeight: a.lineHeight,
      letterSpacing: a.letterSpacing,
      fontWeight: a.fontWeight,
      fontWeightBold: a.fontWeightBold,
      boldIsBright: a.boldIsBright,
      // Read so the native grid re-attaches when it changes.
      ligatures: a.ligatures,
      theme: toXtermTheme(a.theme),
    };
    if (!term) return;
    term.options.fontFamily = next.fontFamily;
    term.options.fontSize = next.fontSize;
    term.options.cursorBlink = next.cursorBlink;
    term.options.cursorStyle = next.cursorStyle;
    term.options.scrollback = next.scrollback;
    term.options.lineHeight = next.lineHeight;
    term.options.letterSpacing = next.letterSpacing;
    term.options.fontWeight = next.fontWeight;
    term.options.fontWeightBold = next.fontWeightBold;
    term.options.drawBoldTextInBrightColors = next.boldIsBright;
    term.options.theme = next.theme;
    // Font metrics changed → refit + repaint.
    requestAnimationFrame(() => {
      if (!term || !fit || !containerRef) return;
      const rect = containerRef.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      try {
        fit.fit();
        term.refresh(0, term.rows - 1);
      } catch {}
    });
    // The native grid is the ONLY painter: push the new style there too, by
    // re-attaching. Trailing debounce — Ctrl+scroll zoom fires in bursts and
    // every re-attach rebuilds the pane's model; only the settled style
    // matters. 150 ms also lands after the rAF refit above, so the payload
    // carries the new cell metrics.
    if (nativeGridReattachTimer) clearTimeout(nativeGridReattachTimer);
    nativeGridReattachTimer = setTimeout(() => nativeGridReattach?.(), 150);
  });

  // Guards the focus retry chain below: a re-run of the effect (or another
  // pane taking over) obsoletes any in-flight chain.
  let focusEpoch = 0;
  createEffect(() => {
    if (!props.active()) {
      focusEpoch++;
      closeAcRef?.();
      if (searchOpen()) closeSearchBar();
      return;
    }
    if (!term || !fit) return;
    // On a tab switch this pane's portal wrapper is still display:none at
    // effect time — PortableTerminal repositions it on its OWN rAF — and
    // focusing a hidden textarea is a silent no-op: the focus then falls to
    // <body> when the previous tab hides. Retry across frames until the
    // pane is actually laid out, THEN fit + focus.
    const epoch = ++focusEpoch;
    const tryFocus = (attempts: number) => {
      requestAnimationFrame(() => {
        if (epoch !== focusEpoch) return;
        if (!term || !fit || !containerRef) return;
        try {
          const rect = containerRef.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) {
            if (attempts > 0) tryFocus(attempts - 1);
            return;
          }
          fit.fit();
          term.refresh(0, term.rows - 1);
          term.focus();
        } catch {}
      });
    };
    tryFocus(30);
  });

  onCleanup(() => {
    disposed = true;
    nativeGridUnwatch?.();
    if (nativeGridReattachTimer) clearTimeout(nativeGridReattachTimer);
    if (nativeGridAttached && ptyId !== undefined) {
      invoke("native_grid_detach", { id: ptyId }).catch(() => {});
    }
    unlistenExit?.dispose();
    unlistenBlock?.dispose();
    unlistenCwd?.dispose();
    unlistenAliases?.();
    markers.clear();
    // The ghost is a raw DOM child: term.dispose() doesn't own it, and the
    // native grid must stop reserving its rect.
    ghostEl?.remove();
    ghostEl = undefined;
    ghostSuffix = "";
    window.dispatchEvent(new Event("lume-overlay-sync"));
    if (ptyId !== undefined) {
      invoke("pty_kill", { id: ptyId }).catch(() => {});
    }
    term?.dispose();
  });

  return (
    <>
      {/* terminal-host stays pristine — xterm owns it exclusively, no Solid
          children, so the WebGL canvas is never disturbed. The popup floats in
          a Portal (document.body) and is positioned `fixed` at screen coords. */}
      <div ref={containerRef} class="terminal-host" />
      <Show when={acOpen()}>
        <Portal>
          <Autocomplete
            items={acItems}
            index={acIndex}
            pos={acPos}
            ghost={acGhost}
            onHover={(i) => {
              acUserPicked = true;
              setAcIndex(i);
            }}
            onPick={(i) => {
              setAcIndex(i);
              acceptAcRef?.();
            }}
          />
        </Portal>
      </Show>
      <Show when={searchOpen()}>
        <Portal>
          <div
            class="term-search"
            style={{
              top: `${searchPos().top}px`,
              right: `${searchPos().right}px`,
            }}
            onMouseDown={(e) => e.stopPropagation()}
          >
            <input
              ref={searchInputRef}
              class="term-search-input"
              type="text"
              placeholder={t("search.placeholder")}
              value={searchQuery()}
              onInput={(e) => {
                setSearchQuery(e.currentTarget.value);
                runSearch(true);
              }}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key === "Enter") {
                  e.preventDefault();
                  runSearch(!e.shiftKey);
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  closeSearchBar();
                }
              }}
            />
            <span class="term-search-count">
              {searchResults().count
                ? `${searchResults().index}/${searchResults().count}`
                : searchQuery()
                ? "0/0"
                : ""}
            </span>
            <button
              class="term-search-btn"
              title={t("search.prevTitle")}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => runSearch(false)}
            >
              <IconChevronUp size={13} />
            </button>
            <button
              class="term-search-btn"
              title={t("search.nextTitle")}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => runSearch(true)}
            >
              <IconChevronDown size={13} />
            </button>
            <button
              class="term-search-btn"
              title={t("search.closeTitle")}
              onMouseDown={(e) => e.preventDefault()}
              onClick={closeSearchBar}
            >
              <IconX size={13} />
            </button>
          </div>
        </Portal>
      </Show>
    </>
  );
}
