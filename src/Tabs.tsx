import { For, lazy, Show } from "solid-js";
import BlocksPanel from "./BlocksPanel";
import PaneNode from "./PaneNode";
import PortableTerminal from "./PortableTerminal";
import Palette from "./Palette";
import { wsCommands } from "./workspaces";
import { copyText } from "./clipboard";
import UsagePill, { UsageCard } from "./UsagePill";
import { remoteNewPairing, remoteRevokeDevice } from "./remote";
import FileTree from "./FileTree";
import CloseConfirm from "./CloseConfirm";
import WorkspaceMenu from "./WorkspaceMenu";
import UpdateBanner from "./UpdateBanner";
import { t } from "./i18n";
import { IconBlocks, IconWorkspace, IconChevronDown, IconChevronLeft, IconChevronRight, IconClipboard, IconCopy, IconFolder, IconLayouts, IconPencil, IconPlus, IconRemote, IconSettings, IconSmartphone, IconSplitH, IconSplitV, IconSsh, IconWorkflow, IconX } from "./icons";
import { leafIds } from "./panes";
import { userHome, hasCommand } from "./tabs/util";
import { useConfigState } from "./tabs/configState";
import { useTabsStore } from "./tabs/store";
import { useUiState } from "./tabs/ui";
import { useLeafRegistry } from "./tabs/leafRegistry";
import { useCommandNotifications } from "./tabs/notifications";
import { useBlockAi } from "./tabs/blockAi";
import { useRemoteControl } from "./tabs/remoteControl";
import { useTabOps } from "./tabs/tabOps";
import { usePaneOps } from "./tabs/paneOps";
import { useBlocks } from "./tabs/blocks";
import { useWorkspaces } from "./tabs/workspaces";
import { usePalette } from "./tabs/palette";
import { useKeyboard } from "./tabs/keyboard";
import { useSessionPersistence } from "./tabs/sessionPersist";
import { useOverlaySync } from "./tabs/overlaySync";
const Settings = lazy(() => import("./Settings"));
const WorkflowsPalette = lazy(() => import("./WorkflowsPalette"));
const SshPalette = lazy(() => import("./SshPalette"));
const RemoteDialog = lazy(() => import("./RemoteDialog"));

