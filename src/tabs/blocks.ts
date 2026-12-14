// Command blocks: OSC 133 events from the terminals, cwd / git branch
// tracking, block navigation and the panel actions.

import { createMemo } from "solid-js";
import { type Block, type PtyBlock, b64ToString, b64ToStringAsync, isLargeB64 } from "../blocks";
import { invoke } from "@tauri-apps/api/core";
import { isRemoteSessionCommand } from "../ssh";
import { historyAppend, gitInfo } from "../history";
import { recordCommand } from "../suggestions";
import { type TabState, MAX_BLOCKS_PER_LEAF } from "./types";
import { userHome, hasCommand } from "./util";
import type { ConfigState } from "./configState";
import type { TabsStoreState } from "./store";
import type { UiState } from "./ui";
import type { LeafRegistryState } from "./leafRegistry";
import type { CommandNotificationsState } from "./notifications";
import type { BlockAiState } from "./blockAi";
export type BlocksState = ReturnType<typeof useBlocks>;

export function useBlocks(ctx: ConfigState & TabsStoreState & UiState & LeafRegistryState & CommandNotificationsState & BlockAiState) {
  const { activeLeaf, activeTab, blockNavMode, commandRunStart, commandStartCtx, config, focusActiveTerminal, leafScrollFns, locateBlock, markOscSeen, maybeAutoExplain, notifyCommandDone, panelVisible, searchQuery, setBlockNavMode, setPanelVisible, setSearchOpen, setSearchQuery, setTabs, tabIndex, tabs } = ctx;
  const visibleBlocks = createMemo(() => {
    const leaf = activeLeaf();
    if (!leaf) return [];
    const real = leaf.blocks.filter(hasCommand);
    const q = searchQuery().trim().toLowerCase();
    if (!q) return real;
    return real.filter((b) => (b.command ?? "").toLowerCase().includes(q));
  });

  const attachMarkerToLatestBlock = (leafId: number, markerId: number) => {
    // Find the tab that owns this leaf.
    for (let i = 0; i < tabs.length; i++) {
      const leaf = tabs[i].leaves[leafId];
      if (!leaf) continue;
      for (let j = 0; j < leaf.blocks.length; j++) {
        if (leaf.blocks[j].markerId === null) {
          setTabs(i, "leaves", leafId, "blocks", j, "markerId", markerId);
          return;
        }
      }
      return;
    }
  };

  const scrollToBlock = (blockId: number) => {
    const tab = activeTab();
    if (!tab) return;
    const leaf = activeLeaf();
    if (!leaf) return;
    const blocks = leaf.blocks;
    const idx = blocks.findIndex((b) => b.id === blockId);
    if (idx === -1) return;
    const block = blocks[idx];
    if (block.markerId === null) return;

    let nextMarkerId: number | null = null;
    for (let j = idx + 1; j < blocks.length; j++) {
      if (blocks[j].markerId !== null) {
        nextMarkerId = blocks[j].markerId;
        break;
      }
    }
    leafScrollFns.get(leaf.id)?.(block.markerId, nextMarkerId);
  };

  const insertIntoActiveTerminal = async (text: string, execute = false) => {
    const leaf = activeLeaf();
    if (!leaf || leaf.ptyId === null) return;
    // Interior newlines act as Enter in the PTY: a multi-line AI answer or a
    // hostile file name would execute on "insert". Flatten them — only the
    // explicit `execute` path sends the single trailing newline.
    const flat = text.replace(/[\r\n]+/g, " ");
    const payload = execute ? flat.trimEnd() + "\r" : flat;
    const bytes = new TextEncoder().encode(payload);
    const chunk = 0x8000;
    let bin = "";
    for (let i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode(
        ...bytes.subarray(i, Math.min(i + chunk, bytes.length))
      );
    }
    const dataB64 = btoa(bin);
    try {
      await invoke("pty_write", { id: leaf.ptyId, dataB64 });
      focusActiveTerminal();
    } catch (e) {
      console.error("pty_write failed", e);
    }
  };

  const navigateBlocks = (delta: number) => {
    const tab = activeTab();
    const leaf = activeLeaf();
    if (!tab || !leaf) return;
    const blocks = visibleBlocks();
    if (blocks.length === 0) return;
    const tIdx = tabIndex(tab.id);
    if (tIdx === -1) return;
    if (!panelVisible()) setPanelVisible(true);

    const currentIdx =
      leaf.selectedBlockId !== null
        ? blocks.findIndex((b) => b.id === leaf.selectedBlockId)
        : -1;
    let nextIdx: number;
    if (currentIdx === -1) {
      nextIdx = delta < 0 ? blocks.length - 1 : 0;
    } else {
      nextIdx = Math.max(0, Math.min(blocks.length - 1, currentIdx + delta));
    }
    setTabs(tIdx, "leaves", leaf.id, "selectedBlockId", blocks[nextIdx].id);
  };

  const exitNavMode = (refocusTerminal: boolean) => {
    if (!blockNavMode()) return;
    setBlockNavMode(false);
    const tab = activeTab();
    const leaf = activeLeaf();
    if (tab && leaf) {
      const tIdx = tabIndex(tab.id);
      if (tIdx !== -1)
        setTabs(tIdx, "leaves", leaf.id, "selectedBlockId", null);
    }
    if (refocusTerminal) focusActiveTerminal();
  };

  const insertSelectedBlock = async () => {
    const leaf = activeLeaf();
    if (!leaf || leaf.selectedBlockId === null) return;
    const block = leaf.blocks.find((b) => b.id === leaf.selectedBlockId);
    if (!block?.command) return;
    await insertIntoActiveTerminal(block.command);
    exitNavMode(true);
  };

  const dismissBlockAi = (tabId: number, leafId: number, blockId: number) => {
    const tIdx = tabIndex(tabId);
    if (tIdx === -1) return;
    const leaf = tabs[tIdx].leaves[leafId];
    if (!leaf) return;
    const bIdx = leaf.blocks.findIndex((b) => b.id === blockId);
    if (bIdx === -1) return;
    setTabs(tIdx, "leaves", leafId, "blocks", bIdx, "ai", null);
  };

  const removeBlock = (tabId: number, leafId: number, blockId: number) => {
    const tIdx = tabIndex(tabId);
    if (tIdx === -1) return;
    const leaf = tabs[tIdx].leaves[leafId];
    if (!leaf) return;
    setTabs(tIdx, "leaves", leafId, "blocks", (b) =>
      b.filter((bl) => bl.id !== blockId)
    );
    if (tabs[tIdx].leaves[leafId].selectedBlockId === blockId) {
      setTabs(tIdx, "leaves", leafId, "selectedBlockId", null);
    }
  };

  // --- Block events from leaf terminals ---

  const handleBlock = (tabId: number, leafId: number, ev: PtyBlock) => {
    const tIdx = tabIndex(tabId);
    if (tIdx === -1) return;
    const leaf = tabs[tIdx].leaves[leafId];
    if (!leaf) return;
    // Any block event means OSC 133 markers are flowing → integration works.
    markOscSeen();
    switch (ev.kind) {
      case "promptStart": {
        const blockId = leaf.nextBlockId;
        const newBlock: Block = {
          id: blockId,
          command: null,
          output: null,
          startedAt: Date.now(),
          finishedAt: null,
          exitCode: null,
          status: "pending",
          ai: null,
          markerId: null,
        };
        setTabs(tIdx, "leaves", leafId, "nextBlockId", blockId + 1);
        // Keep only the most recent blocks so a long-lived session doesn't grow
        // memory without bound (each block can hold up to ~1 MiB of captured
        // output). Older blocks scroll out of xterm's scrollback anyway.
        setTabs(tIdx, "leaves", leafId, "blocks", (b) => {
          const next = [...b, newBlock];
          return next.length > MAX_BLOCKS_PER_LEAF
            ? next.slice(next.length - MAX_BLOCKS_PER_LEAF)
            : next;
        });
        break;
      }
      case "commandLine": {
        const blocks = leaf.blocks;
        if (blocks.length === 0) return;
        const lastIdx = blocks.length - 1;
        setTabs(
          tIdx,
          "leaves",
          leafId,
          "blocks",
          lastIdx,
          "command",
          ev.command ?? ""
        );
        // Feed the frecency store that powers autocomplete history suggestions.
        if (ev.command) recordCommand(ev.command);
        break;
      }
      case "outputStart": {
        const blocks = leaf.blocks;
        if (blocks.length === 0) return;
        const lastIdx = blocks.length - 1;
        // Re-stamp startedAt at execution: the block is created when the
        // PROMPT is shown, and the duration badge must not count the time the
        // user spent typing/thinking at it.
        setTabs(tIdx, "leaves", leafId, "blocks", lastIdx, {
          status: "running" as const,
          startedAt: Date.now(),
        });
        commandRunStart.set(leafId, Date.now());
        commandStartCtx.set(leafId, { cwd: leaf.cwd, branch: leaf.gitBranch ?? null });
        if (leaf.sshLost) setTabs(tIdx, "leaves", leafId, "sshLost", null);
        break;
      }
      case "outputEnd": {
        const blocks = leaf.blocks;
        if (blocks.length === 0) return;
        const lastIdx = blocks.length - 1;
        // Small captures (the common case) decode inline; large ones decode
        // asynchronously so the prompt's return doesn't hitch the input.
        const large = isLargeB64(ev.outputB64);
        const output = !large && ev.outputB64 ? b64ToString(ev.outputB64) : null;
        setTabs(tIdx, "leaves", leafId, "blocks", lastIdx, {
          status: "done",
          finishedAt: Date.now(),
          exitCode: ev.exitCode,
          output,
        });
        if (large) {
          const blockId = blocks[lastIdx].id;
          void b64ToStringAsync(ev.outputB64!).then((decoded) => {
            const l = locateBlock(tabId, leafId, blockId);
            if (l) {
              setTabs(l.tIdx, "leaves", leafId, "blocks", l.bIdx, "output", decoded);
            }
            if (panelVisible()) maybeAutoExplain(tabId, leafId, blockId);
          });
        } else if (panelVisible()) {
          maybeAutoExplain(tabId, leafId, blocks[lastIdx].id);
        }
        // Rich history: the command + the context it ran in.
        {
          const l = tabs[tIdx].leaves[leafId];
          const b = l?.blocks[lastIdx];
          const cmd = (b?.command ?? "").trim();
          const startCtx = commandStartCtx.get(leafId);
          commandStartCtx.delete(leafId);
          if (l && b && cmd) {
            void historyAppend({
              cmd: b.command!,
              cwd: startCtx ? startCtx.cwd : l.cwd,
              exit: ev.exitCode,
              ts: b.startedAt,
              dur: Date.now() - b.startedAt,
              branch: startCtx ? startCtx.branch : l.gitBranch ?? null,
            }).catch(() => {});
            // An ssh/mosh session that dropped (ssh exits 255 on network
            // errors): offer to reconnect in place.
            if (ev.exitCode === 255 && isRemoteSessionCommand(cmd)) {
              setTabs(tIdx, "leaves", leafId, "sshLost", cmd);
            }
          }
          // The command may have switched branch (checkout, rebase…).
          refreshGit(tabId, leafId);
        }
        const runStart = commandRunStart.get(leafId);
        commandRunStart.delete(leafId);
        if (runStart) {
          notifyCommandDone(
            tabs[tIdx].leaves[leafId].blocks[lastIdx]?.command ?? null,
            ev.exitCode,
            Date.now() - runStart
          );
        }
        break;
      }
      case "promptEnd":
        break;
    }
  };

  /** Re-read the git branch of a pane's cwd (cheap: reads .git/HEAD). */
  const refreshGit = (tabId: number, leafId: number) => {
    const tIdx = tabIndex(tabId);
    const cwd = tabs[tIdx]?.leaves[leafId]?.cwd;
    if (tIdx === -1 || !cwd || tabs[tIdx].leaves[leafId]?.remote) return;
    gitInfo(cwd)
      .then((g) => {
        const i = tabIndex(tabId);
        const l = tabs[i]?.leaves[leafId];
        if (!l || l.cwd !== cwd) return; // moved on meanwhile
        const branch = g?.branch ?? null;
        if (l.gitBranch !== branch) setTabs(i, "leaves", leafId, "gitBranch", branch);
      })
      .catch(() => {});
  };

  /** Branch shown on a tab: its active pane's — hidden while that pane runs
   *  an ssh session (the branch is the LOCAL one, misleading there). */
  const tabBranch = (tab: TabState): string | null => {
    if (config.behavior?.showGitBranch === false) return null;
    const l = tab.leaves[tab.activeLeafId];
    if (!l || l.remote || !l.gitBranch) return null;
    const last = l.blocks[l.blocks.length - 1];
    if (last?.status === "running" && isRemoteSessionCommand(last.command)) return null;
    return l.gitBranch;
  };

  const handleCwd = (tabId: number, leafId: number, cwd: string) => {
    const tIdx = tabIndex(tabId);
    if (tIdx === -1) return;
    // Always record each pane's cwd so the session can be restored to it.
    if (tabs[tIdx].leaves[leafId]) {
      setTabs(tIdx, "leaves", leafId, "cwd", cwd);
      refreshGit(tabId, leafId);
    }
    // SSH tabs keep their host as title — don't overwrite with the local cwd.
    if (tabs[tIdx].lockTitle) return;
    // Only update the tab title when this is the active leaf of the tab.
    if (tabs[tIdx].activeLeafId !== leafId) return;
    const home = userHome();
    let label = cwd;
    if (home && cwd === home) label = "~";
    else if (home && cwd.startsWith(home + "/"))
      label = "~/" + cwd.slice(home.length + 1);
    const basename = label.split("/").filter(Boolean).pop() || label;
    setTabs(tIdx, "title", basename);
  };

  const closeSearch = (refocusTerminal: boolean) => {
    setSearchOpen(false);
    setSearchQuery("");
    if (refocusTerminal) focusActiveTerminal();
  };

  return { visibleBlocks, attachMarkerToLatestBlock, scrollToBlock, insertIntoActiveTerminal, navigateBlocks, exitNavMode, insertSelectedBlock, dismissBlockAi, removeBlock, handleBlock, tabBranch, handleCwd, closeSearch };
}
