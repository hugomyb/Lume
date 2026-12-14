// Persisted session (tabs, panes, recent blocks): types, loading, and the
// tab id counter shared by everything that creates a tab.
import { type Block } from "../blocks";
import { leafIds, makeLeaf, makeLeafWithId, seedPaneCounters, type LeafData, type TreeNode } from "../panes";
import type { TabState } from "./types";

let nextTabId = 0;
/** Next free tab id (and advance). */
export const allocTabId = () => nextTabId++;
/** Next id that would be handed out, for persisting it. */
export const peekNextTabId = () => nextTabId;

type PersistedLeaf = {
  id: number;
  cwd: string | null;
  remote?: { url: string; serverName?: string } | null;
};
type PersistedTab = {
  id: number;
  title: string;
  lockTitle: boolean;
  tree: TreeNode;
  activeLeafId: number;
  leaves: PersistedLeaf[];
};
export type PersistedSession = {
  version: number;
  activeId: number;
  nextLeafId: number;
  nextSplitId: number;
  nextTabId: number;
  tabs: PersistedTab[];
};

export const SESSION_KEY = "lume.session.v2";

/** Recent command blocks per pane, kept across restarts (BlocksPanel history,
 *  "explain" on yesterday's failure). Output is tail-truncated. */
export const BLOCKS_KEY = "lume.blocks.v1";
export const PERSIST_BLOCKS_PER_LEAF = 30;
export const PERSIST_OUTPUT_CHARS = 4000;
export type PersistedBlock = {
  c: string;
  o: string | null;
  s: number;
  f: number | null;
  x: number | null;
};

function loadPersistedBlocks(): Record<string, PersistedBlock[]> {
  try {
    const raw = localStorage.getItem(BLOCKS_KEY);
    const v = raw ? JSON.parse(raw) : null;
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

function restoreBlocks(list: PersistedBlock[] | undefined): Block[] {
  if (!Array.isArray(list)) return [];
  return list
    .filter((b) => b && typeof b.c === "string")
    .map((b, i) => ({
      id: i,
      command: b.c,
      output: b.o ?? null,
      startedAt: b.s,
      finishedAt: b.f ?? null,
      exitCode: b.x ?? null,
      status: "done" as const,
      ai: null,
      // No scrollback row in this new terminal to point at.
      markerId: -1,
    }));
}

/** Rebuild the full tab/pane state from a persisted session, or null if there's
 *  nothing valid to restore. Restores tree structure (split ratios, layout),
 *  titles, manual-rename lock, and each pane's last cwd. */
export function loadSession(): { tabs: TabState[]; activeId: number } | null {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const data = JSON.parse(raw) as PersistedSession;
    if (!data || !Array.isArray(data.tabs) || data.tabs.length === 0) return null;

    seedPaneCounters(data.nextLeafId ?? 0, data.nextSplitId ?? 0);
    if (Number.isFinite(data.nextTabId)) nextTabId = data.nextTabId;

    const persistedBlocks = loadPersistedBlocks();
    const tabs: TabState[] = [];
    for (const pt of data.tabs) {
      if (!pt || !pt.tree) continue;
      const ids = leafIds(pt.tree);
      if (ids.length === 0) continue;
      const byId = new Map((pt.leaves ?? []).map((l) => [l.id, l] as const));
      const leaves: Record<number, LeafData> = {};
      for (const lid of ids) {
        const pl = byId.get(lid);
        const leaf = makeLeafWithId(lid, pl?.cwd ?? null, pl?.remote ?? null);
        leaf.blocks = restoreBlocks(persistedBlocks[String(lid)]);
        leaf.nextBlockId = leaf.blocks.length;
        leaves[lid] = leaf;
      }
      tabs.push({
        id: pt.id,
        title: pt.title || "Shell",
        lockTitle: !!pt.lockTitle,
        tree: pt.tree,
        leaves,
        activeLeafId: ids.includes(pt.activeLeafId) ? pt.activeLeafId : ids[0],
      });
    }
    if (tabs.length === 0) return null;

    // Make sure new tab ids won't collide with restored ones.
    const maxTabId = tabs.reduce((m, t) => Math.max(m, t.id), 0);
    if (nextTabId <= maxTabId) nextTabId = maxTabId + 1;

    const activeId = tabs.some((t) => t.id === data.activeId)
      ? data.activeId
      : tabs[0].id;
    return { tabs, activeId };
  } catch {
    return null;
  }
}

export function makeEmptyTab(): TabState {
  const leaf = makeLeaf();
  return {
    id: allocTabId(),
    title: "Shell",
    tree: { type: "leaf", leafId: leaf.id },
    leaves: { [leaf.id]: leaf },
    activeLeafId: leaf.id,
  };
}
