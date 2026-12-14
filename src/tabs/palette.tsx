// Command palette: every action, workspace, host, workflow, theme…

import { createEffect, createMemo, createSignal } from "solid-js";
import { type PaletteItem, type PromptRequest } from "../Palette";
import { listSshHosts, sshCommand, sshPrefs, sshFavorites, sshRecents, pushSshRecent, type SshHost, type SshPrefs } from "../ssh";
import { historyClear } from "../history";
import { deleteWorkspace, listWorkspaces, saveWorkspace, workspaceFilePath, wsCommands, type Workspace } from "../workspaces";
import { listWorkflows, type Workflow } from "../workflows";
import { THEME_PRESETS } from "../themes";
import { remoteClientForget, remoteClientNewTab, remoteClientPeers, remoteClientSwitch, remoteNewPairing, type RemotePeer } from "../remote";
import { t } from "../i18n";
import { IconBlocks, IconBranch, IconHistory, IconRefresh, IconSearch, IconSparkles, IconTheme, IconWorkspace, IconFolder, IconLayouts, IconPencil, IconPlus, IconRemote, IconSettings, IconSmartphone, IconSplitH, IconSplitV, IconSsh, IconWorkflow, IconX } from "../icons";
import { comboToLabel, resolveBindings, type ActionId } from "../keybindings";
import { type WsScope, type LayoutKind } from "./types";
import type { ConfigState } from "./configState";
import type { TabsStoreState } from "./store";
import type { UiState } from "./ui";
import type { LeafRegistryState } from "./leafRegistry";
import type { RemoteControlState } from "./remoteControl";
import type { TabOpsState } from "./tabOps";
import type { PaneOpsState } from "./paneOps";
import type { WorkspacesState } from "./workspaces";
import type { BlockAiState } from "./blockAi";
export type PaletteState = ReturnType<typeof usePalette>;

