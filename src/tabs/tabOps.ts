// Tab lifecycle: open (empty, command, remote Lume), inline rename, close with
// the "a command is still running" confirmation.

import { createEffect, onCleanup } from "solid-js";
import { type RunningCommand } from "../CloseConfirm";
import { t } from "../i18n";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { leafIds, makeLeaf, removeLeaf, type LeafData } from "../panes";
import { type TabState } from "./types";
import { makeEmptyTab, allocTabId } from "./session";
import type { TabsStoreState } from "./store";
import type { UiState } from "./ui";
import type { LeafRegistryState } from "./leafRegistry";
export type TabOpsState = ReturnType<typeof useTabOps>;

export function useTabOps(ctx: TabsStoreState & UiState & LeafRegistryState) {
  const { activeId, activeTab, closeConfirm, editingTabId, editingTitle, forgetLeaf, setActiveId, setCloseConfirm, setEditingTabId, setEditingTitle, setTabCtxMenu, setTabs, tabCtxMenu, tabIndex, tabs } = ctx;
  /** Open a new tab whose freshly-spawned shell immediately runs `command`
   *  (written once the PTY exists, via the leaf's pendingInput). */
  const openCommandInNewTab = (title: string, command: string) => {
    const leaf = makeLeaf();
    // "\r" is the Enter key on every platform; a bare "\n" reaches
    // PowerShell (through ConPTY) as Ctrl+Enter, which inserts a line.
    leaf.pendingInput = command.replace(/[\r\n]+$/, "") + "\r";
    const tab: TabState = {
      id: allocTabId(),
      title,
      tree: { type: "leaf", leafId: leaf.id },
      leaves: { [leaf.id]: leaf },
      activeLeafId: leaf.id,
      lockTitle: true,
    };
    setTabs((prev) => [...prev, tab]);
    setActiveId(tab.id);
  };

  const addTab = () => {
    const tab = makeEmptyTab();
    setTabs((prev) => [...prev, tab]);
    setActiveId(tab.id);
  };

  // --- Lume ↔ Lume: a pane showing a terminal of another Lume ---

  const openRemoteLume = (url: string, title?: string) => {
    const leaf = makeLeaf();
    leaf.remote = { url };
    const tab: TabState = {
      id: allocTabId(),
      title: title || t("remoteClient.tabTitle"),
      tree: { type: "leaf", leafId: leaf.id },
      leaves: { [leaf.id]: leaf },
      activeLeafId: leaf.id,
      lockTitle: true,
    };
    setTabs((prev) => [...prev, tab]);
    setActiveId(tab.id);
  };

  const onRemoteLeafConnected = (
    tabId: number,
    leafId: number,
    info: { serverName: string; url: string }
  ) => {
    const tIdx = tabIndex(tabId);
    if (tIdx === -1 || !tabs[tIdx].leaves[leafId]) return;
    // Persist the address WITHOUT the one-time pairing secret.
    setTabs(tIdx, "leaves", leafId, "remote", { url: info.url, serverName: info.serverName });
    if (leafIds(tabs[tIdx].tree).length === 1) setTabs(tIdx, "title", info.serverName);
  };

  // --- Inline tab rename ---

  const startRename = (tabId: number) => {
    const tab = tabs.find((t) => t.id === tabId);
    if (!tab) return;
    setEditingTitle(tab.title);
    setEditingTabId(tabId);
  };

  const commitRename = () => {
    const id = editingTabId();
    if (id === null) return;
    const idx = tabIndex(id);
    const title = editingTitle().trim();
    if (idx !== -1 && title) {
      setTabs(idx, "title", title);
      // Manual rename wins: stop auto-renaming this tab from its cwd.
      setTabs(idx, "lockTitle", true);
    }
    setEditingTabId(null);
  };

  const cancelRename = () => setEditingTabId(null);

  // Raw close, no questions asked. Everything user-facing goes through the
  // guarded `closeTab` below.
  const closeTabNow = (id: number) => {
    const tab = tabs.find((t) => t.id === id);
    if (tab) {
      // Clean up callback registries for all leaves in this tab.
      for (const key of Object.keys(tab.leaves)) {
        const leafId = Number(key);
        forgetLeaf(leafId);
      }
    }
    if (tabs.length === 1) {
      // Closing the last terminal quits Lume, like a native terminal
      // (Ctrl+D / `exit` / the tab's × button all funnel here).
      getCurrentWindow().close();
      return;
    }
    const wasActive = activeId() === id;
    const remaining = tabs.filter((t) => t.id !== id);
    setTabs(remaining);
    if (wasActive) {
      setActiveId(remaining[remaining.length - 1].id);
    }
  };

  const closeLeafNow = (tabId: number, toClose: number) => {
    const tab = tabs.find((t) => t.id === tabId);
    if (!tab) return;
    const ids = leafIds(tab.tree);
    if (ids.length === 1) {
      // Only one pane → behave like closing the tab.
      closeTabNow(tab.id);
      return;
    }
    const tIdx = tabIndex(tab.id);
    const newTree = removeLeaf(tab.tree, toClose);
    if (!newTree) return;

    const remaining: Record<number, LeafData> = {};
    for (const key of Object.keys(tab.leaves)) {
      const lid = Number(key);
      if (lid !== toClose) remaining[lid] = tab.leaves[lid];
    }
    setTabs(tIdx, "tree", newTree);
    setTabs(tIdx, "leaves", remaining);
    if (tab.activeLeafId === toClose) {
      const newIds = leafIds(newTree);
      setTabs(tIdx, "activeLeafId", newIds[0]);
    }
    forgetLeaf(toClose);
  };

  // --- Close confirmation when a command is still running ---
  // Killing a pane kills its PTY, and the shell's children with it: an
  // interrupted build/deploy/ssh would vanish without a word. A pane counts as
  // busy when its last block is still `running` — set by OSC 133;C, cleared by
  // 133;D. Shells without shell integration never report it, so for them
  // closing stays as silent as before (nothing to detect with).
  const runningInLeaf = (
    tab: TabState,
    leafId: number
  ): RunningCommand | null => {
    const leaf = tab.leaves[leafId];
    if (!leaf) return null;
    const last = leaf.blocks[leaf.blocks.length - 1];
    if (!last || last.status !== "running") return null;
    return { leafId, command: last.command, startedAt: last.startedAt };
  };

  const closeTab = (id: number) => {
    const tab = tabs.find((t) => t.id === id);
    if (!tab) return;
    const busy = leafIds(tab.tree)
      .map((lid) => runningInLeaf(tab, lid))
      .filter((c): c is RunningCommand => c !== null);
    if (busy.length > 0) {
      setCloseConfirm({
        kind: "tab",
        tabId: id,
        leafId: null,
        commands: busy,
      });
      return;
    }
    closeTabNow(id);
  };

  const closeLeaf = (tabId: number, toClose: number) => {
    const tab = tabs.find((t) => t.id === tabId);
    if (!tab) return;
    const busy = runningInLeaf(tab, toClose);
    if (busy) {
      setCloseConfirm({
        // Last pane of the tab → this really closes the tab, say so.
        kind: leafIds(tab.tree).length === 1 ? "tab" : "pane",
        tabId,
        leafId: toClose,
        commands: [busy],
      });
      return;
    }
    closeLeafNow(tabId, toClose);
  };

  const confirmClose = () => {
    const target = closeConfirm();
    setCloseConfirm(null);
    if (!target) return;
    // The command may have finished — or the shell exited — while we asked.
    const tab = tabs.find((t) => t.id === target.tabId);
    if (!tab) return;
    if (target.leafId === null) closeTabNow(target.tabId);
    else if (tab.leaves[target.leafId]) closeLeafNow(target.tabId, target.leafId);
  };

  const closeActivePane = () => {
    const tab = activeTab();
    if (!tab) return;
    closeLeaf(tab.id, tab.activeLeafId);
  };

  const closePaneById = (leafId: number) => {
    // Find the tab containing this leaf.
    for (let i = 0; i < tabs.length; i++) {
      if (!tabs[i].leaves[leafId]) continue;
      const tab = tabs[i];
      setActiveId(tab.id);
      setTabs(i, "activeLeafId", leafId);
      closeActivePane();
      return;
    }
  };

  // Dismiss the tab context menu on click outside / escape.
  createEffect(() => {
    if (!tabCtxMenu()) return;
    const onAnyClick = (e: MouseEvent) => {
      const t = e.target as HTMLElement;
      if (!t.closest(".tab-context-menu")) setTabCtxMenu(null);
    };
    // Capture phase — see the pane menu above: the terminal swallows Escape.
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        e.preventDefault();
        setTabCtxMenu(null);
      }
    };
    window.addEventListener("mousedown", onAnyClick);
    window.addEventListener("keydown", onKey, true);
    onCleanup(() => {
      window.removeEventListener("mousedown", onAnyClick);
      window.removeEventListener("keydown", onKey, true);
    });
  });

  return { openCommandInNewTab, addTab, openRemoteLume, onRemoteLeafConnected, startRename, commitRename, cancelRename, closeLeafNow, closeTab, confirmClose, closeActivePane, closePaneById };
}
