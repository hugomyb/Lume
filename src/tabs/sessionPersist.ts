// Persistence of the tab/pane layout and the recent command blocks.

import { createEffect, onCleanup } from "solid-js";
import { leafIds, paneCounters } from "../panes";
import { hasCommand } from "./util";
import { peekNextTabId, SESSION_KEY, BLOCKS_KEY, type PersistedSession, type PersistedBlock, PERSIST_BLOCKS_PER_LEAF, PERSIST_OUTPUT_CHARS } from "./session";
import type { ConfigState } from "./configState";
import type { TabsStoreState } from "./store";
export type SessionPersistenceState = ReturnType<typeof useSessionPersistence>;

export function useSessionPersistence(ctx: ConfigState & TabsStoreState) {
  const { activeId, config, tabs } = ctx;
  const serializeSession = (): PersistedSession => {
    const { nextLeafId, nextSplitId } = paneCounters();
    return {
      version: 2,
      activeId: activeId(),
      nextLeafId,
      nextSplitId,
      nextTabId: peekNextTabId(),
      tabs: tabs.map((t) => ({
        id: t.id,
        title: t.title,
        lockTitle: !!t.lockTitle,
        tree: t.tree,
        activeLeafId: t.activeLeafId,
        leaves: leafIds(t.tree).map((lid) => ({
          id: lid,
          cwd: t.leaves[lid]?.cwd ?? null,
          remote: t.leaves[lid]?.remote ?? null,
        })),
      })),
    };
  };

  // Persist the whole session (tabs, titles, manual-rename lock, tree/layout,
  // per-pane cwd) on any change, debounced. Building the snapshot here reads all
  // the relevant store fields, so the effect re-runs whenever they change.
  let sessionSaveTimer: ReturnType<typeof setTimeout> | null = null;
  createEffect(() => {
    // The snapshot read is what tracks the deps; the JSON.stringify is
    // deferred to the flush — during a divider drag this effect re-runs per
    // mousemove, and stringifying the whole session each frame adds up.
    serializeSession();
    if (sessionSaveTimer) clearTimeout(sessionSaveTimer);
    sessionSaveTimer = setTimeout(() => {
      sessionSaveTimer = null;
      try {
        localStorage.setItem(SESSION_KEY, JSON.stringify(serializeSession()));
      } catch {}
    }, 400);
  });

  // Belt-and-suspenders: flush the latest session synchronously when the window
  // is closing, in case a change happened within the debounce window.
  const saveSessionNow = () => {
    try {
      localStorage.setItem(SESSION_KEY, JSON.stringify(serializeSession()));
    } catch {}
  };
  window.addEventListener("beforeunload", saveSessionNow);
  onCleanup(() => window.removeEventListener("beforeunload", saveSessionNow));

  // Recent blocks per pane, saved separately (and less often) than the
  // session layout: they only change at command boundaries.
  const serializeBlocks = (): Record<string, PersistedBlock[]> => {
    const out: Record<string, PersistedBlock[]> = {};
    for (const tab of tabs) {
      for (const lid of leafIds(tab.tree)) {
        const l = tab.leaves[lid];
        if (!l || l.remote) continue;
        const done = l.blocks.filter((b) => hasCommand(b) && b.status === "done");
        if (!done.length) continue;
        out[String(lid)] = done.slice(-PERSIST_BLOCKS_PER_LEAF).map((b) => ({
          c: b.command!,
          o: b.output ? b.output.slice(-PERSIST_OUTPUT_CHARS) : null,
          s: b.startedAt,
          f: b.finishedAt,
          x: b.exitCode,
        }));
      }
    }
    return out;
  };
  const saveBlocksNow = () => {
    try {
      if (config.behavior?.persistBlocks === false) localStorage.removeItem(BLOCKS_KEY);
      else localStorage.setItem(BLOCKS_KEY, JSON.stringify(serializeBlocks()));
    } catch {}
  };
  let blocksSaveTimer: ReturnType<typeof setTimeout> | null = null;
  createEffect(() => {
    // Track block count + last status of every pane (not the outputs).
    config.behavior?.persistBlocks;
    for (const tab of tabs) {
      for (const key of Object.keys(tab.leaves)) {
        const l = tab.leaves[Number(key)];
        l.blocks.length;
        l.blocks[l.blocks.length - 1]?.status;
      }
    }
    if (blocksSaveTimer) clearTimeout(blocksSaveTimer);
    blocksSaveTimer = setTimeout(() => {
      blocksSaveTimer = null;
      saveBlocksNow();
    }, 1500);
  });
  window.addEventListener("beforeunload", saveBlocksNow);
  onCleanup(() => window.removeEventListener("beforeunload", saveBlocksNow));

}
