import { createEffect, createSignal } from "solid-js";
import { homeDir } from "@tauri-apps/api/path";
import type { Block } from "../blocks";

/** Latches true the first time `open` becomes true (keeps a lazy dialog
 *  mounted afterwards so its close handling and state behave as before). */
export function everOpened(open: () => boolean): () => boolean {
  const [seen, setSeen] = createSignal(false);
  createEffect(() => {
    if (open()) setSeen(true);
  });
  return seen;
}

// User home dir (to abbreviate cwd → ~ in tab titles), resolved once at load.
let _userHome = "";
export const userHome = () => _userHome;
homeDir()
  .then((h) => (_userHome = h.replace(/\/$/, "")))
  .catch(() => {});

// A "real" block is one that ran an actual command. Bare prompts (Enter on an
// empty line → command "" / null) are noise and never shown or navigated.
export const hasCommand = (b: Block) => (b.command ?? "").trim() !== "";
