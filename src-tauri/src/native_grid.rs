//! Native terminal grid renderer (Linux) — docs/native-renderer-plan.md.
//!
//! Each visible pane gets a GtkDrawingArea painted with pango/cairo from a
//! Rust-side `alacritty_terminal` model fed by the PTY broadcast. The stack,
//! bottom to top, inside a GtkOverlay that replaces tao's default vbox:
//!
//!   background painter → GtkFixed(grid areas) → WebView (transparent)
//!
//! The web layer keeps input, layout and all chrome; DOM overlays (popups,
//! panels, modals) naturally draw above the grid. xterm.js still runs as the
//! interaction model but its canvases are hidden while the native grid is
//! active; the frontend reveals them again for the cases the grid doesn't
//! cover (active selection, scrolled-back viewport, search) — see
//! Terminal.tsx.
//!
//! Measured pty→pixel: ~1-4 ms (vs ~14 ms through WebKit's compositor).
//!
//! IMPORTANT (wry): the undecorated-resize handler resolves the toplevel as
//! `webview.parent().parent()` and unwrap-downcasts it to GtkWindow on every
//! left click, so the overlay must sit DIRECTLY under the GtkWindow with the
//! webview as its direct child — never nest the webview one level deeper.

#![cfg(target_os = "linux")]

use std::cell::RefCell;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};

use alacritty_terminal::event::{Event, EventListener};
use alacritty_terminal::grid::{Dimensions, Scroll};
use alacritty_terminal::term::cell::Flags;
use alacritty_terminal::term::{Config as TermConfig, Term};
use alacritty_terminal::vte::ansi::{Color, CursorShape, CursorStyle, NamedColor, Processor};
use gtk::prelude::*;
use parking_lot::Mutex;
use serde::Deserialize;
use tauri::{Emitter, Manager, State};

use crate::pty::PtyManager;

// ---------------------------------------------------------------------------
// Model side (any thread)
// ---------------------------------------------------------------------------

struct GridSize {
    columns: usize,
    screen_lines: usize,
}

impl Dimensions for GridSize {
    fn total_lines(&self) -> usize {
        self.screen_lines
    }
    fn screen_lines(&self) -> usize {
        self.screen_lines
    }
    fn columns(&self) -> usize {
        self.columns
    }
}

#[derive(Clone, Copy)]
struct NoopListener;

impl EventListener for NoopListener {
    fn send_event(&self, _event: Event) {}
}

type Rgb = (f64, f64, f64);

fn parse_hex(s: &str, fallback: Rgb) -> Rgb {
    let h = s.trim_start_matches('#');
    // Byte-check the ASCII prefix before slicing: a multi-byte char in a
    // user-typed theme color would make `&h[i..i+2]` panic on a char boundary.
    if h.len() < 6 || !h.as_bytes()[..6].is_ascii() {
        return fallback;
    }
    let p = |i: usize| u8::from_str_radix(&h[i..i + 2], 16).unwrap_or(0) as f64 / 255.0;
    (p(0), p(2), p(4))
}

/// Palette + metrics shared between the feed task and the draw handler.
struct GridStyle {
    cell_w: f64,
    cell_h: f64,
    /// Full pango family list (user's font + fallbacks), computed at attach.
    font_family: String,
    font_px: f64,
    fg: Rgb,
    bg: Rgb,
    cursor: Rgb,
    selection: Rgb,
    ansi: [Rgb; 16],
    /// User's cursor (shape + blink), reapplied when the model is rebuilt.
    cursor_style: CursorStyle,
    /// Appearance > font: row height multiple, extra px per cell, weights,
    /// bold-as-bright, ligatures. cell_w/cell_h already include the spacing.
    line_height: f64,
    letter_spacing: f64,
    weight: gtk::pango::Weight,
    weight_bold: gtk::pango::Weight,
    bold_is_bright: bool,
    ligatures: bool,
}

fn parse_weight(s: Option<&str>, default: gtk::pango::Weight) -> gtk::pango::Weight {
    use gtk::pango::Weight;
    match s {
        Some("normal") => Weight::Normal,
        Some("500") => Weight::Medium,
        Some("600") => Weight::Semibold,
        Some("bold") => Weight::Bold,
        _ => default,
    }
}

impl GridStyle {
    /// Where a glyph sits inside its cell, mirroring xterm's WebGL renderer:
    /// horizontally floor(letterSpacing / 2), vertically centred when the
    /// line height exceeds 1 (the natural height is cell_h / lineHeight).
    fn glyph_offset(&self) -> (f64, f64) {
        let x = (self.letter_spacing / 2.0).floor().max(0.0);
        let y = if self.line_height > 1.0 {
            ((self.cell_h - self.cell_h / self.line_height) / 2.0)
                .round()
                .max(0.0)
        } else {
            0.0
        };
        (x, y)
    }
}

struct GridModel {
    term: Mutex<Term<NoopListener>>,
    parser: Mutex<Processor>,
    style: Mutex<GridStyle>,
    /// Bumped on every reattach so a stale feed task for the same pty exits.
    generation: Mutex<u64>,
    /// Only the focused pane draws its cursor (mirrors the web focus).
    focused: Mutex<bool>,
    /// Pane rect in window coordinates (x, y, w, h) and its visibility.
    rect: Mutex<(i32, i32, i32, i32)>,
    visible: Mutex<bool>,
    /// Active selection in viewport coords (start_row, start_col,
    /// end_row, end_col_exclusive), linewise — mirrored from xterm, which
    /// stays the owner of the selection state (copy/PRIMARY unchanged).
    selection: Mutex<Option<(i32, i32, i32, i32)>>,
    /// Viewport rows the grid must NOT paint: the DOM block bars live there
    /// and show through the unpainted (windowless) area with full
    /// interactivity — no need to re-render them natively.
    holes: Mutex<Vec<usize>>,
    /// Byte-offset bookkeeping for dump-based resyncs (see StreamSync).
    stream: Mutex<StreamSync>,
    /// Scrollback depth, mirroring xterm's configured scrollback: the JS
    /// side mirrors xterm's viewport offset into this model, so both
    /// histories must hold the same number of lines.
    history: Mutex<usize>,
    /// A redraw is already scheduled on the main loop: feed chunks arriving
    /// before it runs coalesce into it (cleared right before queueing the draw).
    dirty: AtomicBool,
}

/// Lines the model's byte stream up with xterm's. The PTY reader feeds this
/// model directly (Rust-side, low latency) and xterm through the JS channel —
/// the model is normally AHEAD. A resync dump serialized from xterm therefore
/// misses bytes the model has already applied; blindly rebuilding from it
/// would lose them forever (stale prompts resurrected, fresh output dropped).
/// Both consumers count the same absolute passthrough-byte offset, and the
/// PTY session's capped replay buffer (the single copy of recent bytes) lets
/// a rebuild replay exactly the span the dump hasn't seen:
/// rebuild(state@J) + replay[J..rx_pos] == state@rx_pos, byte-exact.
struct StreamSync {
    /// Absolute offset of the next byte expected from the broadcast feed.
    rx_pos: u64,
    /// Everything below this absolute offset is already in the model —
    /// feed chunks under it are skipped (covered by a dump rebuild).
    applied: u64,
    /// The broadcast lagged (chunks lost, byte counts unknowable): offsets
    /// are re-anchored on the next dump rebuild.
    lagged: bool,
}

impl GridModel {
    fn color(&self, style: &GridStyle, color: Color, is_fg: bool, bright: bool) -> Rgb {
        // Bold text in ANSI 0-7 moves to 8-15 (xterm's drawBoldTextInBrightColors).
        let color = match color {
            Color::Named(named) if bright && (named as usize) < 8 => {
                return style.ansi[named as usize + 8]
            }
            Color::Indexed(i) if bright && i < 8 => return style.ansi[i as usize + 8],
            c => c,
        };
        match color {
            Color::Spec(rgb) => (
                rgb.r as f64 / 255.0,
                rgb.g as f64 / 255.0,
                rgb.b as f64 / 255.0,
            ),
            Color::Named(NamedColor::Foreground) => style.fg,
            Color::Named(NamedColor::Background) => style.bg,
            Color::Named(NamedColor::Cursor) => style.cursor,
            Color::Named(named) => {
                let idx = named as usize;
                if idx < 16 {
                    style.ansi[idx]
                } else if is_fg {
                    style.fg
                } else {
                    style.bg
                }
            }
            Color::Indexed(i) => {
                let i = i as usize;
                if i < 16 {
                    style.ansi[i]
                } else if i < 232 {
                    let i = i - 16;
                    let comp = |v: usize| {
                        if v == 0 {
                            0.0
                        } else {
                            (55 + 40 * v) as f64 / 255.0
                        }
                    };
                    (comp(i / 36), comp((i / 6) % 6), comp(i % 6))
                } else {
                    let g = (8 + 10 * (i.min(255) - 232)) as f64 / 255.0;
                    (g, g, g)
                }
            }
        }
    }
}

/// Window-coordinate rects of DOM affordances currently shown over panes
/// (drag grip, copy button, context menus…): the grid leaves them unpainted
/// so the web layer shows through, fully interactive.
static OVERLAY_RECTS: Mutex<Vec<(i32, i32, i32, i32)>> = Mutex::new(Vec::new());

