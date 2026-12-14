// AI on command blocks: provider status, explain / follow-up / cancel, the
// requestId -> block map, and the ai:chunk / ai:done / ai:error listeners
// (plus the plan-usage listener, started alongside).

import { createEffect, createResource, createSignal, onCleanup, onMount } from "solid-js";
import { createDebounced } from "../debounce";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { aiCancel, aiChat, aiErrorText, aiExplainBlock, aiStatus, type AiChunkEvent, type AiDoneEvent, type AiErrorEvent, type AiRedactedEvent, type AiStatus, type BlockContext, type ChatMessage } from "../ai";
import { listenUsage, refreshPlanUsage, resetPlanUsage, startPlanPolling } from "../usage";
import { t } from "../i18n";
import { hasCommand } from "./util";
import { plainOutput } from "../blocks";
import type { ConfigState } from "./configState";
import type { TabsStoreState } from "./store";
export type BlockAiState = ReturnType<typeof useBlockAi>;

export function useBlockAi(ctx: ConfigState & TabsStoreState) {
  const { config, setTabs, tabIndex, tabs } = ctx;
  const [ai, { refetch: refetchAi }] = createResource<AiStatus>(aiStatus);
  // Human-facing name of the active AI provider (for the blocks panel / labels).
  const aiProviderLabel = () => {
    const p = ai()?.provider;
    return p === "codex" ? "Codex" : p === "custom" ? "AI" : "Claude";
  };

  // Which extra context "explain this block" sends — opt-in, remembered.
  const [aiContext, setAiContext] = createSignal<{ env: boolean; prev: boolean }>(
    (() => {
      try {
        const v = JSON.parse(localStorage.getItem("lume.ai.ctx") ?? "null");
        if (v && typeof v === "object") return { env: !!v.env, prev: !!v.prev };
      } catch {}
      return { env: false, prev: false };
    })()
  );
  createEffect(() => {
    try {
      localStorage.setItem("lume.ai.ctx", JSON.stringify(aiContext()));
    } catch {}
  });

  // requestId -> block identity, registered when an ai request starts and
  // dropped when it ends: every streamed chunk is an O(1) lookup instead of a
  // scan over all blocks of all tabs.
  const aiRequests = new Map<
    number,
    { tabId: number; leafId: number; blockId: number }
  >();

  // ai:redacted is emitted by the backend right after the request starts,
  // typically BEFORE aiExplainBlock/aiChat resolves and the requestId is
  // registered: park the count until then.
  const pendingRedacted = new Map<number, number>();
  const registerRequest = (
    requestId: number,
    tabId: number,
    leafId: number,
    blockId: number
  ) => {
    aiRequests.set(requestId, { tabId, leafId, blockId });
    const n = pendingRedacted.get(requestId);
    pendingRedacted.delete(requestId);
    const l = locateBlock(tabId, leafId, blockId);
    if (l && n) setTabs(l.tIdx, "leaves", leafId, "blocks", l.bIdx, "ai", "redacted", n);
  };

  // Resolve a streaming ai requestId to current (tabIdx, leafId, blockIdx).
  const findBlockByRequest = (
    requestId: number
  ): { tabIdx: number; leafId: number; blockIdx: number } | null => {
    const r = aiRequests.get(requestId);
    if (!r) return null;
    const l = locateBlock(r.tabId, r.leafId, r.blockId);
    if (!l || l.block.ai?.requestId !== requestId) {
      aiRequests.delete(requestId);
      return null;
    }
    return { tabIdx: l.tIdx, leafId: r.leafId, blockIdx: l.bIdx };
  };

  // Blocks and tabs can shift while an ai call is in flight (block removed,
  // MAX_BLOCKS_PER_LEAF eviction, tab reorder): indices captured before an
  // await go stale and would write the ai state onto a NEIGHBOUR block —
  // always re-resolve by id right before touching the store.
  const locateBlock = (tabId: number, leafId: number, blockId: number) => {
    const tIdx = tabIndex(tabId);
    if (tIdx === -1) return null;
    const leaf = tabs[tIdx].leaves[leafId];
    if (!leaf) return null;
    const bIdx = leaf.blocks.findIndex((b) => b.id === blockId);
    if (bIdx === -1) return null;
    return { tIdx, bIdx, block: leaf.blocks[bIdx] };
  };

  const explainBlock = async (
    tabId: number,
    leafId: number,
    blockId: number,
    mode: "failure" | null = null
  ) => {
    const loc = locateBlock(tabId, leafId, blockId);
    if (!loc) return;
    const block = loc.block;
    if (!block.command) return;

    const existing = block.ai;
    if (
      existing &&
      existing.status === "streaming" &&
      existing.requestId !== null
    ) {
      try {
        await aiCancel(existing.requestId);
      } catch {}
    }

    {
      const l = locateBlock(tabId, leafId, blockId);
      if (!l) return;
      setTabs(l.tIdx, "leaves", leafId, "blocks", l.bIdx, "ai", {
        status: "streaming",
        response: "",
        requestId: null,
        error: null,
        history: [],
        redacted: 0,
        failure: mode === "failure",
      });
    }

    // Opt-in context (toggles at the bottom of the blocks panel).
    const ctx = aiContext();
    let context: BlockContext | null = null;
    if (ctx.env || ctx.prev) {
      const leaf = tabs[loc.tIdx]?.leaves[leafId];
      context = {};
      if (ctx.env && leaf) {
        context.cwd = leaf.remote ? null : leaf.cwd;
        context.branch = leaf.gitBranch ?? null;
      }
      if (ctx.prev && leaf) {
        const idx = leaf.blocks.findIndex((b) => b.id === blockId);
        for (let j = idx - 1; j >= 0; j--) {
          const p = leaf.blocks[j];
          if (hasCommand(p)) {
            context.previous = {
              command: p.command!,
              output: p.output ? plainOutput(p.output).slice(-4000) : null,
              exitCode: p.exitCode,
            };
            break;
          }
        }
      }
    }

    try {
      const requestId = await aiExplainBlock({
        command: block.command,
        output: block.output ? plainOutput(block.output) : block.output,
        exitCode: block.exitCode ?? 0,
        context,
        mode,
      });
      const l = locateBlock(tabId, leafId, blockId);
      if (!l || !l.block.ai) {
        aiCancel(requestId).catch(() => {});
        return;
      }
      setTabs(l.tIdx, "leaves", leafId, "blocks", l.bIdx, "ai", "requestId", requestId);
      registerRequest(requestId, tabId, leafId, blockId);
    } catch (e) {
      const l = locateBlock(tabId, leafId, blockId);
      if (!l || !l.block.ai) return;
      setTabs(l.tIdx, "leaves", leafId, "blocks", l.bIdx, "ai", {
        status: "error",
        error: aiErrorText(String(e)),
      });
    }
  };

  const followUpBlock = async (
    tabId: number,
    leafId: number,
    blockId: number,
    question: string
  ) => {
    if (!question.trim()) return;
    const loc = locateBlock(tabId, leafId, blockId);
    if (!loc) return;
    const block = loc.block;
    const existingAi = block.ai;
    if (!existingAi || existingAi.status === "streaming") return;

    const seed: ChatMessage = {
      role: "user",
      content: [
        t("ai.seedHeader"),
        `${t("ai.seedCommand")}${block.command ?? ""}`,
        block.output ? `${t("ai.seedOutput")}\n${plainOutput(block.output)}` : "",
        `${t("ai.seedExitCode")}${block.exitCode ?? 0}`,
        "",
        t("ai.seedAsk"),
      ]
        .filter(Boolean)
        .join("\n"),
    };

    const history: ChatMessage[] = [...existingAi.history];
    if (
      existingAi.status === "done" &&
      existingAi.response.trim() &&
      (history.length === 0 ||
        history[history.length - 1].role !== "assistant" ||
        history[history.length - 1].content !== existingAi.response)
    ) {
      history.push({ role: "assistant", content: existingAi.response });
    }

    const messages: ChatMessage[] = [
      seed,
      ...history,
      { role: "user", content: question.trim() },
    ];

    setTabs(loc.tIdx, "leaves", leafId, "blocks", loc.bIdx, "ai", {
      status: "streaming",
      response: "",
      requestId: null,
      error: null,
      redacted: 0,
      history: [...history, { role: "user", content: question.trim() }],
    });

    try {
      const requestId = await aiChat(messages);
      const l = locateBlock(tabId, leafId, blockId);
      if (!l || !l.block.ai) {
        aiCancel(requestId).catch(() => {});
        return;
      }
      setTabs(l.tIdx, "leaves", leafId, "blocks", l.bIdx, "ai", "requestId", requestId);
      registerRequest(requestId, tabId, leafId, blockId);
    } catch (e) {
      const l = locateBlock(tabId, leafId, blockId);
      if (!l || !l.block.ai) return;
      setTabs(l.tIdx, "leaves", leafId, "blocks", l.bIdx, "ai", {
        status: "error",
        error: aiErrorText(String(e)),
      });
    }
  };

  // Auto-explain: at most one per AUTO_EXPLAIN_GAP_MS and per pane.
  const AUTO_EXPLAIN_GAP_MS = 30_000;
  const AUTO_EXPLAIN_MAX_RUN_MS = 10 * 60_000;
  const lastAutoExplain = new Map<number, number>();

  /** Called when a block finishes: explains it if it failed (not Ctrl+C,
   *  not a long run) and the setting is on. The caller checks the blocks
   *  panel is open — that is where the answer lands. */
  const maybeAutoExplain = (tabId: number, leafId: number, blockId: number) => {
    if (!config.ai?.autoExplainFailures || !ai()?.available) return;
    const loc = locateBlock(tabId, leafId, blockId);
    if (!loc) return;
    const b = loc.block;
    if (b.status !== "done" || !b.command || b.ai) return;
    if (b.exitCode === null || b.exitCode === 0 || b.exitCode === 130) return;
    if ((b.finishedAt ?? Date.now()) - b.startedAt >= AUTO_EXPLAIN_MAX_RUN_MS) return;
    const now = Date.now();
    if (now - (lastAutoExplain.get(leafId) ?? 0) < AUTO_EXPLAIN_GAP_MS) return;
    lastAutoExplain.set(leafId, now);
    void explainBlock(tabId, leafId, blockId, "failure");
  };

  const cancelBlockAi = async (
    tabId: number,
    leafId: number,
    blockId: number
  ) => {
    const loc = locateBlock(tabId, leafId, blockId);
    if (!loc) return;
    const ai = loc.block.ai;
    if (ai?.requestId !== null && ai?.requestId !== undefined) {
      aiRequests.delete(ai.requestId);
      try {
        await aiCancel(ai.requestId);
      } catch {}
    }
    const l = locateBlock(tabId, leafId, blockId);
    if (!l) return;
    setTabs(l.tIdx, "leaves", leafId, "blocks", l.bIdx, "ai", null);
  };

  // Re-check AI availability when the active provider changes (claude → codex →
  // custom), so the palette/blocks enable/disable for the newly selected CLI.
  // customCommand is a free-text field: debounce it so typing doesn't re-probe
  // the CLI and refresh the usage pill on every character.
  const aiCustomCommand = createDebounced(() => config.ai?.customCommand ?? "", 500);
  createEffect(() => {
    config.ai?.provider;
    aiCustomCommand();
    refetchAi();
    // The usage pill follows the provider too: clear the old numbers before
    // asking the new one, so no stale ring survives the switch.
    resetPlanUsage();
    void refreshPlanUsage(0);
  });

  let unlistenAiChunk: UnlistenFn | undefined;
  let unlistenAiDone: UnlistenFn | undefined;
  let unlistenAiError: UnlistenFn | undefined;
  let unlistenAiRedacted: UnlistenFn | undefined;
  let unlistenUsage: UnlistenFn | undefined;

  onMount(async () => {
    // Registered before the awaits below so it keeps a valid reactive owner
    // (past the first `await` the owner is gone). The unlisten vars it closes
    // over are populated by the awaits and set by the time cleanup runs.
    onCleanup(() => {
      unlistenAiChunk?.();
      unlistenAiDone?.();
      unlistenAiError?.();
      unlistenAiRedacted?.();
      unlistenUsage?.();
    });

    unlistenAiChunk = await listen<AiChunkEvent>("ai:chunk", (e) => {
      const loc = findBlockByRequest(e.payload.requestId);
      if (!loc) return;
      setTabs(
        loc.tabIdx,
        "leaves",
        loc.leafId,
        "blocks",
        loc.blockIdx,
        "ai",
        "response",
        (r) => (r ?? "") + e.payload.delta
      );
    });

    unlistenAiRedacted = await listen<AiRedactedEvent>("ai:redacted", (e) => {
      const loc = findBlockByRequest(e.payload.requestId);
      if (!loc) {
        pendingRedacted.set(e.payload.requestId, e.payload.count);
        return;
      }
      setTabs(loc.tabIdx, "leaves", loc.leafId, "blocks", loc.blockIdx, "ai", "redacted", e.payload.count);
    });

    unlistenAiDone = await listen<AiDoneEvent>("ai:done", (e) => {
      const loc = findBlockByRequest(e.payload.requestId);
      aiRequests.delete(e.payload.requestId);
      pendingRedacted.delete(e.payload.requestId);
      if (!loc) return;
      const block = tabs[loc.tabIdx].leaves[loc.leafId].blocks[loc.blockIdx];
      const ai = block.ai;
      if (ai && ai.response.trim()) {
        const last = ai.history[ai.history.length - 1];
        const alreadyThere =
          last?.role === "assistant" && last?.content === ai.response;
        if (!alreadyThere) {
          const next: ChatMessage = {
            role: "assistant",
            content: ai.response,
          };
          setTabs(
            loc.tabIdx,
            "leaves",
            loc.leafId,
            "blocks",
            loc.blockIdx,
            "ai",
            "history",
            (h) => [...(h ?? []), next]
          );
        }
      }
      setTabs(
        loc.tabIdx,
        "leaves",
        loc.leafId,
        "blocks",
        loc.blockIdx,
        "ai",
        "status",
        "done"
      );
    });

    unlistenUsage = await listenUsage();
    // The plan ring must be filled from launch, not from the first hover.
    onCleanup(startPlanPolling());

    unlistenAiError = await listen<AiErrorEvent>("ai:error", (e) => {
      const loc = findBlockByRequest(e.payload.requestId);
      aiRequests.delete(e.payload.requestId);
      pendingRedacted.delete(e.payload.requestId);
      if (!loc) return;
      setTabs(loc.tabIdx, "leaves", loc.leafId, "blocks", loc.blockIdx, "ai", {
        status: "error",
        error: aiErrorText(e.payload.message),
      });
    });

  });

  return { ai, aiProviderLabel, aiContext, setAiContext, locateBlock, explainBlock, followUpBlock, cancelBlockAi, maybeAutoExplain };
}