export function usePalette(ctx: ConfigState & TabsStoreState & UiState & LeafRegistryState & RemoteControlState & TabOpsState & PaneOpsState & WorkspacesState & BlockAiState) {
  const { activeLeaf, activeTab, addTab, applyLayout, closeActivePane, config, editFileInNewTab, explainBlock, fileTreeVisible, flashToast, leafQuickSelectFns, leafSearchFns, openCommandInNewTab, openRemoteLume, openWorkspace, openWorkspaceByPolicy, paletteOpen, panelVisible, persistConfig, remoteClientTabs, remoteInfo, sessionToWorkspace, setConfig, setFileTreeVisible, setPanelVisible, setRemoteDialogOpen, setRemoteInfo, setSettingsOpen, setSshOpen, setWorkflowPreselect, setWorkflowsOpen, splitActivePane, startRemoteControl, stopRemoteControl, tabs, wsMenuOpen } = ctx;
  // --- Command palette: every action, workspace, host, workflow, theme… ---

  const [paletteData, setPaletteData] = createSignal<{
    workspaces: Workspace[];
    hosts: SshHost[];
    workflows: Workflow[];
    peers: RemotePeer[];
    sshPrefs: Record<string, SshPrefs>;
  }>({ workspaces: [], hosts: [], workflows: [], peers: [], sshPrefs: {} });
  const reloadPaletteData = () =>
    Promise.all([
      listWorkspaces().catch(() => [] as Workspace[]),
      listSshHosts().catch(() => [] as SshHost[]),
      listWorkflows().catch(() => [] as Workflow[]),
      remoteClientPeers().catch(() => [] as RemotePeer[]),
    ]).then(([workspaces, hosts, workflows, peers]) =>
      setPaletteData({ workspaces, hosts, workflows, peers, sshPrefs: sshPrefs() })
    );
  createEffect(() => {
    if (paletteOpen() || wsMenuOpen()) void reloadPaletteData();
  });

  const bindingLabel = (id: ActionId) => {
    const combo = resolveBindings(config.keybindings)[id];
    return combo ? comboToLabel(combo) : undefined;
  };

  /** A host's options, with the settings' tmux default for hosts the user
   *  never toggled. */
  const effectiveSshPrefs = (prefs: SshPrefs | undefined): SshPrefs => ({
    ...prefs,
    tmux: prefs?.tmux ?? !!config.ssh?.tmuxByDefault,
  });
  const connectSsh = (target: string, prefs: SshPrefs) => {
    const title = target.includes("@") ? target.split("@").pop() || target : target;
    pushSshRecent(target);
    openCommandInNewTab(
      title,
      sshCommand(target, effectiveSshPrefs(prefs), config.ssh?.tmuxSession || "lume")
    );
  };

  const confirmPrompt = (
    title: string,
    expected: string,
    action: () => Promise<void> | void
  ): PromptRequest => ({
    kind: "prompt",
    title,
    placeholder: expected,
    onSubmit: async (v) => {
      if (v.trim() !== expected) throw new Error(t("palette.confirmMismatch"));
      await action();
    },
  });

  /** An existing workspace with this name (saving again replaces it). */
  const workspaceNamed = (name: string) =>
    paletteData().workspaces.find(
      (w) => w.name.trim().toLowerCase() === name.trim().toLowerCase()
    );

  const workspaceOps = {
    save: async (name: string, scope: WsScope) => {
      const existing = workspaceNamed(name);
      await saveWorkspace(
        { ...sessionToWorkspace(name.trim(), scope), description: existing?.description },
        existing?.source ?? null
      );
      flashToast(t("palette.wsSaved", { name }));
      await reloadPaletteData();
    },
    /** Replace with the current state, keeping the workspace's scope: a
     *  one-tab workspace takes the active tab, a multi-tab one every tab. */
    update: async (ws: Workspace) => {
      await saveWorkspace(
        {
          ...sessionToWorkspace(ws.name, ws.tabs.length > 1 ? "all" : "tab"),
          description: ws.description,
        },
        ws.source ?? null
      );
      flashToast(t("palette.wsSaved", { name: ws.name }));
      void reloadPaletteData();
    },
    edit: async (ws: Workspace) =>
      editFileInNewTab(ws.name, await workspaceFilePath(ws.source!)),
    remove: async (ws: Workspace) => {
      await deleteWorkspace(ws.source!);
      void reloadPaletteData();
    },
  };

  const paletteItems = createMemo<PaletteItem[]>(() => {
    if (!paletteOpen()) return [];
    const d = paletteData();
    const G = {
      term: t("palette.groupTerminal"),
      ws: t("palette.groupWorkspace"),
      hist: t("palette.groupHistory"),
      ssh: "SSH",
      wf: t("palette.groupWorkflow"),
      remote: t("palette.groupRemote"),
      ai: t("palette.groupAi"),
      look: t("palette.groupAppearance"),
      lume: "Lume",
    };
    const items: PaletteItem[] = [];
    const add = (it: PaletteItem) => items.push(it);

    // --- Terminal ---
    add({ id: "newTab", group: G.term, title: t("keys.action.newTab"), hint: bindingLabel("newTab"), icon: <IconPlus size={13} />, run: () => addTab() });
    add({ id: "splitH", group: G.term, title: t("keys.action.splitH"), hint: bindingLabel("splitH"), icon: <IconSplitH size={13} />, run: () => splitActivePane("row") });
    add({ id: "splitV", group: G.term, title: t("keys.action.splitV"), hint: bindingLabel("splitV"), icon: <IconSplitV size={13} />, run: () => splitActivePane("column") });
    add({ id: "closePane", group: G.term, title: t("palette.closePane"), hint: bindingLabel("closeTab"), icon: <IconX size={13} />, run: () => closeActivePane() });
    const layouts: [LayoutKind, string][] = [
      ["single", "layouts.single"],
      ["sideBySide", "layouts.twoCols"],
      ["stacked", "layouts.twoRows"],
      ["grid2x2", "layouts.grid"],
      ["mainPlusSide", "layouts.mainSide"],
      ["tripleColumn", "layouts.tripleCol"],
    ];
    add({
      id: "layouts",
      group: G.term,
      title: t("palette.layoutMenu"),
      icon: <IconLayouts size={13} />,
      children: () =>
        layouts.map(([kind, key]) => ({
          id: `layout:${kind}`,
          group: G.term,
          title: t(key),
          icon: <IconLayouts size={13} />,
          run: () => applyLayout(kind),
        })),
    });
    add({
      id: "termSearch",
      group: G.term,
      title: t("keys.action.termSearch"),
      hint: bindingLabel("termSearch"),
      icon: <IconSearch size={13} />,
      run: () => {
        const l = activeLeaf();
        if (l) queueMicrotask(() => leafSearchFns.get(l.id)?.());
      },
    });

    add({
      id: "quickSelect",
      group: G.term,
      title: t("keys.action.quickSelect"),
      hint: bindingLabel("quickSelect"),
      icon: <IconSearch size={13} />,
      run: () => {
        const l = activeLeaf();
        if (l) setTimeout(() => leafQuickSelectFns.get(l.id)?.(), 50);
      },
    });

    // --- Workspaces: one row per workspace to open; management in a submenu ---
    for (const ws of d.workspaces) {
      const cmds = wsCommands(ws);
      add({
        id: `ws:${ws.source}`,
        group: G.ws,
        title: ws.name,
        subtitle:
          t("palette.wsTabs", { n: ws.tabs.length }) +
          (cmds.length ? `  ·  ${cmds.join("  ·  ")}` : ""),
        keywords: `${t("palette.wsOpenKw")} ${ws.description ?? ""}`,
        icon: <IconWorkspace size={13} />,
        run: () => openWorkspaceByPolicy(ws),
        altRun: cmds.length ? () => openWorkspace(ws, false) : undefined,
        altHint: cmds.length ? t("palette.wsNoCommands") : undefined,
      });
    }
    const savePrompt = (scope: WsScope, title: string): PromptRequest => ({
      kind: "prompt",
      title,
      placeholder: t("palette.wsNamePlaceholder"),
      onSubmit: (name) => workspaceOps.save(name, scope),
    });
    add({
      id: "ws:saveTab",
      group: G.ws,
      title: t("palette.wsSaveTab"),
      subtitle: t("palette.wsSaveSub"),
      icon: <IconPlus size={13} />,
      run: () => savePrompt("tab", t("palette.wsSaveTab")),
    });
    if (tabs.length > 1) {
      add({
        id: "ws:saveAll",
        group: G.ws,
        title: t("palette.wsSaveAll", { n: tabs.length }),
        icon: <IconPlus size={13} />,
        run: () => savePrompt("all", t("palette.wsSaveAll", { n: tabs.length })),
      });
    }
    if (d.workspaces.length) {
      add({
        id: "ws:manage",
        group: G.ws,
        title: t("palette.wsManage"),
        icon: <IconPencil size={13} />,
        children: () =>
          d.workspaces.map((ws) => ({
            id: `ws:m:${ws.source}`,
            group: G.ws,
            title: ws.name,
            icon: <IconWorkspace size={13} />,
            children: () => [
              { id: `ws:update:${ws.source}`, group: G.ws, title: t("palette.wsUpdateShort"), icon: <IconRefresh size={13} />, run: () => workspaceOps.update(ws) },
              { id: `ws:edit:${ws.source}`, group: G.ws, title: t("palette.wsEditShort"), icon: <IconPencil size={13} />, run: () => workspaceOps.edit(ws) },
              {
                id: `ws:delete:${ws.source}`,
                group: G.ws,
                title: t("palette.wsDeleteShort"),
                danger: true,
                icon: <IconX size={13} />,
                run: () =>
                  confirmPrompt(t("palette.wsDeleteConfirm", { name: ws.name }), ws.name, () =>
                    workspaceOps.remove(ws)
                  ),
              },
            ],
          })),
      });
    }

    // --- History ---
    add({ id: "hist", group: G.hist, title: t("palette.histSearch"), hint: bindingLabel("history"), icon: <IconHistory size={13} />, run: () => ({ kind: "query", value: "!" }) });
    add({ id: "hist:failed", group: G.hist, title: t("palette.histFailed"), icon: <IconHistory size={13} />, run: () => ({ kind: "query", value: "! failed " }) });
    add({ id: "hist:here", group: G.hist, title: t("palette.histHere"), icon: <IconHistory size={13} />, run: () => ({ kind: "query", value: "! here " }) });
    const branch = activeLeaf()?.gitBranch;
    if (branch) {
      add({ id: "hist:branch", group: G.hist, title: t("palette.histBranch", { branch }), icon: <IconBranch size={13} />, run: () => ({ kind: "query", value: `! branch:${branch} ` }) });
    }

    // --- SSH: favorites + recents up front, every host in a submenu ---
    const hostItem = (h: SshHost): PaletteItem => {
      const prefs = effectiveSshPrefs(d.sshPrefs[h.name]);
      return {
        id: `ssh:${h.name}`,
        group: G.ssh,
        title: h.name,
        subtitle: [
          h.user ? `${h.user}@${h.hostName ?? h.name}` : h.hostName ?? "",
          prefs.mosh ? "mosh" : "",
          prefs.tmux ? "tmux" : "",
        ]
          .filter(Boolean)
          .join("  ·  "),
        icon: <IconSsh size={13} />,
        run: () => connectSsh(h.name, prefs),
      };
    };
    const favs = sshFavorites();
    const recents = sshRecents();
    const quick = d.hosts
      .filter((h) => favs.includes(h.name) || recents.includes(h.name))
      .sort((a, b) => {
        const r = (h: SshHost) =>
          favs.includes(h.name) ? favs.indexOf(h.name) : 100 + recents.indexOf(h.name);
        return r(a) - r(b);
      })
      .slice(0, 4);
    for (const h of quick) add({ ...hostItem(h), id: `sshq:${h.name}` });
    if (d.hosts.length) {
      add({
        id: "ssh:all",
        group: G.ssh,
        title: t("palette.sshAll", { n: d.hosts.length }),
        icon: <IconSsh size={13} />,
        children: () => d.hosts.map(hostItem),
      });
    }
    add({ id: "ssh", group: G.ssh, title: t("palette.sshManager"), hint: bindingLabel("ssh"), icon: <IconSsh size={13} />, run: () => { setSshOpen(true); } });

    // --- Workflows ---
    if (d.workflows.length) {
      add({
        id: "wf:all",
        group: G.wf,
        title: t("palette.wfRun", { n: d.workflows.length }),
        icon: <IconWorkflow size={13} />,
        children: () =>
          d.workflows.map((w) => ({
            id: `wf:${w.source}`,
            group: G.wf,
            title: w.name,
            subtitle: w.command,
            keywords: `${w.description ?? ""} ${w.tags.join(" ")}`,
            icon: <IconWorkflow size={13} />,
            run: () => {
              setWorkflowPreselect(w.source);
              setWorkflowsOpen(true);
            },
          })),
      });
    }
    add({ id: "wf", group: G.wf, title: t("palette.workflows"), hint: bindingLabel("workflows"), icon: <IconWorkflow size={13} />, run: () => { setWorkflowPreselect(null); setWorkflowsOpen(true); } });

    // --- Remote: this Lume as a server, then as a client of other Lumes ---
    const running = !!remoteInfo()?.running;
    add({
      id: "remote",
      group: G.remote,
      title: running ? t("palette.remoteShow") : t("palette.remoteStart"),
      icon: <IconSmartphone size={13} />,
      run: () => {
        if (running) setRemoteDialogOpen(true);
        else void startRemoteControl();
      },
    });
    if (running) {
      add({ id: "remote:pair", group: G.remote, title: t("palette.remotePair"), icon: <IconSmartphone size={13} />, run: async () => { setRemoteInfo(await remoteNewPairing()); setRemoteDialogOpen(true); } });
      add({ id: "remote:stop", group: G.remote, title: t("remote.stop"), danger: true, icon: <IconX size={13} />, run: () => stopRemoteControl() });
    }
    // Terminals of the remote Lume shown in the active pane.
    const al = activeLeaf();
    const rt = al?.remote && al.ptyId !== null ? remoteClientTabs()[al.ptyId] : undefined;
    if (al && rt) {
      add({
        id: "lume:terminals",
        group: G.remote,
        title: t("palette.lumeTerminals", { name: rt.serverName }),
        icon: <IconRemote size={13} />,
        children: () => [
          ...rt.items
            .filter((it) => it.id !== rt.active)
            .map((it) => ({
              id: `lume:switch:${it.id}`,
              group: G.remote,
              title: t("palette.lumeSwitch", { title: it.title }),
              icon: <IconRemote size={13} />,
              run: () => void remoteClientSwitch(al.ptyId!, it.id),
            })),
          { id: "lume:newtab", group: G.remote, title: t("palette.lumeNewTab"), icon: <IconPlus size={13} />, run: () => void remoteClientNewTab(al.ptyId!) },
        ],
      });
    }
    for (const p of d.peers) {
      add({ id: `lume:peer:${p.serverId}`, group: G.remote, title: t("palette.lumeOpen", { name: p.serverName }), subtitle: p.url, icon: <IconRemote size={13} />, run: () => openRemoteLume(p.url, p.serverName) });
    }
    add({
      id: "lume:connect",
      group: G.remote,
      title: t("palette.lumeConnect"),
      subtitle: t("palette.lumeConnectSub"),
      icon: <IconRemote size={13} />,
      run: (): PromptRequest => ({
        kind: "prompt",
        title: t("palette.lumeConnect"),
        placeholder: "http://192.168.1.10:4530/#p=…",
        onSubmit: (url) => openRemoteLume(url),
      }),
    });

    // --- AI ---
    add({ id: "ai", group: G.ai, title: t("palette.aiAsk"), icon: <IconSparkles size={13} />, run: () => ({ kind: "query", value: "? " }) });

    add({
      id: "ai:explainError",
      group: G.ai,
      title: t("palette.explainLastError"),
      icon: <IconSparkles size={13} />,
      run: () => {
        const tab = activeTab();
        const leaf = activeLeaf();
        const failed = leaf?.blocks
          .filter((b) => b.status === "done" && !!b.command && b.exitCode !== null && b.exitCode !== 0)
          .pop();
        if (!tab || !leaf || !failed) {
          flashToast(t("palette.noFailure"));
          return;
        }
        setPanelVisible(true);
        void explainBlock(tab.id, leaf.id, failed.id, "failure");
      },
    });

    // --- Appearance ---
    add({
      id: "themes",
      group: G.look,
      title: t("palette.themeMenu"),
      icon: <IconTheme size={13} />,
      children: () =>
        THEME_PRESETS.map((preset) => ({
          id: `theme:${preset.name}`,
          group: G.look,
          title: preset.name,
          icon: <IconTheme size={13} />,
          run: () => {
            setConfig("appearance", "theme", { ...preset.theme });
            persistConfig();
          },
        })),
    });
    add({ id: "fileTree", group: G.look, title: t("palette.toggleFileTree"), icon: <IconFolder size={13} />, run: () => { setFileTreeVisible(!fileTreeVisible()); } });
    add({ id: "blocks", group: G.look, title: t("keys.action.togglePanel"), hint: bindingLabel("togglePanel"), icon: <IconBlocks size={13} />, run: () => { setPanelVisible(!panelVisible()); } });

    // --- Lume ---
    add({ id: "settings", group: G.lume, title: t("keys.action.settings"), hint: bindingLabel("settings"), icon: <IconSettings size={13} />, run: () => { setSettingsOpen(true); } });
    add({
      id: "lume:forget",
      group: G.lume,
      title: t("palette.maintenance"),
      icon: <IconX size={13} />,
      children: () => [
        {
          id: "hist:clear",
          group: G.lume,
          title: t("palette.histClear"),
          danger: true,
          run: () =>
            confirmPrompt(t("palette.histClearConfirm"), t("palette.histClearWord"), async () => {
              await historyClear();
              flashToast(t("palette.histCleared"));
            }),
        },
        ...d.peers.map((p) => ({
          id: `lume:forget:${p.serverId}`,
          group: G.lume,
          title: t("palette.lumeForget", { name: p.serverName }),
          danger: true,
          run: () =>
            confirmPrompt(t("palette.lumeForgetConfirm", { name: p.serverName }), p.serverName, () =>
              remoteClientForget(p.serverId)
            ),
        })),
      ],
    });
    return items;
  });

  return { paletteData, connectSsh, workspaceNamed, workspaceOps, paletteItems };
}
