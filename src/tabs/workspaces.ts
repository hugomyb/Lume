// Workspaces: snapshot of the open tabs, opening one (per the run-commands
// policy), and opening a file in the user's editor in a new tab.

import { homeRelative } from "../history";
import { expandPath, isSplit, wsCommands, type Workspace, type WsNode } from "../workspaces";
import { leafIds, makeLeaf, makeSplit, type LeafData, type TreeNode } from "../panes";
import { type TabState, MAX_PANES_PER_TAB, type WsScope } from "./types";
import { userHome } from "./util";
import { allocTabId } from "./session";
import type { ConfigState } from "./configState";
import type { TabsStoreState } from "./store";
import type { UiState } from "./ui";
import type { TabOpsState } from "./tabOps";
export type WorkspacesState = ReturnType<typeof useWorkspaces>;

export function useWorkspaces(ctx: ConfigState & TabsStoreState & UiState & TabOpsState) {
  const { activeId, config, openCommandInNewTab, setActiveId, setTabs, setWsConfirm, tabs } = ctx;
  // --- Workspaces ---

  const tildify = (p: string | null): string | null => {
    if (!p) return null;
    const rel = homeRelative(p, userHome());
    return rel === null ? p : rel === "" ? "~" : "~/" + rel;
  };

  /** Snapshot of the open tabs as a workspace: layouts, cwds, titles — and,
   *  as startup commands, whatever each pane is running right now (a dev
   *  server, a queue worker…), so "save" captures the usual setup. */
  /** What "save as workspace" captures: the active tab, or every tab. */
  const sessionToWorkspace = (name: string, scope: WsScope = "all"): Workspace => {
    const toWs = (node: TreeNode, tab: TabState): WsNode => {
      if (node.type === "leaf") {
        const l = tab.leaves[node.leafId];
        if (!l || l.remote) return {};
        const last = l.blocks[l.blocks.length - 1];
        const running =
          last?.status === "running" && (last.command ?? "").trim()
            ? last.command!.trim()
            : null;
        return { cwd: tildify(l.cwd), command: running };
      }
      return {
        split: node.direction,
        ratio: Math.round(node.ratio * 1000) / 1000,
        children: node.children.map((c) => toWs(c, tab)),
      };
    };
    return {
      name,
      tabs: (scope === "tab" ? tabs.filter((tab) => tab.id === activeId()) : tabs).map(
        (tab) => ({
          title: tab.lockTitle ? tab.title : null,
          layout: toWs(tab.tree, tab),
        })
      ),
    };
  };

  /** Open a workspace as new tabs. Startup commands only run when asked. */
  const openWorkspace = async (ws: Workspace, withCommands: boolean) => {
    const opened: TabState[] = [];
    for (const wt of ws.tabs) {
      const leaves: Record<number, LeafData> = {};
      let count = 0;
      let firstCwd: string | null = null;
      const build = async (node: WsNode): Promise<TreeNode | null> => {
        if (isSplit(node)) {
          const kids = node.children.filter(Boolean);
          if (kids.length === 0) return build({});
          if (kids.length === 1) return build(kids[0]);
          const first = await build(kids[0]);
          const rest =
            kids.length === 2
              ? await build(kids[1])
              : await build({ split: node.split, children: kids.slice(1) });
          if (!first) return rest;
          if (!rest) return first;
          const ratio =
            kids.length === 2 && typeof node.ratio === "number"
              ? Math.min(0.9, Math.max(0.1, node.ratio))
              : 1 / kids.length;
          return makeSplit(node.split === "column" ? "column" : "row", first, rest, ratio);
        }
        if (count >= MAX_PANES_PER_TAB) return null;
        count++;
        const leaf = makeLeaf();
        const cwd = node.cwd ? await expandPath(node.cwd).catch(() => node.cwd!) : null;
        leaf.cwd = cwd;
        firstCwd ??= cwd;
        const cmd = (node.command ?? "").trim();
        if (withCommands && cmd) leaf.pendingInput = cmd + "\r";
        leaves[leaf.id] = leaf;
        return { type: "leaf", leafId: leaf.id };
      };
      const tree = (await build(wt.layout)) ?? (await build({}))!;
      const ids = leafIds(tree);
      const fallbackTitle =
        (firstCwd ?? "").split(/[\\/]/).filter(Boolean).pop() || ws.name;
      opened.push({
        id: allocTabId(),
        title: wt.title || fallbackTitle,
        tree,
        leaves,
        activeLeafId: ids[0],
        lockTitle: !!wt.title,
      });
    }
    if (!opened.length) return;
    setTabs((prev) => [...prev, ...opened]);
    setActiveId(opened[0].id);
  };

  const openWorkspaceByPolicy = (ws: Workspace) => {
    const mode = config.workspaces?.runCommands ?? "always";
    if (mode === "never" || wsCommands(ws).length === 0) return void openWorkspace(ws, false);
    if (mode === "ask") return void setWsConfirm(ws);
    void openWorkspace(ws, true);
  };

  const posixQuote = (s: string) =>
    /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;

  /** Open a file in the user's editor, in a new tab (file-tree edit command). */
  const editFileInNewTab = (title: string, path: string) => {
    const tpl = config.fileTree.fileEdit || "${EDITOR:-nano} {path}";
    // split/join, not replace(): a `$&` or `$'` in the path must stay literal.
    openCommandInNewTab(title, tpl.split("{path}").join(posixQuote(path)));
  };

  return { sessionToWorkspace, openWorkspace, openWorkspaceByPolicy, editFileInNewTab };
}