/// Opacity of the modal-backdrop veil painted over every grid (0.0 = none).
/// The DOM backdrop dims the web layer but sits UNDER the native paint; the
/// grid paints the same rgba(0,0,0,α) veil over its own pixels so panes dim
/// uniformly with the rest of the window. The modal box itself is an overlay
/// rect (hole in the clip), so it stays undimmed.
static DIM_ALPHA: Mutex<f64> = Mutex::new(0.0);

/// Bumped on every attach (font/theme changes re-attach every pane): the
/// glyph cache below drops its surfaces when this moves.
static GLYPH_GEN: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// The page's window.devicePixelRatio, reported by every attach/update.
/// WebKit zooms the whole page when Xft.dpi ≠ 96 (fractional scaling —
/// common on i3): CSS px × dpr = device px. GTK's cairo target only absorbs
/// the INTEGER widget scale (GDK_SCALE), so the draw pass rescales all
/// CSS-space geometry by k = dpr / widget_scale (1.0 whenever the two
/// agree — X11 at 96 dpi, or GDK_SCALE=2 where dpr == widget_scale).
static PAGE_DPR: Mutex<f64> = Mutex::new(1.0);

type GlyphKey = (char, (u8, u8, u8), bool, bool); // (ch, fg, dim, bold)

thread_local! {
    /// Main-thread cache of pre-rendered glyph surfaces. Pango layout+shape
    /// per cell is ~2 µs; blitting a cached ARGB surface is a fraction of
    /// that — this is what keeps dense full-pane repaints (selection drags,
    /// autoscroll) cheap on slower machines. Keyed per (char, color, dim,
    /// bold); font identity is handled by GLYPH_GEN.
    static GLYPH_CACHE: std::cell::RefCell<(u64, HashMap<GlyphKey, gtk::cairo::Surface>)> =
        std::cell::RefCell::new((0, HashMap::new()));
}

thread_local! {
    /// Main-thread cache of the (normal, bold) pango descriptions, rebuilt
    /// only when the family string or pixel size change.
    static FONT_DESCS: std::cell::RefCell<Option<FontDescsEntry>> =
        const { std::cell::RefCell::new(None) };
}

/// (family, px bits, weight, bold weight, normal desc, bold desc)
type FontDescsEntry = (
    String,
    u64,
    i32,
    i32,
    gtk::pango::FontDescription,
    gtk::pango::FontDescription,
);

fn font_descs(style: &GridStyle) -> (gtk::pango::FontDescription, gtk::pango::FontDescription) {
    use gtk::glib::translate::IntoGlib;
    FONT_DESCS.with(|c| {
        let mut c = c.borrow_mut();
        let bits = style.font_px.to_bits();
        let (w, wb) = (style.weight.into_glib(), style.weight_bold.into_glib());
        if let Some((fam, px, cw, cwb, d, b)) = c.as_ref() {
            if *fam == style.font_family && *px == bits && *cw == w && *cwb == wb {
                return (d.clone(), b.clone());
            }
        }
        // set_family, NOT from_string: pango parses trailing words of the
        // string as style/size hints ("MesloLGS NF" -> family "MesloLGS" +
        // unknown "NF") and silently falls back to a font without the
        // nerd/powerline glyphs.
        let mut desc = gtk::pango::FontDescription::new();
        desc.set_family(&style.font_family);
        desc.set_absolute_size(style.font_px * gtk::pango::SCALE as f64);
        desc.set_weight(style.weight);
        let mut bold = desc.clone();
        bold.set_weight(style.weight_bold);
        *c = Some((
            style.font_family.clone(),
            bits,
            w,
            wb,
            desc.clone(),
            bold.clone(),
        ));
        (desc, bold)
    })
}

/// LUME_GRID_DEBUG, read once (it used to be re-read per chunk and per frame).
fn debug_enabled() -> bool {
    static DEBUG: OnceLock<bool> = OnceLock::new();
    *DEBUG.get_or_init(|| std::env::var_os("LUME_GRID_DEBUG").is_some())
}