export default function Tabs() {
  const s0 = useConfigState();
  const s1 = useTabsStore();
  const s2 = useUiState(s1);
  const s3 = useLeafRegistry(s1);
  const s4 = useCommandNotifications(s0);
  const s5 = useBlockAi({ ...s0, ...s1 });
  const s6 = useRemoteControl({ ...s0, ...s1, ...s2 });
  const s7 = useTabOps({ ...s1, ...s2, ...s3 });
  const s8 = usePaneOps({ ...s1, ...s2, ...s3 });
  const s9 = useBlocks({ ...s0, ...s1, ...s2, ...s3, ...s4, ...s5 });
  const s10 = useWorkspaces({ ...s0, ...s1, ...s2, ...s7 });
  const s11 = usePalette({ ...s0, ...s1, ...s2, ...s3, ...s5, ...s6, ...s7, ...s8, ...s10 });
  const s12 = useKeyboard({ ...s0, ...s1, ...s2, ...s3, ...s7, ...s8, ...s9, ...s10 });
  useSessionPersistence({ ...s0, ...s1 });
  useOverlaySync(s2);
  const { config, configReady, persistConfig, setConfig } = s0;
  const { activeLeaf, activeTab, isActiveTabId, setActiveId, setTabs, tabIndex, tabs } = s1;
  const { bindTabList, blockNavMode, closeConfirm, draggingPaneLeafId, draggingTabId, editingTabId, editingTitle, fileTreeVisible, fileTreeWidth, flashToast, layoutsOpen, oscSeen, paletteInitial, paletteOpen, paneCtxMenu, panelVisible, panelWidth, recordingAction, remoteDialogOpen, remoteDialogSeen, reorderHover, scrollTabs, searchOpen, searchQuery, setBlockNavMode, setCloseConfirm, setDraggingPaneLeafId, setDraggingTabId, setEditingTitle, setFileTreeVisible, setFileTreeWidth, setLayoutsOpen, setPaletteOpen, setPaneCtxMenu, setPanelVisible, setPanelWidth, setRecordingAction, setRemoteDialogOpen, setReorderHover, setSearchQuery, setSettingsOpen, setSshOpen, setTabCtxMenu, setWorkflowPreselect, setWorkflowsOpen, setWsConfirm, setWsMenuAnchor, settingsOpen, settingsSeen, sshOpen, sshSeen, tabCtxMenu, tabScroll, toast, updateTabScroll, wheelTabList, workflowPreselect, workflowsOpen, workflowsSeen, wsConfirm, wsMenuAnchor, wsMenuOpen } = s2;
  const { focusActiveTerminal, leafAltScreenFns, leafFocusFns, leafPasteFns, leafQuickSelectFns, leafRefreshFns, leafScrollFns, leafSearchFns, leafSelectionFns } = s3;
  const { ai, aiContext, aiProviderLabel, cancelBlockAi, explainBlock, followUpBlock, setAiContext } = s5;
  const { enableTunnel, remoteInfo, remoteInstalling, setRemoteInfo, startRemoteControl, stopRemoteControl } = s6;
  const { addTab, cancelRename, closeLeafNow, closePaneById, closeTab, commitRename, confirmClose, onRemoteLeafConnected, startRename } = s7;
  const { applyLayout, canCopyMarker, copyBlockByMarker, copyFromPane, focusLeaf, handlePaneMove, handlePaneSwap, handleTabDropOnLeaf, pasteIntoPane, ptyWriteText, reorderTabs, resizeSplit, splitActivePane, splitTab } = s8;
  const { attachMarkerToLatestBlock, closeSearch, dismissBlockAi, handleBlock, handleCwd, insertIntoActiveTerminal, insertSelectedBlock, navigateBlocks, removeBlock, scrollToBlock, tabBranch, visibleBlocks } = s9;
  const { openWorkspace, openWorkspaceByPolicy } = s10;
  const { connectSsh, paletteData, paletteItems, workspaceNamed, workspaceOps } = s11;
  const { resetBindings } = s12;

  return (
    <Show
      when={configReady()}
      fallback={<div class="loading">{t("app.loadingConfig")}</div>}
    >
      <div class="app-shell">
          <UpdateBanner />
          <div class="tab-bar">
            <div class="tab-lead">
              <button
                class="tab-action"
                title={t("toolbar.fileTree")}
                classList={{ active: fileTreeVisible() }}
                onClick={() => setFileTreeVisible(!fileTreeVisible())}
              >
                <IconFolder />
              </button>
            </div>
            <div class="tab-list-wrap">
              <div class="tab-list-scroll">
              <Show when={tabScroll().left}>
                <button
                  class="tab-scroll-btn left"
                  title={t("toolbar.prevTabs")}
                  onClick={() => scrollTabs(-1)}
                >
                  <IconChevronLeft size={14} />
                </button>
              </Show>
              <div
                class="tab-list"
                ref={bindTabList}
                onScroll={updateTabScroll}
                onWheel={(e) => wheelTabList(e.deltaY)}
              >
            <For each={tabs}>
              {(tab, idx) => (
                <div
                  class="tab"
                  classList={{
                    active: isActiveTabId(tab.id),
                    dragging: draggingTabId() === tab.id,
                    "drop-before":
                      reorderHover()?.idx === idx() &&
                      reorderHover()?.side === "before",
                    "drop-after":
                      reorderHover()?.idx === idx() &&
                      reorderHover()?.side === "after",
                  }}
                  draggable={editingTabId() !== tab.id}
                  onClick={() => setActiveId(tab.id)}
                  onDblClick={() => startRename(tab.id)}
                  onAuxClick={(e) => {
                    // Middle-click closes the tab.
                    if (e.button === 1) {
                      e.preventDefault();
                      closeTab(tab.id);
                    }
                  }}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setTabCtxMenu({ x: e.clientX, y: e.clientY, tabId: tab.id });
                  }}
                  onDragStart={(e) => {
                    e.dataTransfer?.setData("text/lume-tab", String(tab.id));
                    if (e.dataTransfer) e.dataTransfer.effectAllowed = "copyMove";
                    setDraggingTabId(tab.id);
                  }}
                  onDragEnd={() => {
                    setDraggingTabId(null);
                    setReorderHover(null);
                  }}
                  onDragOver={(e) => {
                    if (!e.dataTransfer?.types.includes("text/lume-tab"))
                      return;
                    e.preventDefault();
                    e.dataTransfer.dropEffect = "move";
                    const rect = (
                      e.currentTarget as HTMLElement
                    ).getBoundingClientRect();
                    const side: "before" | "after" =
                      e.clientX < rect.left + rect.width / 2
                        ? "before"
                        : "after";
                    const cur = reorderHover();
                    if (!cur || cur.idx !== idx() || cur.side !== side)
                      setReorderHover({ idx: idx(), side });
                  }}
                  onDragLeave={(e) => {
                    const next = e.relatedTarget as Node | null;
                    if (
                      next &&
                      (e.currentTarget as HTMLElement).contains(next)
                    )
                      return;
                    if (reorderHover()?.idx === idx()) setReorderHover(null);
                  }}
                  onDrop={(e) => {
                    const raw = e.dataTransfer?.getData("text/lume-tab");
                    if (!raw) return;
                    e.preventDefault();
                    const fromId = Number(raw);
                    const hover = reorderHover();
                    const rect = (
                      e.currentTarget as HTMLElement
                    ).getBoundingClientRect();
                    const side: "before" | "after" =
                      hover?.idx === idx()
                        ? hover.side
                        : e.clientX < rect.left + rect.width / 2
                        ? "before"
                        : "after";
                    reorderTabs(fromId, idx(), side);
                    setDraggingTabId(null);
                    setReorderHover(null);
                  }}
                >
                  <span class="tab-index">{idx() + 1}</span>
                  <Show
                    when={editingTabId() === tab.id}
                    fallback={
                      <>
                        <Show when={tab.leaves[tab.activeLeafId]?.remote}>
                          <span class="tab-remote" title={t("remoteClient.tabHint")}>
                            <IconRemote size={11} />
                          </span>
                        </Show>
                        <span class="tab-title">{tab.title}</span>
                        <Show when={tabBranch(tab)}>
                          {(b) => (
                            <span class="tab-branch" title={t("tab.branch", { branch: b() })}>
                              ⎇ {b()}
                            </span>
                          )}
                        </Show>
                      </>
                    }
                  >
                    <input
                      class="tab-title-input"
                      value={editingTitle()}
                      ref={(el) =>
                        queueMicrotask(() => {
                          el.focus();
                          el.select();
                        })
                      }
                      draggable={false}
                      onMouseDown={(e) => e.stopPropagation()}
                      onClick={(e) => e.stopPropagation()}
                      onDblClick={(e) => e.stopPropagation()}
                      onInput={(e) => setEditingTitle(e.currentTarget.value)}
                      onBlur={commitRename}
                      onKeyDown={(e) => {
                        e.stopPropagation();
                        if (e.key === "Enter") {
                          e.preventDefault();
                          commitRename();
                        } else if (e.key === "Escape") {
                          e.preventDefault();
                          cancelRename();
                        }
                      }}
                    />
                  </Show>
                  <Show when={leafIds(tab.tree).length > 1}>
                    <span
                      class="tab-panes-badge"
                      title={t("tab.panes", { n: leafIds(tab.tree).length })}
                    >
                      ⊞ {leafIds(tab.tree).length}
                    </span>
                  </Show>
                  <button
                    class="tab-close"
                    title={t("toolbar.closeTab")}
                    onClick={(e) => {
                      e.stopPropagation();
                      closeTab(tab.id);
                    }}
                  >
                    <IconX size={11} />
                  </button>
                </div>
              )}
            </For>

              </div>
              <Show when={tabScroll().right}>
                <button
                  class="tab-scroll-btn right"
                  title={t("toolbar.nextTabs")}
                  onClick={() => scrollTabs(1)}
                >
                  <IconChevronRight size={14} />
                </button>
              </Show>
              </div>
              {/* Outside the scrolling strip: always reachable, however
                  many tabs are open. */}
              <div class="tab-new-group">
            <button
              class="tab-new"
              title={t("toolbar.newTab")}
              onClick={addTab}
            >
              <IconPlus size={14} />
            </button>
            <button
              class="tab-ws-toggle"
              classList={{ active: wsMenuOpen() }}
              title={t("wsMenu.toggle")}
              onClick={(e) => {
                const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
                setWsMenuAnchor(wsMenuOpen() ? null : r);
              }}
            >
              <IconChevronDown size={12} />
            </button>
              </div>
            </div>
            <div class="tab-actions">
              <UsagePill provider={() => ai()?.provider ?? ""} />
              <Show when={remoteInfo()?.running}>
                <button
                  class="remote-indicator"
                  classList={{ connected: (remoteInfo()?.clients ?? 0) > 0 }}
                  title={t("toolbar.remoteActive")}
                  onClick={() => setRemoteDialogOpen(true)}
                >
                  <IconSmartphone size={15} />
                  <span class="remote-indicator-dot" />
                  <Show when={(remoteInfo()?.clients ?? 0) > 0}>
                    <span class="remote-indicator-count">
                      {remoteInfo()!.clients}
                    </span>
                  </Show>
                </button>
                <span class="tab-actions-sep" />
              </Show>
              <button
                class="tab-action layouts-toggle"
                title={t("toolbar.layouts")}
                classList={{ active: layoutsOpen() }}
                onClick={(e) => {
                  e.stopPropagation();
                  setLayoutsOpen(!layoutsOpen());
                }}
              >
                <IconLayouts />
              </button>
              <button
                class="tab-action"
                title={t("toolbar.blocks")}
                classList={{ active: panelVisible() }}
                onClick={() => setPanelVisible(!panelVisible())}
              >
                <IconBlocks />
              </button>
              <span class="tab-actions-sep" />
              <button
                class="tab-action"
                title={t("toolbar.workflows")}
                onClick={() => setWorkflowsOpen(true)}
              >
                <IconWorkflow />
              </button>
              <button
                class="tab-action"
                title={t("toolbar.ssh")}
                onClick={() => setSshOpen(true)}
              >
                <IconSsh />
              </button>
              <span class="tab-actions-sep" />
              <button
                class="tab-action"
                title={t("toolbar.settings")}
                onClick={() => setSettingsOpen(true)}
              >
                <IconSettings />
              </button>
            </div>
            <UsageCard provider={() => ai()?.provider ?? ""} />
            <Show when={layoutsOpen()}>
              <div class="layouts-popup" onClick={(e) => e.stopPropagation()}>
                <div class="layouts-popup-title">{t("layouts.title")}</div>
                <div class="layouts-grid">
                  <button
                    class="layout-preset"
                    onClick={() => {
                      applyLayout("single");
                      setLayoutsOpen(false);
                    }}
                  >
                    <div class="layout-preview single" />
                    <span>{t("layouts.single")}</span>
                  </button>
                  <button
                    class="layout-preset"
                    onClick={() => {
                      applyLayout("sideBySide");
                      setLayoutsOpen(false);
                    }}
                  >
                    <div class="layout-preview side-by-side" />
                    <span>{t("layouts.twoCols")}</span>
                  </button>
                  <button
                    class="layout-preset"
                    onClick={() => {
                      applyLayout("stacked");
                      setLayoutsOpen(false);
                    }}
                  >
                    <div class="layout-preview stacked" />
                    <span>{t("layouts.twoRows")}</span>
                  </button>
                  <button
                    class="layout-preset"
                    onClick={() => {
                      applyLayout("grid2x2");
                      setLayoutsOpen(false);
                    }}
                  >
                    <div class="layout-preview grid-2x2" />
                    <span>{t("layouts.grid")}</span>
                  </button>
                  <button
                    class="layout-preset"
                    onClick={() => {
                      applyLayout("mainPlusSide");
                      setLayoutsOpen(false);
                    }}
                  >
                    <div class="layout-preview main-side" />
                    <span>{t("layouts.mainSide")}</span>
                  </button>
                  <button
                    class="layout-preset"
                    onClick={() => {
                      applyLayout("tripleColumn");
                      setLayoutsOpen(false);
                    }}
                  >
                    <div class="layout-preview triple-col" />
                    <span>{t("layouts.tripleCol")}</span>
                  </button>
                </div>
                <p class="layouts-popup-note">{t("layouts.note")}</p>
              </div>
            </Show>
          </div>
          <Show when={toast()}>
            <div class="lume-toast">{toast()}</div>
          </Show>
          <Show when={paneCtxMenu()}>
            {(menu) => {
              const m = menu();
              const tab = tabs.find((t) => t.leaves[m.leafId]);
              if (!tab) return null;
              const paneCount = leafIds(tab.tree).length;
              return (
                <div
                  class="pane-context-menu"
                  style={{ left: `${m.x}px`, top: `${m.y}px` }}
                  onClick={(e) => e.stopPropagation()}
                >
                  <button
                    class="ctx-item"
                    onClick={() => {
                      copyFromPane(m.leafId);
                      setPaneCtxMenu(null);
                    }}
                  >
                    <IconCopy />
                    {t("pane.copy")}
                  </button>
                  <button
                    class="ctx-item"
                    onClick={() => {
                      pasteIntoPane(m.leafId);
                      setPaneCtxMenu(null);
                    }}
                  >
                    <IconClipboard />
                    {t("pane.paste")}
                  </button>
                  <div class="ctx-sep" />
                  <button
                    class="ctx-item"
                    onClick={() => {
                      // Activate this leaf then split it.
                      const tIdx = tabIndex(tab.id);
                      setActiveId(tab.id);
                      setTabs(tIdx, "activeLeafId", m.leafId);
                      splitActivePane("row");
                      setPaneCtxMenu(null);
                    }}
                  >
                    <IconSplitH />
                    {t("pane.splitH")}
                  </button>
                  <button
                    class="ctx-item"
                    onClick={() => {
                      const tIdx = tabIndex(tab.id);
                      setActiveId(tab.id);
                      setTabs(tIdx, "activeLeafId", m.leafId);
                      splitActivePane("column");
                      setPaneCtxMenu(null);
                    }}
                  >
                    <IconSplitV />
                    {t("pane.splitV")}
                  </button>
                  <div class="ctx-sep" />
                  <button
                    class="ctx-item"
                    onClick={() => {
                      const tIdx = tabIndex(tab.id);
                      setActiveId(tab.id);
                      setTabs(tIdx, "activeLeafId", m.leafId);
                      startRemoteControl();
                      setPaneCtxMenu(null);
                    }}
                  >
                    <IconRemote />
                    {t("pane.remote")}
                  </button>
                  <div class="ctx-sep" />
                  <button
                    class="ctx-item"
                    onClick={() => {
                      addTab();
                      setPaneCtxMenu(null);
                    }}
                  >
                    <IconPlus />
                    {t("pane.newTab")}
                  </button>
                  <div class="ctx-sep" />
                  <button
                    class="ctx-item danger"
                    onClick={() => {
                      closePaneById(m.leafId);
                      setPaneCtxMenu(null);
                    }}
                  >
                    <IconX />
                    <span>
                      {paneCount === 1
                        ? t("pane.closeTabOnly")
                        : t("pane.close")}
                    </span>
                  </button>
                </div>
              );
            }}
          </Show>
          <Show when={tabCtxMenu()}>
            {(menu) => {
              const m = menu();
              const tab = tabs.find((t) => t.id === m.tabId);
              const paneCount = tab ? leafIds(tab.tree).length : 1;
              return (
                <div
                  class="tab-context-menu"
                  style={{ left: `${m.x}px`, top: `${m.y}px` }}
                  onClick={(e) => e.stopPropagation()}
                >
                  <button
                    class="ctx-item"
                    onClick={() => {
                      startRename(m.tabId);
                      setTabCtxMenu(null);
                    }}
                  >
                    <IconPencil />
                    {t("tab.rename")}
                  </button>
                  <div class="ctx-sep" />
                  <button
                    class="ctx-item"
                    onClick={() => {
                      splitTab(m.tabId, "row");
                      setTabCtxMenu(null);
                    }}
                  >
                    <IconSplitH />
                    {t("tab.splitH")}
                  </button>
                  <button
                    class="ctx-item"
                    onClick={() => {
                      splitTab(m.tabId, "column");
                      setTabCtxMenu(null);
                    }}
                  >
                    <IconSplitV />
                    {t("tab.splitV")}
                  </button>
                  <div class="ctx-sep" />
                  <button
                    class="ctx-item"
                    onClick={() => {
                      addTab();
                      setTabCtxMenu(null);
                    }}
                  >
                    <IconPlus />
                    {t("tab.newTab")}
                  </button>
                  <div class="ctx-sep" />
                  <button
                    class="ctx-item danger"
                    onClick={() => {
                      closeTab(m.tabId);
                      setTabCtxMenu(null);
                    }}
                  >
                    <IconX />
                    <span>
                      {t("tab.close")}
                      <Show when={paneCount > 1}>
                        {t("tab.panes", { n: paneCount })}
                      </Show>
                    </span>
                  </button>
                </div>
              );
            }}
          </Show>
          <div class="body">
            <FileTree
              visible={fileTreeVisible}
              width={fileTreeWidth}
              onResize={setFileTreeWidth}
              onToggle={() => setFileTreeVisible(false)}
              cwd={() => activeLeaf()?.cwd ?? null}
              onRun={(command) => insertIntoActiveTerminal(command, true)}
              onInsert={(text) => insertIntoActiveTerminal(text)}
              onCopy={(text) => copyText(text)}
              commands={() => config.fileTree}
            />
            <div class="terminals">
              <For each={tabs}>
                {(tab) => (
                  <div
                    class="terminal-slot"
                    style={{ display: isActiveTabId(tab.id) ? "flex" : "none" }}
                  >
                    <PaneNode
                      node={tab.tree}
                      leaves={tab.leaves}
                      activeLeafId={tab.activeLeafId}
                      isDraggingTab={() => draggingTabId() !== null}
                      draggingPaneLeafId={draggingPaneLeafId}
                      callbacks={{
                        onActivate: (leafId) => focusLeaf(leafId),
                        onResize: resizeSplit,
                        onDropTab: handleTabDropOnLeaf,
                        onContextMenu: (leafId, x, y) =>
                          setPaneCtxMenu({ x, y, leafId }),
                        onSwapPane: handlePaneSwap,
                        onMovePane: handlePaneMove,
                      }}
                    />
                    {/* Terminal pool: rendered once per leaf at this level
                        so layout/structure changes don't unmount xterm. Each
                        PortableTerminal moves its DOM into the matching
                        .pane-leaf card via a createEffect. */}
                    <div class="terminal-pool" aria-hidden="true">
                      <For each={Object.keys(tab.leaves).map(Number)}>
                        {(leafId) => {
                          const leafAcc = () => tab.leaves[leafId];
                          return (
                            <Show when={leafAcc()}>
                              <PortableTerminal
                                leaf={leafAcc()}
                                appearance={config.appearance}
                                active={() =>
                                  isActiveTabId(tab.id) &&
                                  tab.activeLeafId === leafId
                                }
                                onSpawned={(ptyId) => {
                                  const idx = tabIndex(tab.id);
                                  // The leaf may have been closed while
                                  // pty_spawn was in flight.
                                  if (idx === -1 || !tabs[idx].leaves[leafId])
                                    return;
                                  setTabs(
                                    idx,
                                    "leaves",
                                    leafId,
                                    "ptyId",
                                    ptyId
                                  );
                                  // Run any queued command (e.g. ssh from the
                                  // SSH manager) now that the PTY exists.
                                  const pending =
                                    tabs[idx].leaves[leafId]?.pendingInput;
                                  if (pending) {
                                    setTabs(
                                      idx,
                                      "leaves",
                                      leafId,
                                      "pendingInput",
                                      null
                                    );
                                    ptyWriteText(ptyId, pending);
                                  }
                                }}
                                onExit={() => {
                                  // Close this pane wherever it lives — like a
                                  // classic terminal, a pane whose shell exits
                                  // goes away even if it isn't focused.
                                  // Unguarded: the shell is already gone, and a
                                  // block left stuck on `running` (no 133;D on
                                  // the way out) must not strand the pane.
                                  // A Lume ↔ Lume pane stays open: its last
                                  // lines say why it ended (revoked, closed…).
                                  const idx = tabIndex(tab.id);
                                  if (tabs[idx]?.leaves[leafId]?.remote) {
                                    setTabs(idx, "leaves", leafId, "ptyId", null);
                                    return;
                                  }
                                  closeLeafNow(tab.id, leafId);
                                }}
                                onBlock={(ev) =>
                                  handleBlock(tab.id, leafId, ev)
                                }
                                onCwd={(cwd) =>
                                  handleCwd(tab.id, leafId, cwd)
                                }
                                onSelectionReady={(getSel) =>
                                  leafSelectionFns.set(leafId, getSel)
                                }
                                onPasteReady={(paste) =>
                                  leafPasteFns.set(leafId, paste)
                                }
                                onAltScreenReady={(isAlt) =>
                                  leafAltScreenFns.set(leafId, isAlt)
                                }
                                onSearchReady={(openSearch) =>
                                  leafSearchFns.set(leafId, openSearch)
                                }
                                onQuickSelectReady={(start) =>
                                  leafQuickSelectFns.set(leafId, start)
                                }
                                onToast={flashToast}
                                onCopyBlock={(markerId) =>
                                  copyBlockByMarker(leafId, markerId)
                                }
                                canCopyMarker={(markerId) =>
                                  canCopyMarker(leafId, markerId)
                                }
                                onFocusReady={(focus) =>
                                  leafFocusFns.set(leafId, focus)
                                }
                                onScrollReady={(scrollTo) =>
                                  leafScrollFns.set(leafId, scrollTo)
                                }
                                onBlockLine={(markerId) =>
                                  attachMarkerToLatestBlock(
                                    leafId,
                                    markerId
                                  )
                                }
                                onRefreshReady={(refresh) =>
                                  leafRefreshFns.set(leafId, refresh)
                                }
                                onActivate={() => focusLeaf(leafId)}
                                focusFollowsMouse={() =>
                                  config.behavior.focusFollowsMouse
                                }
                                onContextMenu={(x, y) =>
                                  setPaneCtxMenu({ x, y, leafId })
                                }
                                onPaneDragStart={(id) =>
                                  setDraggingPaneLeafId(id)
                                }
                                onPaneDragEnd={() =>
                                  setDraggingPaneLeafId(null)
                                }
                                multiPane={() =>
                                  Object.keys(tab.leaves).length > 1
                                }
                                onRemoteConnected={(info) =>
                                  onRemoteLeafConnected(tab.id, leafId, info)
                                }
                                onSshReconnect={() => {
                                  const idx = tabIndex(tab.id);
                                  const l = tabs[idx]?.leaves[leafId];
                                  if (!l?.sshLost || l.ptyId === null) return;
                                  const cmd = l.sshLost;
                                  setTabs(idx, "leaves", leafId, "sshLost", null);
                                  ptyWriteText(l.ptyId, cmd + "\r");
                                  leafFocusFns.get(leafId)?.();
                                }}
                                onSshDismiss={() => {
                                  const idx = tabIndex(tab.id);
                                  if (idx !== -1)
                                    setTabs(idx, "leaves", leafId, "sshLost", null);
                                }}
                              />
                            </Show>
                          );
                        }}
                      </For>
                    </div>
                  </div>
                )}
              </For>
            </div>
            <Palette
              open={paletteOpen}
              initialQuery={paletteInitial}
              onClose={() => {
                setPaletteOpen(false);
                focusActiveTerminal();
              }}
              items={paletteItems}
              aiAvailable={() => ai()?.available ?? false}
              aiCommand={() => ai()?.command ?? ""}
              ptyId={() => activeLeaf()?.ptyId ?? null}
              cwd={() => (activeLeaf()?.remote ? null : activeLeaf()?.cwd ?? null)}
              home={userHome}
              onInsert={(cmd, execute) => void insertIntoActiveTerminal(cmd, execute)}
            />
            <Show when={workflowsSeen()}>
              <WorkflowsPalette
                open={workflowsOpen}
                preselect={workflowPreselect}
                onClose={() => {
                  setWorkflowsOpen(false);
                  setWorkflowPreselect(null);
                  focusActiveTerminal();
                }}
                onInsert={(cmd) => insertIntoActiveTerminal(cmd)}
              />
            </Show>
            <Show when={settingsSeen()}>
              <Settings
                open={settingsOpen}
                onClose={() => setSettingsOpen(false)}
                config={config}
                setConfig={setConfig}
                onChange={persistConfig}
                recording={recordingAction}
                onStartRecord={setRecordingAction}
                onResetBindings={resetBindings}
              />
            </Show>
            <Show when={sshSeen()}>
              <SshPalette
                open={sshOpen}
                onClose={() => setSshOpen(false)}
                onConnect={(target, prefs) => connectSsh(target, prefs)}
                tmuxDefault={() => !!config.ssh?.tmuxByDefault}
              />
            </Show>
            <BlocksPanel
              blocks={visibleBlocks}
              totalBlocks={() =>
                activeLeaf()?.blocks.filter(hasCommand).length ?? 0
              }
              paneInfo={() => {
                const tab = activeTab();
                if (!tab) return null;
                const ids = leafIds(tab.tree);
                if (ids.length < 2) return null;
                return {
                  idx: ids.indexOf(tab.activeLeafId) + 1,
                  total: ids.length,
                };
              }}
              integrationActive={oscSeen}
              selectedBlockId={() => activeLeaf()?.selectedBlockId ?? null}
              navMode={blockNavMode}
              visible={panelVisible}
              onToggle={() => setPanelVisible(false)}
              width={panelWidth}
              onResize={setPanelWidth}
              searchOpen={searchOpen}
              searchQuery={searchQuery}
              onSearchChange={setSearchQuery}
              onSearchClose={() => closeSearch(true)}
              onSearchEnterNav={(andInsert) => {
                setBlockNavMode(true);
                navigateBlocks(1);
                if (andInsert) insertSelectedBlock();
              }}
              aiAvailable={() => ai()?.available ?? false}
              aiProvider={aiProviderLabel}
              onExplain={(blockId) => {
                const t = activeTab();
                const l = activeLeaf();
                if (t && l) explainBlock(t.id, l.id, blockId);
              }}
              onExplainFailure={(blockId) => {
                const t = activeTab();
                const l = activeLeaf();
                if (t && l) explainBlock(t.id, l.id, blockId, "failure");
              }}
              onInsertFix={(cmd) => void insertIntoActiveTerminal(cmd)}
              aiContext={aiContext}
              onAiContextChange={setAiContext}
              onCancelAi={(blockId) => {
                const t = activeTab();
                const l = activeLeaf();
                if (t && l) cancelBlockAi(t.id, l.id, blockId);
              }}
              onDismissAi={(blockId) => {
                const t = activeTab();
                const l = activeLeaf();
                if (t && l) dismissBlockAi(t.id, l.id, blockId);
              }}
              onFollowUp={(blockId, question) => {
                const t = activeTab();
                const l = activeLeaf();
                if (t && l) followUpBlock(t.id, l.id, blockId, question);
              }}
              onRemoveBlock={(blockId) => {
                const t = activeTab();
                const l = activeLeaf();
                if (t && l) removeBlock(t.id, l.id, blockId);
              }}
              onInsertBlock={(blockId) => {
                const l = activeLeaf();
                if (!l) return;
                const b = l.blocks.find((bl) => bl.id === blockId);
                if (b?.command) insertIntoActiveTerminal(b.command);
              }}
              onScrollToBlock={scrollToBlock}
            />
            <Show when={remoteDialogSeen()}>
              <RemoteDialog
                open={remoteDialogOpen}
                info={remoteInfo}
                installing={remoteInstalling}
                onEnableTunnel={enableTunnel}
                onNewPairing={async () => {
                  try {
                    setRemoteInfo(await remoteNewPairing());
                  } catch {}
                }}
                onRevoke={async (id) => {
                  try {
                    setRemoteInfo(await remoteRevokeDevice(id));
                  } catch (e) {
                    console.error("revoke", e);
                  }
                }}
                onStop={stopRemoteControl}
                onClose={() => setRemoteDialogOpen(false)}
              />
            </Show>
            <Show when={wsConfirm()}>
              {(ws) => (
                <div class="palette-overlay" onClick={() => setWsConfirm(null)}>
                  <div
                    class="palette confirm-dialog"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <div class="confirm-head">
                      <span class="confirm-icon">
                        <IconWorkspace size={16} />
                      </span>
                      <span class="confirm-title">{t("wsConfirm.title", { name: ws().name })}</span>
                    </div>
                    <div class="confirm-body">
                      <p class="confirm-text">{t("wsConfirm.body")}</p>
                      <ul class="confirm-cmds">
                        <For each={wsCommands(ws())}>
                          {(c) => (
                            <li class="confirm-cmd">
                              <code>{c}</code>
                            </li>
                          )}
                        </For>
                      </ul>
                    </div>
                    <div class="palette-footer">
                      <span class="palette-hint" innerHTML={t("wsConfirm.hint")} />
                      <div class="palette-actions">
                        <button
                          class="palette-btn ghost"
                          onClick={() => {
                            const w = ws();
                            setWsConfirm(null);
                            void openWorkspace(w, false);
                          }}
                        >
                          {t("wsConfirm.without")}
                        </button>
                        <button
                          class="palette-btn primary"
                          onClick={() => {
                            const w = ws();
                            setWsConfirm(null);
                            void openWorkspace(w, true);
                          }}
                        >
                          {t("wsConfirm.run")}
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </Show>
            <WorkspaceMenu
              open={wsMenuOpen}
              anchor={wsMenuAnchor}
              workspaces={() => paletteData().workspaces}
              onClose={() => setWsMenuAnchor(null)}
              onOpen={(ws, withCommands) =>
                withCommands ? openWorkspaceByPolicy(ws) : void openWorkspace(ws, false)
              }
              onSave={workspaceOps.save}
              tabCount={() => tabs.length}
              existingName={(name) => workspaceNamed(name)?.name ?? null}
              onUpdate={workspaceOps.update}
              onEdit={(ws) => void workspaceOps.edit(ws)}
              onDelete={workspaceOps.remove}
            />
            <CloseConfirm
              target={closeConfirm}
              onConfirm={confirmClose}
              onCancel={() => setCloseConfirm(null)}
            />
          </div>
        </div>
    </Show>
  );
}
