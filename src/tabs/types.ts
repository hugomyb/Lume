import type { LeafData, TreeNode } from "../panes";

export type TabState = {
  id: number;
  title: string;
  tree: TreeNode;
  leaves: Record<number, LeafData>;
  activeLeafId: number;
  /** When set, OSC 7 cwd updates don't rewrite the tab title — used for SSH
   *  tabs whose title is the host (the local shell's cwd is irrelevant, and the
   *  remote shell won't emit OSC 7). */
  lockTitle?: boolean;
};

export const MAX_PANES_PER_TAB = 4;
/** Cap on command blocks kept per pane — bounds memory on long-lived sessions. */
export const MAX_BLOCKS_PER_LEAF = 1000;

/** What "save as workspace" captures: the active tab, or every tab. */
export type WsScope = "tab" | "all";

export type LayoutKind =
  | "single"
  | "sideBySide"
  | "stacked"
  | "grid2x2"
  | "mainPlusSide"
  | "tripleColumn";