fn models() -> &'static Mutex<HashMap<u64, Arc<GridModel>>> {
    static MODELS: OnceLock<Mutex<HashMap<u64, Arc<GridModel>>>> = OnceLock::new();
    MODELS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Blink phase of the focused cursor (shared by every pane, like xterm's).
static CURSOR_ON: AtomicBool = AtomicBool::new(true);
/// "Blinking cursor" setting, refreshed on every attach so toggling it in
/// Settings applies live (the blink timer itself runs for the app's lifetime).
static BLINK: AtomicBool = AtomicBool::new(true);
/// Last PTY output (ms since `clock()` origin): the cursor stays solid while
/// the user types or output scrolls, like every other terminal.
static LAST_ACTIVITY_MS: AtomicU64 = AtomicU64::new(0);
const BLINK_MS: u64 = 530;

fn clock_ms() -> u64 {
    static ORIGIN: OnceLock<std::time::Instant> = OnceLock::new();
    ORIGIN
        .get_or_init(std::time::Instant::now)
        .elapsed()
        .as_millis() as u64
}

/// Keep the cursor visible right now and restart the blink phase.
fn cursor_activity() {
    LAST_ACTIVITY_MS.store(clock_ms(), Ordering::Relaxed);
    CURSOR_ON.store(true, Ordering::Relaxed);
}

fn parse_cursor_shape(s: Option<&str>) -> CursorShape {
    match s {
        Some("bar") => CursorShape::Beam,
        Some("underline") => CursorShape::Underline,
        _ => CursorShape::Block,
    }
}

// ---------------------------------------------------------------------------
// UI side (main thread only)
// ---------------------------------------------------------------------------

thread_local! {
    /// The toplevel we hooked (main thread only).
    static HOOKED: RefCell<Option<gtk::ApplicationWindow>> = const { RefCell::new(None) };
    /// Origin of the WebKitWebView inside the toplevel, refreshed on every
    /// draw pass. (0,0) on X11 where the webview fills the window; non-zero
    /// under Wayland, where GTK's client-side decorations (header bar +
    /// shadow margins) live in the SAME surface above/around the webview.
    /// Grid rects are DOM coordinates: painting and damage must both shift
    /// by this, or the grid lands on the CSD title bar (reported on sway).
    static WEBVIEW_OFFSET: std::cell::Cell<(i32, i32)> = const { std::cell::Cell::new((0, 0)) };
    /// CSS→GTK-logical scale (see PAGE_DPR), cached per draw pass for the
    /// damage helper below.
    static CSS_SCALE: std::cell::Cell<f64> = const { std::cell::Cell::new(1.0) };
}

/// Whether GDK is (or will be) running on its Wayland backend. Env-based on
/// purpose — deterministic mirror of run()'s GDK_BACKEND policy, callable
/// from any thread (commands don't run on the GTK main thread).
fn wayland_backend_active() -> bool {
    match std::env::var("GDK_BACKEND") {
        // Explicit backend (user, or run()'s x11 forcing). An EMPTY value
        // means "unset" to GDK (and to run()'s policy) — attaching the grid
        // on it while GDK picked wayland would paint an invisible pane.
        Ok(b) if !b.trim().is_empty() => b.contains("wayland"),
        // GDK's own default: wayland when available, else x11.
        _ => std::env::var_os("WAYLAND_DISPLAY").is_some() && std::env::var_os("DISPLAY").is_none(),
    }
}

/// Locate the WebKitWebView widget and return its origin in toplevel
/// coordinates. Cheap: the widget tree between the toplevel and the webview
/// is a handful of containers.
fn webview_origin(toplevel: &gtk::Widget) -> (i32, i32) {
    fn find(widget: gtk::Widget) -> Option<gtk::Widget> {
        if widget.type_().name().contains("WebKitWebView") {
            return Some(widget);
        }
        widget
            .dynamic_cast_ref::<gtk::Container>()?
            .children()
            .into_iter()
            .find_map(find)
    }
    find(toplevel.clone())
        .and_then(|wv| wv.translate_coordinates(toplevel, 0, 0))
        .unwrap_or((0, 0))
}

/// `queue_draw_area` for a DOM-coordinate rect: scale CSS→logical (see
/// PAGE_DPR) and shift by the webview origin (see `WEBVIEW_OFFSET`). Main
/// thread only, like every GTK call here.
///
/// The damage must not spill outside the pane rect: the 1px DOM border ring
/// hugs the rect's bottom/right edges, and a spilled strip gets filled with
/// the GTK theme background without the grid (clipped to the pane) or WebKit
/// reliably repainting it — the border shows theme-gray gaps on focus change
/// and resize. Scaling the edges (not the size) covers every device pixel
/// the rect touches and nothing more; at k = 1 it is exact.
fn queue_draw_area_dom(win: &gtk::ApplicationWindow, x: i32, y: i32, w: i32, h: i32) {
    let (ox, oy) = WEBVIEW_OFFSET.with(|o| o.get());
    let k = CSS_SCALE.with(|s| s.get());
    let x0 = (x as f64 * k).floor() as i32;
    let y0 = (y as f64 * k).floor() as i32;
    let x1 = ((x + w) as f64 * k).ceil() as i32;
    let y1 = ((y + h) as f64 * k).ceil() as i32;
    win.queue_draw_area(x0 + ox, y0 + oy, x1 - x0, y1 - y0);
}

/// Queue a damage rect MINUS the DOM overlay rects (context menus, popups…).
/// The draw pass clips the grid out of those rects, so invalidating pixels
/// under them repaints nothing there — GTK's theme-gray clear then shows
/// through until WebKit happens to recomposite (a gray veil flickering over
/// an open context menu, every cursor blink / PTY chunk). Only the pieces the
/// grid will actually repaint are invalidated.
fn queue_draw_area_minus_overlays(win: &gtk::ApplicationWindow, x: i32, y: i32, w: i32, h: i32) {
    let overlays: Vec<(i32, i32, i32, i32)> = OVERLAY_RECTS.lock().clone();
    let mut pieces: Vec<(i32, i32, i32, i32)> = vec![(x, y, w, h)];
    for (ox, oy, ow, oh) in overlays {
        // Pathological overlay counts: stop subtracting, over-invalidating is
        // only the old (cosmetic) behavior, never incorrect.
        if pieces.len() > 64 {
            break;
        }
        let mut next: Vec<(i32, i32, i32, i32)> = Vec::with_capacity(pieces.len() + 3);
        for (px, py, pw, ph) in pieces {
            let ix = px.max(ox);
            let iy = py.max(oy);
            let ix2 = (px + pw).min(ox + ow);
            let iy2 = (py + ph).min(oy + oh);
            if ix2 <= ix || iy2 <= iy {
                next.push((px, py, pw, ph));
                continue;
            }
            // Top / bottom bands, then left / right slivers of the middle band.
            if iy > py {
                next.push((px, py, pw, iy - py));
            }
            if iy2 < py + ph {
                next.push((px, iy2, pw, py + ph - iy2));
            }
            if ix > px {
                next.push((px, iy, ix - px, iy2 - iy));
            }
            if ix2 < px + pw {
                next.push((ix2, iy, px + pw - ix2, iy2 - iy));
            }
        }
        pieces = next;
    }
    for (px, py, pw, ph) in pieces {
        queue_draw_area_dom(win, px, py, pw, ph);
    }
}

/// Queue a repaint of a model's rect on the toplevel (main thread).
/// Always full-rect: per-line strips painted while cell metrics/rects churn
/// (pane resize) land at inconsistent offsets and nothing ever repaints
/// them — full repaints are self-consistent by construction and cheap
/// (~1-3 ms of pango for a typical pane, event-driven only).
fn queue_model_redraw(model: &GridModel, _lines: Option<&[(usize, usize)]>) {
    if !*model.visible.lock() {
        return;
    }
    let (x, y, w, h) = *model.rect.lock();
    HOOKED.with(|hw| {
        if let Some(win) = hw.borrow().as_ref() {
            queue_draw_area_minus_overlays(win, x, y, w, h);
        }
    });
}

/// Schedule one redraw of `model` on the GTK main loop unless one is already
/// pending (callable from any thread, never blocks). Data landing after the
/// flag is cleared schedules a new redraw, so no update is ever lost.
fn request_redraw(model: &Arc<GridModel>, id: u64) {
    if model.dirty.swap(true, Ordering::AcqRel) {
        return;
    }
    let model = model.clone();
    gtk::glib::MainContext::default().invoke_with_priority(gtk::glib::Priority::HIGH, move || {
        model.dirty.store(false, Ordering::Release);
        let current = models().lock().get(&id).cloned();
        if let Some(current) = current {
            queue_model_redraw(&current, None);
        }
    });
}

thread_local! {
    /// CSS provider that paints the GTK toplevel in the terminal theme's
    /// background (see `apply_window_bg`). One per process, content updated
    /// on every attach (theme changes re-attach).
    static BG_PROVIDER: RefCell<Option<gtk::CssProvider>> = const { RefCell::new(None) };
}

/// Match the GTK toplevel background to the terminal theme. GTK clears
/// damaged regions with theme_bg_color before children repaint; wherever
/// neither the grid (clipped out: overlay holes, DOM border ring) nor WebKit
/// (async compositing) covers the clear in the same frame, that gray flashes
/// through. With the window painted in the theme's own background the
/// transient clears become invisible. Main thread only.
fn apply_window_bg(gtk_window: &gtk::ApplicationWindow, bg: Rgb) {
    let css = format!(
        "window {{ background-color: rgb({},{},{}); }}",
        (bg.0 * 255.0).round() as u8,
        (bg.1 * 255.0).round() as u8,
        (bg.2 * 255.0).round() as u8
    );
    BG_PROVIDER.with(|slot| {
        let mut slot = slot.borrow_mut();
        if slot.is_none() {
            let provider = gtk::CssProvider::new();
            if let Some(screen) = WidgetExt::screen(gtk_window) {
                gtk::StyleContext::add_provider_for_screen(
                    &screen,
                    &provider,
                    gtk::STYLE_PROVIDER_PRIORITY_APPLICATION,
                );
            }
            *slot = Some(provider);
        }
        if let Some(provider) = slot.as_ref() {
            let _ = provider.load_from_data(css.as_bytes());
        }
    });
}

/// Hook the toplevel once: paint every visible grid AFTER GTK drew the
/// children (webview included) — same effect as an overlay widget, but with
/// ZERO hierarchy changes, so input focus and wry's assumptions are untouched.
/// Also starts the shared cursor-blink timer.
fn ensure_draw_hook(window: &tauri::WebviewWindow) -> bool {
    if HOOKED.with(|h| h.borrow().is_some()) {
        return true;
    }
    let Ok(gtk_window) = window.gtk_window() else {
        eprintln!("[native-grid] no gtk window");
        return false;
    };
    // GDK Wayland backend: WebKit's page lives in a wl_subsurface stacked
    // above the parent surface — an after-draw cairo overlay can never be
    // seen (run() prefers x11/XWayland for this reason; landing here means
    // pure Wayland without X). Decline: the attach command errors and the
    // frontend keeps xterm.js visible as the painter.
    if gtk_window.display().type_().name().contains("Wayland") {
        eprintln!(
            "[native-grid] GDK Wayland backend: native grid unavailable \
             (WebKit composites via a subsurface) — using the web renderer"
        );
        return false;
    }
    // gtk3-rs doesn't expose connect_draw_after; hook the "draw" signal with
    // after=true so we paint once every child (webview included) has drawn.
    gtk_window.connect_local("draw", true, |values| {
        let Ok(cr) = values[1].get::<gtk::cairo::Context>() else {
            return Some(false.to_value());
        };
        let cr = &cr;
        // DOM coords → toplevel coords: one global shift for the whole pass
        // (pane rects, overlay holes, dim veil all share the DOM space).
        if let Ok(toplevel) = values[0].get::<gtk::Widget>() {
            let (ox, oy) = webview_origin(&toplevel);
            WEBVIEW_OFFSET.with(|o| o.set((ox, oy)));
            let k = *PAGE_DPR.lock() / toplevel.scale_factor() as f64;
            CSS_SCALE.with(|s| s.set(k));
            cr.translate(ox as f64, oy as f64);
            // CSS space → GTK logical space (Xft.dpi fractional scaling).
            cr.scale(k, k);
        }
        let list: Vec<Arc<GridModel>> = models().lock().values().cloned().collect();
        let cursor_on = CURSOR_ON.load(Ordering::Relaxed);
        let debug = debug_enabled();
        let t0 = debug.then(std::time::Instant::now);
        for model in list {
            if !*model.visible.lock() {
                continue;
            }
            let (x, y, w, h) = *model.rect.lock();
            if w <= 0 || h <= 0 {
                continue;
            }
            cr.save().ok();
            // Pane clip minus the DOM overlay rects (even-odd fill rule:
            // regions covered twice are excluded). Holes must be intersected
            // with the pane rect first — an even-odd rect sticking out would
            // ADD area outside the pane instead of subtracting.
            cr.set_fill_rule(gtk::cairo::FillRule::EvenOdd);
            // Rounded pane path, same radius as .terminal-portal-host's
            // border-radius (App.css): a square rect would paint over the
            // DOM border's rounded corners and visibly cut them.
            {
                const R: f64 = 5.0;
                use std::f64::consts::{FRAC_PI_2, PI};
                let (fx, fy, fw, fh) = (x as f64, y as f64, w as f64, h as f64);
                let r = R.min(fw / 2.0).min(fh / 2.0);
                cr.new_sub_path();
                cr.arc(fx + fw - r, fy + r, r, -FRAC_PI_2, 0.0);
                cr.arc(fx + fw - r, fy + fh - r, r, 0.0, FRAC_PI_2);
                cr.arc(fx + r, fy + fh - r, r, FRAC_PI_2, PI);
                cr.arc(fx + r, fy + r, r, PI, PI + FRAC_PI_2);
                cr.close_path();
            }
            let clipped: Vec<(i32, i32, i32, i32)> = OVERLAY_RECTS
                .lock()
                .iter()
                .filter_map(|&(ox, oy, ow, oh)| {
                    let ix = ox.max(x);
                    let iy = oy.max(y);
                    let ix2 = (ox + ow).min(x + w);
                    let iy2 = (oy + oh).min(y + h);
                    (ix2 > ix && iy2 > iy).then_some((ix, iy, ix2 - ix, iy2 - iy))
                })
                .collect();
            // Even-odd only subtracts each point once: two overlapping
            // overlays (a dialog over the settings panel) would cancel out
            // and the grid would paint over both. Feed disjoint rects.
            for (ix, iy, iw, ih) in disjoint_union(&clipped) {
                cr.rectangle(ix as f64, iy as f64, iw as f64, ih as f64);
            }
            cr.clip();
            cr.set_fill_rule(gtk::cairo::FillRule::Winding);
            cr.translate(x as f64, y as f64);
            let clip = cr.clip_extents().unwrap_or((0.0, 0.0, w as f64, h as f64));
            draw_grid(
                &model,
                cursor_on,
                cr,
                (clip.0, clip.1, clip.2 - clip.0, clip.3 - clip.1),
                (w as f64, h as f64),
            );
            let dim = *DIM_ALPHA.lock();
            if dim > 0.0 {
                // Same veil as the DOM modal backdrop (still translated to
                // the pane origin, still clipped minus the overlay holes).
                cr.set_source_rgba(0.0, 0.0, 0.0, dim);
                cr.rectangle(0.0, 0.0, w as f64, h as f64);
                let _ = cr.fill();
            }
            cr.restore().ok();
        }
        if let Some(t0) = t0 {
            let (ox, oy) = WEBVIEW_OFFSET.with(|o| o.get());
            eprintln!(
                "[grid-drawpass] {:.2}ms offset=({ox},{oy})",
                t0.elapsed().as_secs_f64() * 1000.0
            );
        }
        Some(false.to_value())
    });
    // Always running: the blink setting is read on every tick, so it can be
    // switched on/off from Settings without a restart. With blinking off (or
    // right after output/typing) the phase is pinned to "on" and nothing is
    // redrawn.
    gtk::glib::timeout_add_local(std::time::Duration::from_millis(BLINK_MS), move || {
        let recent = clock_ms().saturating_sub(LAST_ACTIVITY_MS.load(Ordering::Relaxed)) < BLINK_MS;
        let next = if BLINK.load(Ordering::Relaxed) && !recent {
            !CURSOR_ON.load(Ordering::Relaxed)
        } else {
            true
        };
        if CURSOR_ON.swap(next, Ordering::Relaxed) == next {
            return gtk::glib::ControlFlow::Continue;
        }
        let list: Vec<Arc<GridModel>> = models().lock().values().cloned().collect();
        for model in list {
            if *model.focused.lock() && *model.visible.lock() {
                let row = {
                    let term = model.term.lock();
                    term.renderable_content().cursor.point.line.0.max(0) as usize
                };
                queue_model_redraw(&model, Some(&[(row, row)]));
            }
        }
        gtk::glib::ControlFlow::Continue
    });
    HOOKED.with(|h| *h.borrow_mut() = Some(gtk_window));
    true
}

// ---------------------------------------------------------------------------
// Drawing
// ---------------------------------------------------------------------------

type GlyphCell = (f64, f64, char, Rgb, f64, bool); // (x, y, ch, fg, alpha, bold)

/// Ligature path: consecutive ASCII glyphs of one row sharing color, dimming
/// and weight are shaped together as one pango layout (so the font's
/// ligatures form). Any other char is its own run, and each run starts on its
/// cell's x, which keeps the text on the grid even if advances drift.
fn draw_runs(
    cr: &gtk::cairo::Context,
    glyphs: &[GlyphCell],
    descs: (&gtk::pango::FontDescription, &gtk::pango::FontDescription),
    font_opts: &gtk::cairo::FontOptions,
    cell: (f64, f64),
    off: (f64, f64),
    scale: (f64, f64),
) {
    let (cell_w, _cell_h) = cell;
    cr.save().ok();
    cr.set_font_options(font_opts);
    let layout = pangocairo::functions::create_layout(cr);
    // Keep runs on the grid: when the cell is wider than the font's natural
    // advance (letter spacing, or a fallback face), pad every glyph by the
    // difference. Pango turns ligatures off under letter spacing — the same
    // trade-off every terminal makes — but text no longer drifts.
    let spacing_attrs = |desc: &gtk::pango::FontDescription| {
        layout.set_font_description(Some(desc));
        layout.set_text("M");
        let adv = layout.extents().1.width() as f64 / gtk::pango::SCALE as f64;
        let extra = cell_w - adv;
        let attrs = gtk::pango::AttrList::new();
        if extra.abs() > 0.05 {
            attrs.insert(gtk::pango::AttrInt::new_letter_spacing(
                (extra * gtk::pango::SCALE as f64).round() as i32,
            ));
        }
        attrs
    };
    let attrs = (spacing_attrs(descs.0), spacing_attrs(descs.1));
    let mut i = 0;
    while i < glyphs.len() {
        let (cx, cy, ch0, fg, alpha, bold) = glyphs[i];
        let mut text = String::new();
        text.push(ch0);
        let mut j = i + 1;
        if ch0.is_ascii_graphic() {
            while j < glyphs.len() {
                let (nx, ny, nch, nfg, nalpha, nbold) = glyphs[j];
                let prev_x = glyphs[j - 1].0;
                if !nch.is_ascii_graphic()
                    || ny != cy
                    || nfg != fg
                    || nalpha != alpha
                    || nbold != bold
                    || (nx - prev_x - cell_w).abs() > 0.01
                {
                    break;
                }
                text.push(nch);
                j += 1;
            }
        }
        layout.set_font_description(Some(if bold { descs.1 } else { descs.0 }));
        layout.set_attributes(Some(if bold { &attrs.1 } else { &attrs.0 }));
        layout.set_text(&text);
        let sx = (cx * scale.0).round() / scale.0 + off.0;
        let sy = (cy * scale.1).round() / scale.1 + off.1;
        cr.set_source_rgba(fg.0, fg.1, fg.2, alpha);
        cr.move_to(sx, sy);
        pangocairo::functions::show_layout(cr, &layout);
        i = j;
    }
    cr.restore().ok();
}

fn draw_grid(
    model: &GridModel,
    cursor_on: bool,
    cr: &gtk::cairo::Context,
    clip: (f64, f64, f64, f64),
    // Pane size in px — the scrollbar hugs its right edge, and the clip rect
    // can't stand in for it (overlay holes shrink it).
    pane: (f64, f64),
) {
    let style = model.style.lock();
    let term = model.term.lock();
    let content = term.renderable_content();
    let offset = content.display_offset as i32;
    let cursor = content.cursor.point;
    // Hidden when the app turned the cursor off (DECTCEM: vim, htop, fzf,
    // TUIs); otherwise the app's DECSCUSR shape, or the user's default.
    let cursor_shape = content.cursor.shape;
    let (cell_w, cell_h) = (style.cell_w, style.cell_h);

    // Degenerate metrics (hidden pane attached at 0x0) would turn the row
    // loop into a runaway: bail out, native_grid_update fixes the dims when
    // the pane gets real geometry.
    if cell_w < 0.5 || cell_h < 0.5 {
        return;
    }
    let rows_total = term.screen_lines() as i32;
    // Hole rows as a per-pass lookup table (rows_total + 1 covers last_row).
    let mut hole_rows = vec![false; rows_total.max(0) as usize + 1];
    for &r in model.holes.lock().iter() {
        if let Some(slot) = hole_rows.get_mut(r) {
            *slot = true;
        }
    }
    let is_hole = |row: i32| hole_rows.get(row.max(0) as usize).copied().unwrap_or(false);
    let selection = *model.selection.lock();
    let first_row = ((clip.1 / cell_h).floor().max(0.0) as i32).min(rows_total);
    let last_row = (((clip.1 + clip.3) / cell_h).ceil() as i32).clamp(0, rows_total);

    // Opaque background, painted per row so hole rows (DOM block bars) stay
    // untouched and show the web layer through.
    cr.set_source_rgb(style.bg.0, style.bg.1, style.bg.2);
    for row in first_row..=last_row {
        if is_hole(row) {
            continue;
        }
        cr.rectangle(clip.0, row as f64 * cell_h, clip.2, cell_h + 0.5);
    }
    let _ = cr.fill();

    let (desc, bold_desc) = font_descs(&style);

    // Two passes over the viewport, both O(visible cells) but with the
    // per-cell overhead stripped: pass 1 merges contiguous same-color
    // backgrounds into single fills (a full-row selection is ONE rect
    // instead of ~200), pass 2 draws glyphs and only touches the pango
    // font description when the bold state actually changes. This is what
    // keeps selection drags smooth on slower machines.
    let focused = *model.focused.lock();
    let bold_bright = style.bold_is_bright;
    let debug = debug_enabled();
    let mut glyphs: Vec<(f64, f64, char, Rgb, f64, bool)> = Vec::with_capacity(512);
    let mut underlines: Vec<(f64, f64, f64, Rgb)> = Vec::new();
    // OSC 8 hyperlinks: dotted underline.
    let mut link_lines: Vec<(f64, f64, f64, Rgb)> = Vec::new();
    // Current background run: (row, start_x, end_x, color).
    let mut run: Option<(i32, f64, f64, Rgb)> = None;
    fn flush_run(cr: &gtk::cairo::Context, run: &mut Option<(i32, f64, f64, Rgb)>, cell_h: f64) {
        if let Some((row, sx, ex, c)) = run.take() {
            cr.set_source_rgb(c.0, c.1, c.2);
            cr.rectangle(sx, row as f64 * cell_h, ex - sx + 0.5, cell_h + 0.5);
            let _ = cr.fill();
        }
    }

    for indexed in content.display_iter {
        let row = indexed.point.line.0 + offset;
        if row < first_row || row > last_row || is_hole(row) {
            continue;
        }
        let col = indexed.point.column.0;
        let cell = &*indexed;
        if cell.flags.contains(Flags::WIDE_CHAR_SPACER) {
            continue;
        }
        let cx = col as f64 * cell_w;
        let cy = row as f64 * cell_h;
        let wide = cell.flags.contains(Flags::WIDE_CHAR);
        let cw = if wide { cell_w * 2.0 } else { cell_w };

        let (mut fg, mut bg) = (
            model.color(
                &style,
                cell.fg,
                true,
                bold_bright && cell.flags.contains(Flags::BOLD),
            ),
            model.color(&style, cell.bg, false, false),
        );
        if cell.flags.contains(Flags::INVERSE) {
            std::mem::swap(&mut fg, &mut bg);
        }
        if let Some((sr, sc, er, ec)) = selection {
            let c = col as i32;
            let in_sel = if row < sr || row > er {
                false
            } else if sr == er {
                c >= sc && c < ec
            } else if row == sr {
                c >= sc
            } else if row == er {
                c < ec
            } else {
                true
            };
            if in_sel {
                bg = style.selection;
            }
        }
        let is_cursor = cursor_on
            && focused
            && cursor_shape == CursorShape::Block
            && offset == 0
            && indexed.point.line == cursor.line
            && indexed.point.column == cursor.column;
        if is_cursor {
            bg = style.cursor;
            fg = style.bg;
        }

        if bg != style.bg {
            match &mut run {
                Some((rrow, _, ex, rc)) if *rrow == row && *rc == bg && (cx - *ex).abs() < 0.01 => {
                    *ex = cx + cw;
                }
                _ => {
                    flush_run(cr, &mut run, cell_h);
                    run = Some((row, cx, cx + cw, bg));
                }
            }
        } else {
            flush_run(cr, &mut run, cell_h);
        }

        let ch = cell.c;
        if debug && (ch as u32) > 0x2000 {
            eprintln!("[grid-glyph] U+{:04X}", ch as u32);
        }
        if ch != ' ' && ch != '\0' {
            let dim = cell.flags.contains(Flags::DIM);
            glyphs.push((
                cx,
                cy,
                ch,
                fg,
                if dim { 0.6 } else { 1.0 },
                cell.flags.contains(Flags::BOLD),
            ));
        }
        if cell.flags.contains(Flags::UNDERLINE) {
            underlines.push((cx, cy, cw, fg));
        }
        if cell.hyperlink().is_some() {
            link_lines.push((cx, cy, cw, fg));
        }
    }
    flush_run(cr, &mut run, cell_h);

    // Effective CSS→device ratio: the surface's integer scale × the page's
    // fractional zoom (the cr is cr.scale(k)-ed by the hook). Rasterizing
    // the glyph surfaces at THIS scale keeps text crisp under Xft.dpi.
    let scale = {
        let ds = cr.target().device_scale();
        let k = CSS_SCALE.with(|s| s.get());
        (ds.0 * k, ds.1 * k)
    };
    // Font options for the atlas. GDK put the desktop's Xft settings on the
    // draw context; a context created from scratch on an offscreen surface
    // gets cairo's defaults instead, so the grid was rasterizing with a
    // different hinting/antialiasing setup than every other app on screen.
    // Carry them over — except subpixel (RGB) antialiasing: it needs the real
    // background under the glyph, and ours is rasterized on a TRANSPARENT
    // atlas, so the per-channel coverage collapses into the single alpha
    // channel and blits back as colour fringing (text reads blurry). Grayscale
    // is what every glyph-atlas renderer uses for exactly this reason.
    let glyph_font_opts = {
        let mut o = cr
            .font_options()
            .unwrap_or_else(|_| gtk::cairo::FontOptions::new().unwrap());
        if o.antialias() == gtk::cairo::Antialias::Subpixel
            || o.antialias() == gtk::cairo::Antialias::Default
        {
            o.set_antialias(gtk::cairo::Antialias::Gray);
        }
        o
    };
    let (off_x, off_y) = style.glyph_offset();
    if style.ligatures {
        draw_runs(
            cr,
            &glyphs,
            (&desc, &bold_desc),
            &glyph_font_opts,
            (cell_w, cell_h),
            (off_x, off_y),
            scale,
        );
        glyphs.clear();
    }
    GLYPH_CACHE.with(|cache| {
        let mut cache = cache.borrow_mut();
        let gen = GLYPH_GEN.load(std::sync::atomic::Ordering::Relaxed);
        if cache.0 != gen || cache.1.len() > 8192 {
            cache.0 = gen;
            cache.1.clear();
        }
        for (cx, cy, ch, fg, alpha, bold) in glyphs {
            // `ligatures` replaces this per-char path (glyphs is drained above).
            let key = (
                ch,
                (
                    (fg.0 * 255.0) as u8,
                    (fg.1 * 255.0) as u8,
                    (fg.2 * 255.0) as u8,
                ),
                alpha < 1.0,
                bold,
            );
            let surf = match cache.1.entry(key) {
                std::collections::hash_map::Entry::Occupied(e) => e.into_mut(),
                std::collections::hash_map::Entry::Vacant(slot) => {
                    let sw = ((cell_w * 2.0 + 2.0) * scale.0).ceil() as i32;
                    let sh = ((cell_h + 2.0) * scale.1).ceil() as i32;
                    // Similar surface, NOT an ImageSurface: it lives on the same
                    // backend as the draw target (X server side), so the blit is
                    // a server-side composite instead of a pixel upload per
                    // glyph per frame.
                    let Ok(surf) =
                        cr.target()
                            .create_similar(gtk::cairo::Content::ColorAlpha, sw, sh)
                    else {
                        continue;
                    };
                    surf.set_device_scale(scale.0, scale.1);
                    if let Ok(gcr) = gtk::cairo::Context::new(&surf) {
                        // Before create_layout: pango_cairo_create_layout() snapshots
                        // the context's font options into the layout's context.
                        gcr.set_font_options(&glyph_font_opts);
                        let l = pangocairo::functions::create_layout(&gcr);
                        l.set_font_description(Some(if bold { &bold_desc } else { &desc }));
                        let mut buf = [0u8; 4];
                        l.set_text(ch.encode_utf8(&mut buf));
                        gcr.set_source_rgba(fg.0, fg.1, fg.2, alpha);
                        gcr.move_to(off_x, off_y);
                        pangocairo::functions::show_layout(&gcr, &l);
                    }
                    slot.insert(surf)
                }
            };
            let surf = &*surf;
            // Snap to device pixels: blitting at a fractional offset would
            // resample (blurry glyphs). ±0.5 px of jitter is the standard
            // glyph-atlas trade-off every terminal makes.
            let sx = (cx * scale.0).round() / scale.0;
            let sy = (cy * scale.1).round() / scale.1;
            cr.set_source_surface(surf, sx, sy).ok();
            // Bounded fill, NOT paint(): paint() composites the whole
            // current clip for every glyph (O(pane area) each).
            cr.rectangle(sx, sy, cell_w * 2.0 + 2.0, cell_h + 2.0);
            let _ = cr.fill();
        }
    });
    for (cx, cy, cw, fg) in underlines {
        cr.set_source_rgb(fg.0, fg.1, fg.2);
        cr.rectangle(cx, cy + cell_h - 1.5, cw, 1.0);
        let _ = cr.fill();
    }
    if !link_lines.is_empty() {
        cr.save().ok();
        cr.set_line_width(1.0);
        cr.set_dash(&[1.0, 2.0], 0.0);
        for (cx, cy, cw, fg) in link_lines {
            cr.set_source_rgb(fg.0, fg.1, fg.2);
            cr.move_to(cx, cy + cell_h - 1.0);
            cr.line_to(cx + cw, cy + cell_h - 1.0);
            let _ = cr.stroke();
        }
        cr.restore().ok();
    }

    // Non-block cursors are stroked over the glyphs (the block one swaps the
    // cell colors in the background pass above). An unfocused pane shows a
    // hollow block, never blinking, so you can still see where it is.
    let crow = cursor.line.0 + offset;
    if offset == 0
        && cursor_shape != CursorShape::Hidden
        && crow >= first_row
        && crow <= last_row
        && !is_hole(crow)
    {
        let shape = if focused {
            cursor_shape
        } else {
            CursorShape::HollowBlock
        };
        let wide = term.grid()[cursor].flags.contains(Flags::WIDE_CHAR);
        let cw = if wide { cell_w * 2.0 } else { cell_w };
        let (x, y) = (cursor.column.0 as f64 * cell_w, crow as f64 * cell_h);
        let c = style.cursor;
        cr.set_source_rgb(c.0, c.1, c.2);
        let visible = !focused || cursor_on;
        match shape {
            CursorShape::Beam if visible => {
                cr.rectangle(x, y, 2.0, cell_h);
                let _ = cr.fill();
            }
            CursorShape::Underline if visible => {
                cr.rectangle(x, y + cell_h - 2.0, cw, 2.0);
                let _ = cr.fill();
            }
            CursorShape::HollowBlock if visible => {
                cr.set_line_width(1.0);
                cr.rectangle(x + 0.5, y + 0.5, cw - 1.0, cell_h - 1.0);
                let _ = cr.stroke();
            }
            _ => {}
        }
    }

    draw_scrollbar(cr, &term, &style, pane);
}

/// Union of (x, y, w, h) rects as disjoint rects: split into horizontal
/// bands at every edge, merge the covered x-intervals within each band.
fn disjoint_union(rects: &[(i32, i32, i32, i32)]) -> Vec<(i32, i32, i32, i32)> {
    if rects.len() < 2 {
        return rects.to_vec();
    }
    let mut ys: Vec<i32> = rects.iter().flat_map(|r| [r.1, r.1 + r.3]).collect();
    ys.sort_unstable();
    ys.dedup();
    let mut out = Vec::new();
    for band in ys.windows(2) {
        let (y0, y1) = (band[0], band[1]);
        let mut xs: Vec<(i32, i32)> = rects
            .iter()
            .filter(|r| r.1 <= y0 && r.1 + r.3 >= y1)
            .map(|r| (r.0, r.0 + r.2))
            .collect();
        xs.sort_unstable();
        let mut cur: Option<(i32, i32)> = None;
        for (a, b) in xs {
            match cur {
                Some((ca, cb)) if a <= cb => cur = Some((ca, cb.max(b))),
                _ => {
                    if let Some((ca, cb)) = cur {
                        out.push((ca, y0, cb - ca, y1 - y0));
                    }
                    cur = Some((a, b));
                }
            }
        }
        if let Some((ca, cb)) = cur {
            out.push((ca, y0, cb - ca, y1 - y0));
        }
    }
    out
}

fn rounded_rect(cr: &gtk::cairo::Context, x: f64, y: f64, w: f64, h: f64, r: f64) {
    use std::f64::consts::{FRAC_PI_2, PI};
    let r = r.min(w / 2.0).min(h / 2.0);
    cr.new_sub_path();
    cr.arc(x + w - r, y + r, r, -FRAC_PI_2, 0.0);
    cr.arc(x + w - r, y + h - r, r, 0.0, FRAC_PI_2);
    cr.arc(x + r, y + h - r, r, FRAC_PI_2, PI);
    cr.arc(x + r, y + r, r, PI, PI + FRAC_PI_2);
    cr.close_path();
}

/// Thin overlay scrollbar on the pane's right edge.
///
/// xterm renders its own (Monaco-style) slider in the DOM and App.css forces
/// it visible and grabbable — but this pass paints AFTER the webview, so that
/// slider is covered on every frame and the user sees no scrollbar at all.
/// Punching an overlay hole for it would stop the grid painting text in that
/// strip, which flickers as the bar fades in and out. So: the DOM keeps the
/// hit-testing (dragging already works), and we paint the visual here at the
/// same geometry — width and inset mirror the CSS.
///
/// No fade logic on purpose: fading needs a timer and per-pane state, and an
/// always-present bar is what makes the scrollback discoverable in the first
/// place. It's drawn from the foreground colour so it follows any theme.
fn draw_scrollbar(
    cr: &gtk::cairo::Context,
    term: &Term<NoopListener>,
    style: &GridStyle,
    pane: (f64, f64),
) {
    const W: f64 = 7.0;
    const INSET: f64 = 1.0;
    const MIN_H: f64 = 20.0;

    let history = term.grid().history_size() as f64;
    // Nothing scrolled off yet: no bar, like every overlay scrollbar.
    if history < 1.0 {
        return;
    }
    let (pane_w, pane_h) = pane;
    let screen = term.screen_lines() as f64;
    if pane_h <= MIN_H || pane_w <= W + INSET || screen < 1.0 {
        return;
    }
    let thumb_h = (pane_h * screen / (history + screen)).clamp(MIN_H, pane_h);
    // display_offset counts lines scrolled back from the live bottom, so 0
    // parks the thumb at the bottom and `history` at the very top.
    let offset = (term.grid().display_offset() as f64).min(history);
    let y = (pane_h - thumb_h) * (1.0 - offset / history);
    rounded_rect(cr, pane_w - W - INSET, y, W, thumb_h, W / 2.0);
    let fg = style.fg;
    cr.set_source_rgba(fg.0, fg.1, fg.2, 0.22);
    let _ = cr.fill();
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GridTheme {
    background: String,
    foreground: String,
    cursor: String,
    selection: String,
    ansi: Vec<String>,
}

/// Feed a model from a live PTY subscription until its generation changes.
fn spawn_feed(
    window: tauri::WebviewWindow,
    model: Arc<GridModel>,
    id: u64,
    generation: u64,
    mut rx: tokio::sync::broadcast::Receiver<crate::pty::Chunk>,
) {
    tauri::async_runtime::spawn(async move {
        loop {
            match rx.recv().await {
                Ok(chunk) => {
                    let bytes = chunk.data;
                    if *model.generation.lock() != generation {
                        break; // replaced by a newer attach/resync
                    }
                    if debug_enabled() {
                        eprintln!("[grid-feed] id={id} +{}B", bytes.len());
                    }
                    {
                        let mut term = model.term.lock();
                        let mut parser = model.parser.lock();
                        let mut st = model.stream.lock();
                        // The chunk carries its true offset: stays exact
                        // even after a lag lost some chunks.
                        let start = chunk.start;
                        // Never backwards: a resync may already have
                        // replayed past this chunk.
                        st.rx_pos = st.rx_pos.max(start + bytes.len() as u64);
                        // Skip any prefix a dump rebuild already covered.
                        if st.rx_pos > st.applied {
                            let skip = st.applied.saturating_sub(start) as usize;
                            parser.advance(&mut *term, &bytes[skip..]);
                            st.applied = st.rx_pos;
                            term.reset_damage();
                        }
                    }
                    if *model.focused.lock() {
                        cursor_activity();
                    }
                    request_redraw(&model, id);
                }
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                    model.stream.lock().lagged = true;
                    // The model lost bytes and stays corrupt until a dump
                    // rebuild: ask the frontend to send one.
                    let _ = window.emit("grid:resync", serde_json::json!({ "id": id }));
                    request_redraw(&model, id);
                }
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            }
        }
    });
}

/// Attach (or re-attach) a native grid for PTY `id`.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn native_grid_attach(
    app: tauri::AppHandle,
    pty_state: State<'_, Arc<PtyManager>>,
    id: u64,
    x: i32,
    y: i32,
    width: i32,
    height: i32,
    cols: u16,
    rows: u16,
    cell_w: f64,
    cell_h: f64,
    font_family: String,
    font_px: f64,
    cursor_blink: bool,
    cursor_style: Option<String>,
    history: u32,
    theme: GridTheme,
    dpr: Option<f64>,
    line_height: Option<f64>,
    letter_spacing: Option<f64>,
    font_weight: Option<String>,
    font_weight_bold: Option<String>,
    bold_is_bright: Option<bool>,
    ligatures: Option<bool>,
) -> Result<(), String> {
    *PAGE_DPR.lock() = dpr.unwrap_or(1.0).max(0.5);
    // Mirror of run()'s backend policy: on the GDK Wayland backend the grid
    // can never be visible (WebKit composites the page via a wl_subsurface
    // stacked above the parent surface) — fail the attach so the frontend
    // keeps xterm.js as the painter.
    if wayland_backend_active() {
        return Err("native grid unavailable on the GDK Wayland backend".into());
    }
    let window = app
        .get_webview_window("main")
        .ok_or("main window not found")?;
    let (snapshot, snap_end, rx) = pty_state.attach(id).ok_or("unknown pty id")?;

    let cols = (cols as usize).max(2);
    let rows = (rows as usize).max(2);
    let style = GridStyle {
        // Prefer xterm's exact cell metrics so both renderings share one
        // glyph grid; fall back to the rect division when unknown.
        cell_w: if cell_w > 0.5 {
            cell_w
        } else {
            width as f64 / cols as f64
        },
        cell_h: if cell_h > 0.5 {
            cell_h
        } else {
            height as f64 / rows as f64
        },
        // Secondary family matches the web renderer's tail fallback: icon
        // codepoints missing from the user's font resolve to Unifont CSUR's
        // real glyphs instead of Unifont Sample's hex-boxes ("tofu").
        // `monospace` closes the list: if NOTHING in the user's stack
        // resolves, fontconfig's generic substitution can hand back a
        // proportional face, whose advances have nothing to do with the cell
        // grid xterm measured. (The frontend strips the CSS generics, so the
        // stack can come in empty.)
        font_family: if font_family.trim().is_empty() {
            "Unifont CSUR,monospace".to_string()
        } else {
            format!("{font_family},Unifont CSUR,monospace")
        },
        font_px,
        line_height: line_height.unwrap_or(1.0).clamp(1.0, 2.0),
        letter_spacing: letter_spacing.unwrap_or(0.0).clamp(-2.0, 10.0),
        weight: parse_weight(font_weight.as_deref(), gtk::pango::Weight::Normal),
        weight_bold: parse_weight(font_weight_bold.as_deref(), gtk::pango::Weight::Bold),
        bold_is_bright: bold_is_bright.unwrap_or(true),
        ligatures: ligatures.unwrap_or(false),
        fg: parse_hex(&theme.foreground, (0.9, 0.9, 0.9)),
        bg: parse_hex(&theme.background, (0.06, 0.06, 0.09)),
        cursor: parse_hex(&theme.cursor, (0.9, 0.9, 0.9)),
        selection: parse_hex(&theme.selection, (0.16, 0.20, 0.34)),
        cursor_style: CursorStyle {
            shape: parse_cursor_shape(cursor_style.as_deref()),
            blinking: cursor_blink,
        },
        ansi: {
            let mut a = [(0.0, 0.0, 0.0); 16];
            for (i, slot) in a.iter_mut().enumerate() {
                *slot = parse_hex(
                    theme.ansi.get(i).map(String::as_str).unwrap_or(""),
                    if i < 8 {
                        (0.2, 0.2, 0.2)
                    } else {
                        (0.8, 0.8, 0.8)
                    },
                );
            }
            a
        },
    };

    // Retire the cached glyphs only when what they were rasterized with
    // changed (a new tab re-attaches with the same font and must keep them).
    // Colors are part of the cache key already; surface size follows the cell.
    {
        static LAST_FP: Mutex<Option<(String, [u64; 8])>> = Mutex::new(None);
        let fp = (
            style.font_family.clone(),
            [
                style.font_px.to_bits(),
                style.cell_w.to_bits(),
                style.cell_h.to_bits(),
                PAGE_DPR.lock().to_bits(),
                {
                    use gtk::glib::translate::IntoGlib;
                    (style.weight.into_glib() as u64) << 32 | style.weight_bold.into_glib() as u64
                },
                style.ligatures as u64,
                style.line_height.to_bits(),
                style.letter_spacing.to_bits(),
            ],
        );
        let mut last = LAST_FP.lock();
        if last.as_ref() != Some(&fp) {
            GLYPH_GEN.fetch_add(1, Ordering::Relaxed);
            *last = Some(fp);
        }
    }

    // Replace any previous model for this pty (respawn / re-attach).
    let generation;
    let model = {
        let mut map = models().lock();
        // A re-attach (style change, resync) must keep the pane's focus:
        // the web side only reports focus CHANGES, so resetting it here left
        // a freshly opened tab without its cursor.
        let mut was_focused = false;
        if let Some(old) = map.get(&id) {
            *old.generation.lock() += 1;
            was_focused = *old.focused.lock();
        }
        let model = Arc::new(GridModel {
            term: Mutex::new(Term::new(
                TermConfig {
                    scrolling_history: history as usize,
                    // User's shape; DECSCUSR from the app overrides it, and
                    // a reset (CSI 0 q) returns to it.
                    default_cursor_style: style.cursor_style,
                    ..TermConfig::default()
                },
                &GridSize {
                    columns: cols,
                    screen_lines: rows,
                },
                NoopListener,
            )),
            parser: Mutex::new(Processor::new()),
            style: Mutex::new(style),
            generation: Mutex::new(0),
            focused: Mutex::new(was_focused),
            rect: Mutex::new((x, y, width, height)),
            visible: Mutex::new(true),
            selection: Mutex::new(None),
            holes: Mutex::new(Vec::new()),
            stream: Mutex::new(StreamSync {
                rx_pos: snap_end,
                applied: snap_end,
                lagged: false,
            }),
            history: Mutex::new(history as usize),
            dirty: AtomicBool::new(false),
        });
        generation = 0u64;
        map.insert(id, model.clone());
        model
    };

    {
        let mut term = model.term.lock();
        let mut parser = model.parser.lock();
        parser.advance(&mut *term, &snapshot);
        term.reset_damage();
    }
    if debug_enabled() {
        let s = model.style.lock();
        eprintln!(
            "[grid-attach] id={id} snapshot={}B grid={cols}x{rows} rect=({x},{y} {width}x{height}) cell=({:.2},{:.2}) font_px={}",
            snapshot.len(),
            s.cell_w,
            s.cell_h,
            s.font_px
        );
    }

    // UI hook on the main thread (idempotent) + first paint.
    {
        let window_ui = window.clone();
        let model_ui = model.clone();
        window
            .run_on_main_thread(move || {
                BLINK.store(cursor_blink, Ordering::Relaxed);
                cursor_activity();
                if ensure_draw_hook(&window_ui) {
                    let bg = model_ui.style.lock().bg;
                    if let Ok(gtk_window) = window_ui.gtk_window() {
                        apply_window_bg(&gtk_window, bg);
                    }
                    queue_model_redraw(&model_ui, None);
                }
            })
            .map_err(|e| e.to_string())?;
    }

    // Feed task: PTY broadcast -> model -> redraw requests.
    spawn_feed(window.clone(), model, id, generation, rx);

    Ok(())
}

