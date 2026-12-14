// Pane operations inside a tab: split, layouts, cyclic focus, resize, drag &
// drop (swap / move / tab-on-leaf), tab reorder, clipboard, popup dismissal.

import { createEffect, onCleanup } from "solid-js";
import { stripAnsi } from "../blocks";
import { invoke } from "@tauri-apps/api/core";
import { copyText, pasteText } from "../clipboard";
import { leafIds, makeLeaf, makeSplit, removeLeaf, setSplitRatio, splitAt, type LeafData, type TreeNode } from "../panes";
import { MAX_PANES_PER_TAB, type LayoutKind } from "./types";
import type { TabsStoreState } from "./store";
import type { UiState } from "./ui";
import type { LeafRegistryState } from "./leafRegistry";
export type PaneOpsState = ReturnType<typeof usePaneOps>;

export function usePaneOps(ctx: TabsStoreState & UiState & LeafRegistryState) {
  const { activeLeaf, activeTab, canSplitTab, flashToast, forgetLeaf, layoutsOpen, leafFocusFns, leafPasteFns, leafRefreshFns, leafSelectionFns, paneCtxMenu, setActiveId, setLayoutsOpen, setPaneCtxMenu, setTabs, tabIndex, tabs } = ctx;
  const ptyWriteText = (ptyId: number, text: string) => {
    const bytes = new TextEncoder().encode(text);
    let bin = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode(
        ...bytes.subarray(i, Math.min(i + chunk, bytes.length))
      );
    }
    invoke("pty_write", { id: ptyId, dataB64: btoa(bin) }).catch(console.error);
  };

  // --- Pane operations ---

  const focusLeaf = (leafId: number) => {
    const tab = activeTab();
    if (!tab) return;
    const tIdx = tabIndex(tab.id);
    if (tIdx === -1) return;
    setTabs(tIdx, "activeLeafId", leafId);
    leafFocusFns.get(leafId)?.();
  };

  const splitActivePane = (direction: "row" | "column") => {
    const tab = activeTab();
    if (!tab) return;
    if (!canSplitTab(tab.id)) {
      flashToast(`Max ${MAX_PANES_PER_TAB} panes par tab`);
      return;
    }
    const tIdx = tabIndex(tab.id);
    const newLeaf = makeLeaf();
    const newTree = splitAt(
      tab.tree,
      tab.activeLeafId,
      direction,
      newLeaf.id
    );
    setTabs(tIdx, "tree", newTree);
    setTabs(tIdx, "leaves", newLeaf.id, newLeaf);
    setTabs(tIdx, "activeLeafId", newLeaf.id);
  };

  const applyLayout = (kind: LayoutKind) => {
    const tab = activeTab();
    if (!tab) return;
    const tIdx = tabIndex(tab.id);
    if (tIdx === -1) return;

    // The active leaf is reused as the first slot. With the top-level
    // Terminal pool, its xterm + PTY survive the tree restructure
    // automatically — the PortableTerminal stays mounted and its DOM moves
    // into the new card via createEffect.
    const keeperId = tab.activeLeafId;
    const keeper = tab.leaves[keeperId];
    if (!keeper) return;

    const newLeaves: Record<number, LeafData> = { [keeperId]: keeper };
    const keeperRef: TreeNode = { type: "leaf", leafId: keeperId };
    const mkLeaf = () => {
      const l = makeLeaf();
      newLeaves[l.id] = l;
      return { type: "leaf" as const, leafId: l.id };
    };

    let newTree: TreeNode;
    switch (kind) {
      case "single":
        newTree = keeperRef;
        break;
      case "sideBySide":
        newTree = makeSplit("row", keeperRef, mkLeaf());
        break;
      case "stacked":
        newTree = makeSplit("column", keeperRef, mkLeaf());
        break;
      case "grid2x2": {
        const top = makeSplit("row", keeperRef, mkLeaf());
        const bot = makeSplit("row", mkLeaf(), mkLeaf());
        newTree = makeSplit("column", top, bot);
        break;
      }
      case "mainPlusSide": {
        // Main at ~66%, side (column with 2 stacked) at ~34%.
        const side = makeSplit("column", mkLeaf(), mkLeaf(), 0.5);
        newTree = makeSplit("row", keeperRef, side, 0.66);
        break;
      }
      case "tripleColumn": {
        // Three equal columns: outer split 1/3, inner split 0.5.
        const right = makeSplit("row", mkLeaf(), mkLeaf(), 0.5);
        newTree = makeSplit("row", keeperRef, right, 1 / 3);
        break;
      }
    }

    // Cleanup callback maps for the leaves we're dropping (everything except
    // the keeper).
    for (const key of Object.keys(tab.leaves)) {
      const oldId = Number(key);
      if (oldId === keeperId) continue;
      forgetLeaf(oldId);
    }

    setTabs(tIdx, "tree", newTree);
    setTabs(tIdx, "leaves", newLeaves);
    setTabs(tIdx, "activeLeafId", keeperId);
  };

  const copyFromPane = async (leafId: number) => {
    const text = leafSelectionFns.get(leafId)?.() ?? "";
    if (!text) return;
    await copyText(text);
  };

  const copyActiveSelection = () => {
    const leaf = activeLeaf();
    if (leaf) copyFromPane(leaf.id);
  };

  /** Whether the block at this marker has a command worth a copy button. */
  const canCopyMarker = (leafId: number, markerId: number): boolean => {
    const tab = tabs.find((t) => t.leaves[leafId]);
    const block = tab?.leaves[leafId].blocks.find((b) => b.markerId === markerId);
    return !!block?.command && block.command.trim() !== "";
  };

  /** Copy a block's command + output (clicked via the in-terminal overlay). */
  const copyBlockByMarker = async (leafId: number, markerId: number) => {
    const tab = tabs.find((t) => t.leaves[leafId]);
    if (!tab) return;
    const block = tab.leaves[leafId].blocks.find((b) => b.markerId === markerId);
    if (!block) return;
    const parts: string[] = [];
    if (block.command) parts.push(stripAnsi(block.command).trimEnd());
    if (block.output) parts.push(stripAnsi(block.output).trimEnd());
    const text = parts.join("\n");
    if (!text) return;
    await copyText(text);
  };

  const pasteIntoPane = async (leafId: number) => {
    const tab = tabs.find((t) => t.leaves[leafId]);
    if (!tab) return;
    const leaf = tab.leaves[leafId];
    if (leaf.ptyId === null) return;
    const text = await pasteText();
    if (!text) return;
    // Route through xterm's paste so the text gets proper terminal semantics:
    // \n → \r conversion and bracketed-paste wrapping when the app enabled it.
    // Writing the clipboard raw to the PTY loses multi-line pastes (bare LFs
    // are ignored by most raw-mode apps).
    const paste = leafPasteFns.get(leafId);
    if (paste) {
      paste(text);
      return;
    }
    ptyWriteText(leaf.ptyId, text.replace(/\r?\n/g, "\r"));
  };

  // Dismiss pane context menu on click outside / escape.
  createEffect(() => {
    if (!paneCtxMenu()) return;
    const onAnyClick = (e: MouseEvent) => {
      const t = e.target as HTMLElement;
      if (!t.closest(".pane-context-menu")) setPaneCtxMenu(null);
    };
    // Capture phase: the terminal's own key handler forwards Escape to the
    // PTY and stops propagation, so a bubble-phase listener never sees it and
    // the menu stayed open.
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        e.preventDefault();
        setPaneCtxMenu(null);
      }
    };
    window.addEventListener("mousedown", onAnyClick);
    window.addEventListener("keydown", onKey, true);
    onCleanup(() => {
      window.removeEventListener("mousedown", onAnyClick);
      window.removeEventListener("keydown", onKey, true);
    });
  });

  // Dismiss layouts popup on click outside.
  createEffect(() => {
    if (!layoutsOpen()) return;
    const onAnyClick = (e: MouseEvent) => {
      const t = e.target as HTMLElement;
      if (!t.closest(".layouts-popup") && !t.closest(".layouts-toggle")) {
        setLayoutsOpen(false);
      }
    };
    window.addEventListener("mousedown", onAnyClick);
    onCleanup(() => {
      window.removeEventListener("mousedown", onAnyClick);
    });
  });

  // Cyclic pane navigation: any arrow steps through panes in tree order and
  // wraps around. Right/Down go forward, Left/Up backward — so you can hop
  // through every pane with a single arrow, even ones that are below/above.
  const navigatePane = (direction: "left" | "right" | "up" | "down") => {
    const tab = activeTab();
    if (!tab) return;
    const ids = leafIds(tab.tree);
    if (ids.length < 2) return;
    const idx = ids.indexOf(tab.activeLeafId);
    if (idx === -1) return;
    const forward = direction === "right" || direction === "down";
    const next = forward
      ? (idx + 1) % ids.length
      : (idx - 1 + ids.length) % ids.length;
    focusLeaf(ids[next]);
  };

  const resizeSplit = (splitId: number, ratio: number) => {
    const tab = activeTab();
    if (!tab) return;
    const tIdx = tabIndex(tab.id);
    if (tIdx === -1) return;
    setTabs(tIdx, "tree", setSplitRatio(tab.tree, splitId, ratio));
  };

  /** Split a specific tab (not necessarily the active one — useful from the
   *  tab context menu). The new pane is appended next to the tab's currently
   *  active leaf. */
  const splitTab = (tabId: number, direction: "row" | "column") => {
    const tIdx = tabIndex(tabId);
    if (tIdx === -1) return;
    if (!canSplitTab(tabId)) {
      flashToast(`Max ${MAX_PANES_PER_TAB} panes par tab`);
      return;
    }
    const tab = tabs[tIdx];
    setActiveId(tabId);
    const newLeaf = makeLeaf();
    const newTree = splitAt(tab.tree, tab.activeLeafId, direction, newLeaf.id);
    setTabs(tIdx, "tree", newTree);
    setTabs(tIdx, "leaves", newLeaf.id, newLeaf);
    setTabs(tIdx, "activeLeafId", newLeaf.id);
  };

  /** Drop a tab onto a leaf: split the destination leaf in the given
   *  direction with a fresh empty pane on the chosen side. We don't move the
   *  source tab's content — preserving its shell state. The destination gets
   *  a new shell next to the existing pane. */
  const handleTabDropOnLeaf = (
    destLeafId: number,
    _fromTabId: number,
    direction: "row" | "column",
    side: "before" | "after"
  ) => {
    // Find which tab contains the destination leaf.
    let destTabIdx = -1;
    for (let i = 0; i < tabs.length; i++) {
      if (tabs[i].leaves[destLeafId]) {
        destTabIdx = i;
        break;
      }
    }
    if (destTabIdx === -1) return;
    if (!canSplitTab(tabs[destTabIdx].id)) {
      flashToast(`Max ${MAX_PANES_PER_TAB} panes par tab`);
      return;
    }
    setActiveId(tabs[destTabIdx].id);
    const newLeaf = makeLeaf();
    // splitAt always puts the new leaf on the "after" side. If the user wants
    // the new pane on the "before" side we patch the tree afterwards by
    // swapping the children of the created split.
    let newTree = splitAt(
      tabs[destTabIdx].tree,
      destLeafId,
      direction,
      newLeaf.id
    );
    if (side === "before") {
      newTree = swapSplitChildrenContaining(newTree, newLeaf.id);
    }
    setTabs(destTabIdx, "tree", newTree);
    setTabs(destTabIdx, "leaves", newLeaf.id, newLeaf);
    setTabs(destTabIdx, "activeLeafId", newLeaf.id);
  };

  /** Swap two leaves' positions in the tree. Tree references swap; the
   *  leaves Record and PortableTerminal instances stay put, so xterm state +
   *  PTYs are preserved. LeafView's sync() picks up the new leafId at each
   *  position and re-registers the placeholder. */
  function swapLeavesInTree(
    node: TreeNode,
    a: number,
    b: number
  ): TreeNode {
    if (node.type === "leaf") {
      if (node.leafId === a) return { ...node, leafId: b };
      if (node.leafId === b) return { ...node, leafId: a };
      return node;
    }
    return {
      ...node,
      children: [
        swapLeavesInTree(node.children[0], a, b),
        swapLeavesInTree(node.children[1], a, b),
      ] as [TreeNode, TreeNode],
    };
  }

  const handlePaneSwap = (fromLeafId: number, toLeafId: number) => {
    if (fromLeafId === toLeafId) return;
    let tabIdx = -1;
    for (let i = 0; i < tabs.length; i++) {
      if (tabs[i].leaves[fromLeafId] && tabs[i].leaves[toLeafId]) {
        tabIdx = i;
        break;
      }
    }
    if (tabIdx === -1) return;
    const tree = swapLeavesInTree(tabs[tabIdx].tree, fromLeafId, toLeafId);
    setTabs(tabIdx, "tree", tree);
  };

  /** Move a dragged pane to an edge of the target leaf: pull it out of its
   *  current spot and re-insert it as a fresh split sibling of the target on
   *  the chosen side. Both leaves stay in the `leaves` Record and their
   *  PortableTerminal instances are untouched, so xterm + PTY survive — only
   *  the tree (and thus the CSS-positioned cards) restructures. */
  const handlePaneMove = (
    fromLeafId: number,
    toLeafId: number,
    direction: "row" | "column",
    side: "before" | "after"
  ) => {
    if (fromLeafId === toLeafId) return;
    let tabIdx = -1;
    for (let i = 0; i < tabs.length; i++) {
      if (tabs[i].leaves[fromLeafId] && tabs[i].leaves[toLeafId]) {
        tabIdx = i;
        break;
      }
    }
    if (tabIdx === -1) return;
    // 1. Detach the dragged leaf (its sibling is promoted in its place).
    const without = removeLeaf(tabs[tabIdx].tree, fromLeafId);
    if (!without) return;
    // 2. Split the target, re-using the existing dragged leaf as the new child.
    //    splitAt always appends on the "after" side; flip for "before".
    let newTree = splitAt(without, toLeafId, direction, fromLeafId);
    if (side === "before") {
      newTree = swapSplitChildrenContaining(newTree, fromLeafId);
    }
    setTabs(tabIdx, "tree", newTree);
    setTabs(tabIdx, "activeLeafId", fromLeafId);
  };

  /** Walk the tree and swap children of the split that *directly* contains
   *  the given leafId as one of its leaf children. */
  function swapSplitChildrenContaining(node: TreeNode, leafId: number): TreeNode {
    if (node.type === "leaf") return node;
    const [a, b] = node.children;
    const directlyContains =
      (a.type === "leaf" && a.leafId === leafId) ||
      (b.type === "leaf" && b.leafId === leafId);
    if (directlyContains) {
      return { ...node, children: [b, a] };
    }
    return {
      ...node,
      children: [
        swapSplitChildrenContaining(a, leafId),
        swapSplitChildrenContaining(b, leafId),
      ] as [TreeNode, TreeNode],
    };
  }

  /** Reorder a tab. `overIdx` is the index of the tab the cursor was over,
   *  `side` indicates whether to drop before or after it. */
  const reorderTabs = (
    fromId: number,
    overIdx: number,
    side: "before" | "after"
  ) => {
    const fromIdx = tabIndex(fromId);
    if (fromIdx === -1) return;
    const intended = side === "after" ? overIdx + 1 : overIdx;
    // If the dragged tab was before the drop position, removing it shifts the
    // target index left by 1.
    const target = fromIdx < intended ? intended - 1 : intended;
    if (target === fromIdx) return;
    const next = [...tabs];
    const [moved] = next.splice(fromIdx, 1);
    next.splice(Math.max(0, Math.min(next.length, target)), 0, moved);
    setTabs(next);
    // Solid's For moves DOM nodes to their new positions; xterm's WebGL
    // canvas can lose its painted content during the detach/reattach. Force
    // a refit + refresh on the active tab so it repaints immediately instead
    // of waiting for the next user interaction.
    const active = activeTab();
    if (active) {
      requestAnimationFrame(() => {
        for (const key of Object.keys(active.leaves)) {
          leafRefreshFns.get(Number(key))?.();
        }
      });
    }
  };

  return { ptyWriteText, focusLeaf, splitActivePane, applyLayout, copyFromPane, copyActiveSelection, canCopyMarker, copyBlockByMarker, pasteIntoPane, navigatePane, resizeSplit, splitTab, handleTabDropOnLeaf, handlePaneSwap, handlePaneMove, reorderTabs };
}
