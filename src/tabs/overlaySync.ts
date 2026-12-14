// Native grid (Linux): resync of the overlay rects and the modal dim veil.

import { createEffect, onCleanup } from "solid-js";
import { invoke } from "@tauri-apps/api/core";
import type { UiState } from "./ui";
export type OverlaySyncState = ReturnType<typeof useOverlaySync>;

export function useOverlaySync(ctx: UiState) {
  const { draggingPaneLeafId, draggingTabId, layoutsOpen, paletteOpen, paneCtxMenu, remoteDialogOpen, settingsOpen, sshOpen, tabCtxMenu, workflowsOpen, wsConfirm, wsMenuOpen } = ctx;

  // Native grid (Linux): terminal pixels are painted by a native layer above
  // the webview. The grid never yields to xterm anymore — DOM overlays stay
  // visible through per-element overlay rects (see OVERLAY_SEL below); this
  // effect resyncs those rects the instant a modal opens or closes, and
  // mirrors the modal backdrop veil onto the native layer (the DOM backdrop
  // sits under the grid's paint, so the grid dims its own pixels with the
  // same rgba(0,0,0,0.4) — the modal box itself is a hole, left undimmed).
  createEffect(() => {
    const backdropOpen =
      settingsOpen() ||
      paletteOpen() ||
      workflowsOpen() ||
      sshOpen() ||
      wsConfirm() !== null ||
      remoteDialogOpen();
    layoutsOpen();
    wsMenuOpen();
    draggingTabId();
    draggingPaneLeafId();
    // Context menus are overlay rects too: the native grid must learn their
    // geometry the instant they open/close, not on the next mousemove — the
    // grid is clipped out of reported rects, so a stale list means either a
    // repainted strip over a fresh menu or an unpainted hole after it closes.
    paneCtxMenu();
    tabCtxMenu();
    window.dispatchEvent(new Event("lume-overlay-sync"));
    invoke("native_grid_set_dim", { alpha: backdropOpen ? 0.4 : 0 }).catch(
      () => {}
    );
  });

  // Native grid (Linux): small DOM affordances that pop up OVER a pane (drag
  // grip, per-block copy button, context menus, block flash) must stay
  // visible above the native layer. Report their on-screen rects so the grid
  // leaves those pixels unpainted — generic: add the class of any future
  // pane-covering affordance to the selector.
  if (navigator.userAgent.includes("Linux")) {
    const OVERLAY_SEL =
      '.pane-grip, .lume-block-copy, .lume-block-flash, .lume-autocomplete, .lume-ghost, [class*="context-menu"], [class*="ctx-menu"], ' +
      // Full DOM overlays (modals, palettes, search bar, pane drop zones):
      // the grid paints around these rects instead of yielding to xterm.
      ".settings-panel, .palette, .layouts-popup, .remote-slideover, .term-search, .pane-drop-zone, .usage-card, .ssh-lost-bar, .lume-toast, .ws-menu, .lume-hint";
    let lastRects = "";
    let overlayRaf = 0;
    const syncOverlayRects = () => {
      if (overlayRaf) return;
      overlayRaf = requestAnimationFrame(() => {
        overlayRaf = 0;
        const rects: number[][] = [];
        document.querySelectorAll<HTMLElement>(OVERLAY_SEL).forEach((el) => {
          const cs = getComputedStyle(el);
          if (
            cs.display === "none" ||
            cs.visibility === "hidden" ||
            parseFloat(cs.opacity) < 0.05
          )
            return;
          const r = el.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) {
            // Round the EDGES outward, not the size: a popup centred at a
            // fractional x (230.5) with floor(left) + ceil(width) stopped
            // half a pixel short, and the grid repainted its right/bottom
            // border. One extra pixel covers the anti-aliased edge too.
            const x0 = Math.floor(r.left) - 1;
            const y0 = Math.floor(r.top) - 1;
            const x1 = Math.ceil(r.right) + 1;
            const y1 = Math.ceil(r.bottom) + 1;
            rects.push([x0, y0, x1 - x0, y1 - y0]);
          }
        });
        const key = JSON.stringify(rects);
        if (key !== lastRects) {
          lastRects = key;
          invoke("native_grid_set_overlay_rects", { rects }).catch(() => {});
        }
      });
    };
    window.addEventListener("lume-overlay-sync", syncOverlayRects);
    window.addEventListener("resize", syncOverlayRects);
    document.addEventListener("mousedown", syncOverlayRects, true);
    document.addEventListener("mouseup", syncOverlayRects, true);
    // Every popup opens with an animation (slide / fade-in): a rect measured
    // on the opening frame is offset by the slide, and the grid painted over
    // the popup's bottom edge until the next mousemove or poll. Re-measure
    // once each animation or transition settles.
    document.addEventListener("animationend", syncOverlayRects, true);
    document.addEventListener("transitionend", syncOverlayRects, true);
    // Any popup that appears, disappears or moves (class/style change) shows
    // up as a DOM mutation, so there is no need to poll or to re-measure on
    // every mousemove. Mutations inside the terminal itself (xterm rows,
    // cursor blink) can't move an overlay: ignore them. Measurement is
    // throttled to one per frame by syncOverlayRects.
    const overlayObserver = new MutationObserver((muts) => {
      for (const m of muts) {
        const tgt = m.target instanceof Element ? m.target : m.target.parentElement;
        if (!tgt?.closest(".xterm")) {
          syncOverlayRects();
          return;
        }
      }
    });
    overlayObserver.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["class", "style", "hidden"],
    });
    syncOverlayRects();
    onCleanup(() => {
      overlayObserver.disconnect();
      window.removeEventListener("resize", syncOverlayRects);
      window.removeEventListener("lume-overlay-sync", syncOverlayRects);
      document.removeEventListener("mousedown", syncOverlayRects, true);
      document.removeEventListener("mouseup", syncOverlayRects, true);
      document.removeEventListener("animationend", syncOverlayRects, true);
      document.removeEventListener("transitionend", syncOverlayRects, true);
      if (overlayRaf) cancelAnimationFrame(overlayRaf);
    });
  }

}
