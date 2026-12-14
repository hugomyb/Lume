// Per-pane callbacks registered by each Terminal on mount (focus, scroll,
// refresh, selection, paste, search), and what depends on them directly.

import { createEffect } from "solid-js";
import { loadCustomFonts } from "../fonts";
import type { TabsStoreState } from "./store";
export type LeafRegistryState = ReturnType<typeof useLeafRegistry>;

export function useLeafRegistry(ctx: TabsStoreState) {
  const { activeId, activeLeaf, tabs } = ctx;
  // Per-leaf focus/scroll/refresh callbacks, registered by each Terminal on mount.
  const leafFocusFns = new Map<number, () => void>();
  const leafSelectionFns = new Map<number, () => string>();
  const leafPasteFns = new Map<number, (text: string) => void>();
  const leafAltScreenFns = new Map<number, () => boolean>();
  const leafSearchFns = new Map<number, () => void>();
  const leafQuickSelectFns = new Map<number, () => void>();

  const leafScrollFns = new Map<
    number,
    (startMarkerId: number, endMarkerIdHint: number | null) => void
  >();
  const leafRefreshFns = new Map<number, () => void>();

  /** Drop every callback registered for a pane that no longer exists. */
  const forgetLeaf = (leafId: number) => {
    leafFocusFns.delete(leafId);
    leafScrollFns.delete(leafId);
    leafRefreshFns.delete(leafId);
    leafSelectionFns.delete(leafId);
    leafPasteFns.delete(leafId);
    leafAltScreenFns.delete(leafId);
    leafSearchFns.delete(leafId);
    leafQuickSelectFns.delete(leafId);
  };

  // Register imported custom fonts at startup so a saved custom `fontFamily`
  // renders; re-fit terminals once they're available (font metrics change).
  loadCustomFonts()
    .then((fams) => {
      if (!fams.length) return;
      requestAnimationFrame(() => {
        for (const fn of leafRefreshFns.values()) fn();
      });
    })
    .catch(() => {});

  const focusActiveTerminal = () => {
    const leaf = activeLeaf();
    if (!leaf) return;
    leafFocusFns.get(leaf.id)?.();
  };

  // When the active tab changes, force every leaf in the now-visible tab to
  // refit + refresh. xterm's WebGL canvas doesn't paint while display:none, so
  // without an explicit refresh the panes stay blank until the user clicks
  // them (which triggers our focus/active effect).
  createEffect(() => {
    const id = activeId();
    requestAnimationFrame(() => {
      const tab = tabs.find((t) => t.id === id);
      if (!tab) return;
      for (const key of Object.keys(tab.leaves)) {
        const leafId = Number(key);
        leafRefreshFns.get(leafId)?.();
      }
    });
  });

  return { leafFocusFns, leafSelectionFns, leafPasteFns, leafAltScreenFns, leafSearchFns, leafQuickSelectFns, leafScrollFns, leafRefreshFns, forgetLeaf, focusActiveTerminal };
}