/// Move/resize a pane's grid (pane layout changed).
///
/// When `dump` is provided (a serialized snapshot of xterm's live viewport,
/// SGR included), the model is rebuilt from it at the new dimensions: xterm
/// and alacritty rewrap buffers differently on resize, so resizing the model
/// in place drifts its rows away from xterm's (mispositioned text vs the DOM
/// block bars, lines lost on shrink/grow cycles). The dump IS xterm's
/// post-reflow truth. Without a dump, dimension changes fall back to an
/// in-place resize. (A replay of the raw PTY bytes is NOT an alternative:
/// cursor-relative prompt redraws are only valid at their original width and
/// stack one prompt copy per redraw.)
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn native_grid_update(
    app: tauri::AppHandle,
    id: u64,
    x: i32,
    y: i32,
    width: i32,
    height: i32,
    cols: u16,
    rows: u16,
    cell_w: f64,
    cell_h: f64,
    dump: Option<String>,
    dump_offset: Option<u64>,
    dpr: Option<f64>,
) -> Result<(), String> {
    *PAGE_DPR.lock() = dpr.unwrap_or(1.0).max(0.5);
    let cols = (cols as usize).max(2);
    let rows = (rows as usize).max(2);
    let window = app
        .get_webview_window("main")
        .ok_or("main window not found")?;
    if let Some(model) = models().lock().get(&id).cloned() {
        let old_rect = {
            let mut style = model.style.lock();
            style.cell_w = if cell_w > 0.5 {
                cell_w
            } else {
                width as f64 / cols as f64
            };
            style.cell_h = if cell_h > 0.5 {
                cell_h
            } else {
                height as f64 / rows as f64
            };
            let mut rect = model.rect.lock();
            let old = *rect;
            *rect = (x, y, width, height);
            old
        };
        let dims_changed = {
            let term = model.term.lock();
            term.screen_lines() != rows || term.columns() != cols
        };
        if let Some(dump) = dump.as_ref() {
            // Rebuild from xterm's serialized viewport: fresh grid at the
            // final dims, then replay the dump (absolute content, valid at
            // exactly these dims). The model normally runs AHEAD of xterm
            // (it's fed Rust-side), so the dump alone would lose the bytes
            // applied since xterm's serialize: replay them from the ring
            // (see StreamSync) to land byte-exactly on the model's stream
            // position. The live feed keeps appending afterwards.
            // Read before taking `term`: draw_grid locks style THEN term.
            let cursor_style = model.style.lock().cursor_style;
            let mut term = model.term.lock();
            let mut parser = model.parser.lock();
            let mut st = model.stream.lock();
            // The user may be scrolled back: carry the display offset over
            // to the rebuilt model (clamped by alacritty if now out of
            // range). JS re-mirrors the exact offset right after.
            let display_offset = term.grid().display_offset();
            *term = Term::new(
                TermConfig {
                    scrolling_history: *model.history.lock(),
                    default_cursor_style: cursor_style,
                    ..TermConfig::default()
                },
                &GridSize {
                    columns: cols,
                    screen_lines: rows,
                },
                NoopListener,
            );
            *parser = Processor::new();
            parser.advance(&mut *term, dump.as_bytes());
            if display_offset > 0 {
                term.scroll_display(Scroll::Delta(display_offset as i32));
            }
            // Stale selection coords are meaningless against the rebuilt
            // buffer; JS re-mirrors the real selection right after.
            *model.selection.lock() = None;
            let j = dump_offset.unwrap_or(st.rx_pos);
            if st.lagged {
                // The feed lost chunks: the dump re-anchors the model at
                // xterm's position, then everything the PTY emitted since is
                // replayed from its buffer — the lost chunks may include the
                // very end of the output, which no later chunk would bring.
                st.lagged = false;
                match app.state::<Arc<PtyManager>>().replay_from(id, j) {
                    Some((delta, end)) => {
                        parser.advance(&mut *term, &delta);
                        st.rx_pos = end;
                        st.applied = end;
                    }
                    None => {
                        st.rx_pos = j;
                        st.applied = j;
                        let _ = app.emit("grid:resync", serde_json::json!({ "id": id }));
                    }
                }
            } else if j <= st.rx_pos {
                if let Some(delta) = app
                    .state::<Arc<PtyManager>>()
                    .replay_range(id, j, st.rx_pos)
                {
                    parser.advance(&mut *term, &delta);
                } else {
                    // Dump older than the replay buffer (xterm fell >256 KiB
                    // behind during a flood): accept it as-is and ask the
                    // frontend for a fresh dump once xterm has caught up —
                    // otherwise the model stays wrong until the next resize.
                    if debug_enabled() {
                        eprintln!("[grid-update] id={id} dump@{j} below replay base");
                    }
                    let _ = app.emit("grid:resync", serde_json::json!({ "id": id }));
                }
                st.applied = st.rx_pos;
            } else {
                // Dump is AHEAD of the feed (xterm saw bytes still in flight
                // to us): skip incoming chunks up to the dump's offset.
                st.applied = j;
            }
        } else if dims_changed {
            model.term.lock().resize(GridSize {
                columns: cols,
                screen_lines: rows,
            });
        }
        let rect_changed = old_rect != (x, y, width, height);
        if debug_enabled() {
            eprintln!(
                "[grid-update] id={id} rect={old_rect:?}->({x},{y},{width},{height}) grid={cols}x{rows} dims_changed={dims_changed} dump={}B",
                dump.as_ref().map_or(0, |d| d.len())
            );
        }
        window
            .run_on_main_thread(move || {
                if rect_changed || dims_changed {
                    // Layout moved: full-window repaint wipes any pixels the
                    // grid left at intermediate positions.
                    HOOKED.with(|hw| {
                        if let Some(win) = hw.borrow().as_ref() {
                            win.queue_draw();
                        }
                    });
                } else {
                    queue_model_redraw(&model, None);
                }
            })
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Set the modal-backdrop veil opacity painted over every grid (see
/// DIM_ALPHA). Called when a backdrop modal opens (α ≈ 0.4) or closes (0).
#[tauri::command]
pub fn native_grid_set_dim(app: tauri::AppHandle, alpha: f64) -> Result<(), String> {
    *DIM_ALPHA.lock() = alpha.clamp(0.0, 1.0);
    if let Some(window) = app.get_webview_window("main") {
        window
            .run_on_main_thread(|| {
                HOOKED.with(|hw| {
                    if let Some(win) = hw.borrow().as_ref() {
                        win.queue_draw();
                    }
                });
            })
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Mirror xterm's viewport scroll offset (0 = bottom, live view). The grid
/// paints its own scrollback at this offset — scrolled-back viewing is fully
/// native, xterm is never revealed.
#[tauri::command]
pub fn native_grid_set_offset(app: tauri::AppHandle, id: u64, offset: u32) -> Result<(), String> {
    if let Some(model) = models().lock().get(&id).cloned() {
        {
            let mut term = model.term.lock();
            let current = term.grid().display_offset();
            let delta = offset as i64 - current as i64;
            if delta != 0 {
                term.scroll_display(Scroll::Delta(delta as i32));
            } else {
                return Ok(());
            }
        }
        let window = app
            .get_webview_window("main")
            .ok_or("main window not found")?;
        window
            .run_on_main_thread(move || queue_model_redraw(&model, None))
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Show/hide a pane's grid (tab switched / web overlay needs the spot).
#[tauri::command]
pub fn native_grid_set_visible(
    app: tauri::AppHandle,
    id: u64,
    visible: bool,
) -> Result<(), String> {
    if let Some(model) = models().lock().get(&id).cloned() {
        if debug_enabled() {
            eprintln!("[grid-visible] id={id} visible={visible}");
        }
        *model.visible.lock() = visible;
        let window = app
            .get_webview_window("main")
            .ok_or("main window not found")?;
        window
            .run_on_main_thread(move || {
                // Full-window repaint: cheap (event-driven only) and it
                // guarantees no stale grid pixels survive anywhere — pane
                // rects may have moved while this grid was hidden.
                HOOKED.with(|hw| {
                    if let Some(win) = hw.borrow().as_ref() {
                        win.queue_draw();
                    }
                });
            })
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Remove a pane's grid (pane closed).
#[tauri::command]
pub fn native_grid_detach(app: tauri::AppHandle, id: u64) -> Result<(), String> {
    let removed = {
        let mut map = models().lock();
        map.remove(&id).inspect(|m| {
            *m.generation.lock() += 1;
        })
    };
    if let Some(model) = removed {
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.run_on_main_thread(move || {
                let (x, y, w, h) = *model.rect.lock();
                HOOKED.with(|hw| {
                    if let Some(win) = hw.borrow().as_ref() {
                        queue_draw_area_dom(win, x, y, w, h);
                    }
                });
            });
        }
    }
    Ok(())
}

/// Update the viewport rows occupied by DOM block bars (left unpainted).
#[tauri::command]
pub fn native_grid_set_holes(
    app: tauri::AppHandle,
    id: u64,
    rows: Vec<usize>,
) -> Result<(), String> {
    if let Some(model) = models().lock().get(&id).cloned() {
        if debug_enabled() {
            eprintln!("[grid-holes] id={id} rows={rows:?}");
        }
        *model.holes.lock() = rows;
    }
    if let Some(model) = models().lock().get(&id).cloned() {
        let window = app
            .get_webview_window("main")
            .ok_or("main window not found")?;
        window
            .run_on_main_thread(move || queue_model_redraw(&model, None))
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Mirror web-side pane focus: only the focused pane draws its cursor.
#[tauri::command]
pub fn native_grid_set_focused(
    app: tauri::AppHandle,
    id: u64,
    focused: bool,
) -> Result<(), String> {
    if let Some(model) = models().lock().get(&id).cloned() {
        *model.focused.lock() = focused;
        let window = app
            .get_webview_window("main")
            .ok_or("main window not found")?;
        window
            .run_on_main_thread(move || queue_model_redraw(&model, None))
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Mirror xterm's selection (viewport coords) so the grid paints it live —
/// no renderer swap during drags. `sel` = [startRow, startCol, endRow,
/// endColExclusive], linewise; None clears.
#[tauri::command]
pub fn native_grid_set_selection(
    app: tauri::AppHandle,
    id: u64,
    sel: Option<[i32; 4]>,
) -> Result<(), String> {
    if let Some(model) = models().lock().get(&id).cloned() {
        let changed = {
            let mut cur = model.selection.lock();
            let new = sel.map(|s| (s[0], s[1], s[2], s[3]));
            let changed = *cur != new;
            *cur = new;
            changed
        };
        if changed {
            let window = app
                .get_webview_window("main")
                .ok_or("main window not found")?;
            window
                .run_on_main_thread(move || queue_model_redraw(&model, None))
                .map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

/// Update the DOM-affordance rects the grids must not paint over (window
/// coordinates). Repaints the union of old and new rects.
#[tauri::command]
pub fn native_grid_set_overlay_rects(
    app: tauri::AppHandle,
    rects: Vec<[i32; 4]>,
) -> Result<(), String> {
    let new: Vec<(i32, i32, i32, i32)> = rects
        .into_iter()
        .map(|r| (r[0], r[1], r[2], r[3]))
        .collect();
    let old = {
        let mut cur = OVERLAY_RECTS.lock();
        if *cur == new {
            return Ok(());
        }
        std::mem::replace(&mut *cur, new.clone())
    };
    let window = app
        .get_webview_window("main")
        .ok_or("main window not found")?;
    window
        .run_on_main_thread(move || {
            HOOKED.with(|hw| {
                if let Some(win) = hw.borrow().as_ref() {
                    for (x, y, w, h) in old.iter().chain(new.iter()) {
                        queue_draw_area_dom(win, *x, *y, *w, *h);
                    }
                }
            });
        })
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::disjoint_union;

    fn area(v: &[(i32, i32, i32, i32)]) -> i32 {
        v.iter().map(|r| r.2 * r.3).sum()
    }

    #[test]
    fn disjoint_union_has_no_overlap() {
        // Dialog (100x100) fully inside a panel (300x300), plus a disjoint one.
        let rects = [(0, 0, 300, 300), (50, 50, 100, 100), (400, 0, 10, 10)];
        let u = disjoint_union(&rects);
        assert_eq!(area(&u), 300 * 300 + 100);
        for (i, a) in u.iter().enumerate() {
            for b in &u[i + 1..] {
                let ox = (a.0 + a.2).min(b.0 + b.2) - a.0.max(b.0);
                let oy = (a.1 + a.3).min(b.1 + b.3) - a.1.max(b.1);
                assert!(ox <= 0 || oy <= 0, "{a:?} overlaps {b:?}");
            }
        }
    }

    #[test]
    fn disjoint_union_partial_overlap() {
        let u = disjoint_union(&[(0, 0, 10, 10), (5, 5, 10, 10)]);
        assert_eq!(area(&u), 100 + 100 - 25);
    }
}
