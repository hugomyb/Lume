// Pure UI state of the Tabs shell: dialogs, menus, drag state, panel/file-tree
// sizes (persisted in localStorage), the toast, the tab-strip scroll hints.

import { createEffect, createSignal, onCleanup, onMount } from "solid-js";
import { type Workspace } from "../workspaces";
import { type CloseConfirmTarget } from "../CloseConfirm";
import { type ActionId } from "../keybindings";
import { everOpened } from "./util";
import type { TabsStoreState } from "./store";
export type UiState = ReturnType<typeof useUiState>;

export function useUiState(ctx: TabsStoreState) {
  const { tabs } = ctx;
  const [settingsOpen, setSettingsOpen] = createSignal(false);
  // Action currently being rebound in Settings (waiting for a key combo).
  const [recordingAction, setRecordingAction] = createSignal<ActionId | null>(
    null
  );

  const [panelVisible, setPanelVisible] = createSignal(
    localStorage.getItem("lume.panelVisible") !== "0"
  );
  createEffect(() => {
    try {
      localStorage.setItem("lume.panelVisible", panelVisible() ? "1" : "0");
    } catch {}
  });
  // Left file-tree sidebar (shows the active pane's cwd tree).
  const [fileTreeVisible, setFileTreeVisible] = createSignal(
    localStorage.getItem("lume.fileTreeVisible") === "1"
  );
  createEffect(() => {
    try {
      localStorage.setItem(
        "lume.fileTreeVisible",
        fileTreeVisible() ? "1" : "0"
      );
    } catch {}
  });
  const ftWidthRaw = Number(localStorage.getItem("lume.fileTreeWidth"));
  const [fileTreeWidth, setFileTreeWidth] = createSignal(
    Number.isFinite(ftWidthRaw) && ftWidthRaw >= 180 ? ftWidthRaw : 240
  );
  createEffect(() => {
    const w = fileTreeWidth();
    try {
      if (w) localStorage.setItem("lume.fileTreeWidth", String(w));
    } catch {}
  });
  const [paletteOpen, setPaletteOpen] = createSignal(false);
  /** Prefix the palette opens with: "" actions, "!" history, "?" AI. */
  const [paletteInitial, setPaletteInitial] = createSignal("");
  const openPalette = (prefix = "") => {
    setPaletteInitial(prefix);
    setPaletteOpen(true);
  };
  /** Workflow to open directly in the workflows palette (from the palette). */
  const [workflowPreselect, setWorkflowPreselect] = createSignal<string | null>(null);

  const [workflowsOpen, setWorkflowsOpen] = createSignal(false);
  const [sshOpen, setSshOpen] = createSignal(false);
  const [blockNavMode, setBlockNavMode] = createSignal(false);
  // True once any OSC 133 block event has been seen (this session or a past
  // one, persisted). Confirms shell integration works → the blocks panel drops
  // its setup instructions for a neutral empty state.
  const [oscSeen, setOscSeen] = createSignal(
    localStorage.getItem("lume.osc133Seen") === "1"
  );
  const markOscSeen = () => {
    if (oscSeen()) return;
    setOscSeen(true);
    try {
      localStorage.setItem("lume.osc133Seen", "1");
    } catch {}
  };
  const [searchOpen, setSearchOpen] = createSignal(false);
  const [searchQuery, setSearchQuery] = createSignal("");
  const [tabCtxMenu, setTabCtxMenu] = createSignal<
    { x: number; y: number; tabId: number } | null
  >(null);
  /** Set while the user is dragging a tab. Pane components use this to show
   *  a transparent drop-catcher overlay above their xterm so the drop event
   *  isn't swallowed by xterm's own handlers. */
  const [draggingTabId, setDraggingTabId] = createSignal<number | null>(null);

  // Tab strip horizontal scroll state → drives the left/right "hidden tabs"
  // chevron indicators (the native scrollbar is hidden as it overlaps tabs).
  let tabListRef: HTMLDivElement | undefined;
  const [tabScroll, setTabScroll] = createSignal({ left: false, right: false });
  const updateTabScroll = () => {
    const el = tabListRef;
    if (!el) return;
    const left = el.scrollLeft > 1;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    const cur = tabScroll();
    if (cur.left !== left || cur.right !== right) setTabScroll({ left, right });
  };
  const scrollTabs = (dir: -1 | 1) =>
    tabListRef?.scrollBy({ left: dir * 220, behavior: "smooth" });
  // Recompute indicators when the tab set changes (rAF so layout has settled).
  createEffect(() => {
    tabs.length;
    requestAnimationFrame(updateTabScroll);
  });
  onMount(() => {
    const onResize = () => updateTabScroll();
    window.addEventListener("resize", onResize);
    onCleanup(() => window.removeEventListener("resize", onResize));
    requestAnimationFrame(updateTabScroll);
  });

  const bindTabList = (el: HTMLDivElement) => {
    tabListRef = el;
  };
  const wheelTabList = (deltaY: number) => {
    if (deltaY !== 0 && tabListRef) tabListRef.scrollLeft += deltaY;
  };

  /** Set while the user is dragging a pane grip. Drives the swap-target
   *  overlay on every other pane in the same tab. */
  const [draggingPaneLeafId, setDraggingPaneLeafId] = createSignal<
    number | null
  >(null);
  /** Hover state during a tab-on-tab reorder drag: which tab we're over and
   *  whether the cursor is on the left or right half. Drives the insertion
   *  indicator and the final drop index. */
  const [reorderHover, setReorderHover] = createSignal<
    { idx: number; side: "before" | "after" } | null
  >(null);
  const [paneCtxMenu, setPaneCtxMenu] = createSignal<
    { x: number; y: number; leafId: number } | null
  >(null);
  /** Tab being renamed inline (double-click), with its draft title. */
  const [editingTabId, setEditingTabId] = createSignal<number | null>(null);
  const [editingTitle, setEditingTitle] = createSignal("");
  const [layoutsOpen, setLayoutsOpen] = createSignal(false);
  /** Workspaces dropdown (▾ next to the tab bar's +), anchored to its button. */
  const [wsMenuAnchor, setWsMenuAnchor] = createSignal<DOMRect | null>(null);
  const wsMenuOpen = () => wsMenuAnchor() !== null;

  const [toast, setToast] = createSignal<string | null>(null);
  let toastTimer: ReturnType<typeof setTimeout> | null = null;
  const flashToast = (msg: string) => {
    setToast(msg);
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => setToast(null), 2200);
  };

  const initialWidth = (() => {
    const raw = Number(localStorage.getItem("lume.panelWidth"));
    return Number.isFinite(raw) && raw >= 240 && raw <= 900 ? raw : 360;
  })();
  const [panelWidth, setPanelWidth] = createSignal(initialWidth);
  let widthSaveTimer: ReturnType<typeof setTimeout> | null = null;
  createEffect(() => {
    const w = panelWidth();
    if (widthSaveTimer) clearTimeout(widthSaveTimer);
    widthSaveTimer = setTimeout(() => {
      localStorage.setItem("lume.panelWidth", String(w));
      widthSaveTimer = null;
    }, 250);
  });

  const workflowsSeen = everOpened(workflowsOpen);
  const settingsSeen = everOpened(settingsOpen);
  const sshSeen = everOpened(sshOpen);

  // Pending "a command is still running" confirmation, null when none is up.
  const [closeConfirm, setCloseConfirm] =
    createSignal<CloseConfirmTarget | null>(null);

  // Remote-control dialog (opened from the pane context menu, not Settings).
  const [remoteDialogOpen, setRemoteDialogOpen] = createSignal(false);
  const remoteDialogSeen = everOpened(remoteDialogOpen);

  /** Default "open" of a workspace, per the settings: run its commands,
   *  ask first, or never run them. */
  const [wsConfirm, setWsConfirm] = createSignal<Workspace | null>(null);

  return { settingsOpen, setSettingsOpen, recordingAction, setRecordingAction, panelVisible, setPanelVisible, fileTreeVisible, setFileTreeVisible, fileTreeWidth, setFileTreeWidth, paletteOpen, setPaletteOpen, paletteInitial, openPalette, workflowPreselect, setWorkflowPreselect, workflowsOpen, setWorkflowsOpen, sshOpen, setSshOpen, blockNavMode, setBlockNavMode, oscSeen, markOscSeen, searchOpen, setSearchOpen, searchQuery, setSearchQuery, tabCtxMenu, setTabCtxMenu, draggingTabId, setDraggingTabId, tabScroll, updateTabScroll, scrollTabs, bindTabList, wheelTabList, draggingPaneLeafId, setDraggingPaneLeafId, reorderHover, setReorderHover, paneCtxMenu, setPaneCtxMenu, editingTabId, setEditingTabId, editingTitle, setEditingTitle, layoutsOpen, setLayoutsOpen, wsMenuAnchor, setWsMenuAnchor, wsMenuOpen, toast, flashToast, panelWidth, setPanelWidth, workflowsSeen, settingsSeen, sshSeen, closeConfirm, setCloseConfirm, remoteDialogOpen, setRemoteDialogOpen, remoteDialogSeen, wsConfirm, setWsConfirm };
}
