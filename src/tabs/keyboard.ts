// Remappable shortcuts and the single window-level keydown handler (capture
// phase). A consumed shortcut must not also reach xterm / the shell.

import { createMemo, onCleanup, onMount } from "solid-js";
import { isHelpPopoverOpen } from "../BlocksPanel";
import { isQuickSelectActive } from "../quickSelect";
import { ACTIONS, comboToAction, eventToCombo, modKey, resolveBindings, type ActionId } from "../keybindings";
import type { ConfigState } from "./configState";
import type { TabsStoreState } from "./store";
import type { UiState } from "./ui";
import type { LeafRegistryState } from "./leafRegistry";
import type { TabOpsState } from "./tabOps";
import type { PaneOpsState } from "./paneOps";
import type { BlocksState } from "./blocks";
import type { WorkspacesState } from "./workspaces";
export type KeyboardState = ReturnType<typeof useKeyboard>;

export function useKeyboard(ctx: ConfigState & TabsStoreState & UiState & LeafRegistryState & TabOpsState & PaneOpsState & BlocksState & WorkspacesState) {
  const { activeId, activeLeaf, addTab, adjustFontSize, blockNavMode, closeActivePane, closeConfirm, config, confirmClose, copyActiveSelection, exitNavMode, insertSelectedBlock, leafAltScreenFns, leafQuickSelectFns, leafSearchFns, navigateBlocks, navigatePane, openPalette, openWorkspace, panelVisible, pasteIntoPane, persistConfig, recordingAction, resetFontSize, setActiveId, setBlockNavMode, setCloseConfirm, setConfig, setPanelVisible, setRecordingAction, setSearchOpen, setSettingsOpen, setSshOpen, setWorkflowsOpen, setWsConfirm, settingsOpen, splitActivePane, tabIndex, tabs, wsConfirm } = ctx;
  // --- Remappable shortcuts ---

  const cycleTab = (dir: number) => {
    if (tabs.length < 2) return;
    const idx = tabIndex(activeId());
    if (idx === -1) return;
    setActiveId(tabs[(idx + dir + tabs.length) % tabs.length].id);
  };

  // Each action does its own preventDefault so a no-op (e.g. search with no
  // blocks) still flows through to the terminal.
  // A consumed shortcut must not ALSO reach xterm / the shell: preventDefault
  // alone leaves the event propagating to xterm's own key handler.
  const consume = (e: KeyboardEvent) => {
    e.preventDefault();
    e.stopImmediatePropagation();
  };

  const actionHandlers: Record<ActionId, (e: KeyboardEvent) => void> = {
    newTab: (e) => {
      consume(e);
      addTab();
    },
    closeTab: (e) => {
      consume(e);
      closeActivePane();
    },
    nextTab: (e) => {
      consume(e);
      cycleTab(1);
    },
    prevTab: (e) => {
      consume(e);
      cycleTab(-1);
    },
    splitH: (e) => {
      consume(e);
      splitActivePane("row");
    },
    splitV: (e) => {
      consume(e);
      splitActivePane("column");
    },
    togglePanel: (e) => {
      consume(e);
      setPanelVisible(!panelVisible());
    },
    search: (e) => {
      const leaf = activeLeaf();
      if (!leaf || leaf.blocks.length === 0) return;
      consume(e);
      if (!panelVisible()) setPanelVisible(true);
      setSearchOpen(true);
    },
    termSearch: (e) => {
      const leaf = activeLeaf();
      if (!leaf) return;
      consume(e);
      leafSearchFns.get(leaf.id)?.();
    },
    quickSelect: (e) => {
      const leaf = activeLeaf();
      if (!leaf) return;
      consume(e);
      leafQuickSelectFns.get(leaf.id)?.();
    },
    paletteAI: (e) => {
      consume(e);
      openPalette("");
    },
    history: (e) => {
      consume(e);
      openPalette("!");
    },
    workflows: (e) => {
      consume(e);
      setWorkflowsOpen(true);
    },
    ssh: (e) => {
      consume(e);
      setSshOpen(true);
    },
    copy: (e) => {
      consume(e);
      copyActiveSelection();
    },
    paste: (e) => {
      consume(e);
      const leaf = activeLeaf();
      if (leaf) pasteIntoPane(leaf.id);
    },
    settings: (e) => {
      consume(e);
      setSettingsOpen(true);
    },
  };

  const reverseBindings = createMemo(() =>
    comboToAction(resolveBindings(config.keybindings))
  );

  /** Assign a combo to an action, clearing it from any other action first. */
  const applyBinding = (id: ActionId, combo: string) => {
    for (const a of ACTIONS) {
      if (a.id !== id && reverseBindings()[combo] === a.id) {
        setConfig("keybindings", a.id, "");
      }
    }
    setConfig("keybindings", id, combo);
    persistConfig();
  };

  const resetBindings = () => {
    setConfig("keybindings", {});
    persistConfig();
  };

  const onKeyDown = (e: KeyboardEvent) => {
    // Quick select owns the keyboard (its own capture listener handles keys).
    if (isQuickSelectActive()) return;
    // The blocks panel's help popover closes itself on Escape (its listener
    // sits on document, after this window-level one): step aside for it.
    if (e.key === "Escape" && isHelpPopoverOpen()) return;
    // While the settings modal is open it captures the keyboard. If a shortcut
    // is being rebound, the next combo is recorded; otherwise Esc closes it and
    // everything else flows through to its inputs (no app shortcuts fire).
    if (settingsOpen()) {
      const rec = recordingAction();
      if (rec) {
        consume(e);
        if (e.key === "Escape") {
          setRecordingAction(null);
        } else if (!["Control", "Shift", "Alt", "Meta"].includes(e.key)) {
          // Require a real modifier so we can't bind a bare key (which would
          // hijack normal typing).
          if (e.ctrlKey || e.altKey || e.metaKey) {
            const combo = eventToCombo(e);
            if (combo) {
              applyBinding(rec, combo);
              setRecordingAction(null);
            }
          }
        }
        return;
      }
      if (e.key === "Escape") {
        consume(e);
        setSettingsOpen(false);
      }
      return;
    }

    // The "a command is still running" confirmation is modal: it owns the
    // keyboard entirely, so no shortcut fires and nothing leaks to the shell
    // behind the overlay while the question is on screen.
    if (closeConfirm()) {
      consume(e);
      if (e.key === "Escape") setCloseConfirm(null);
      else if (e.key === "Enter") confirmClose();
      return;
    }

    // Same for the "run this workspace's commands?" question.
    const pendingWs = wsConfirm();
    if (pendingWs) {
      consume(e);
      if (e.key === "Escape") setWsConfirm(null);
      else if (e.key === "Enter") {
        setWsConfirm(null);
        void openWorkspace(pendingWs, !e.shiftKey);
      }
      return;
    }

    const target = e.target as HTMLElement | null;
    const inField =
      !!target &&
      (target.tagName === "INPUT" ||
        target.tagName === "TEXTAREA" ||
        target.isContentEditable);
    // All the shortcuts Lume handles that need to bypass xterm even when its
    // helper textarea has focus. Anything not on this list flows through to
    // the terminal normally (so the shell's own Ctrl+C / Ctrl+R / etc still
    // work).
    const combo = eventToCombo(e);
    const isBound = !!(combo && reverseBindings()[combo]);
    // Layout-special keys that aren't remappable but must still bypass xterm.
    const isSpecial =
      (e.altKey &&
        !e.ctrlKey &&
        !e.shiftKey &&
        e.key.startsWith("Arrow")) ||
      (modKey(e) &&
        !e.shiftKey &&
        /^(?:Digit|Numpad)[0-9]$/.test(e.code)) ||
      (modKey(e) && (e.key === "+" || e.key === "=" || e.key === "-")) ||
      (modKey(e) &&
        !e.shiftKey &&
        (e.key === "ArrowUp" || e.key === "ArrowDown"));
    const isOurShortcut = isBound || isSpecial;
    if (inField && !isOurShortcut) {
      return;
    }

    if (blockNavMode()) {
      if (e.key === "ArrowUp" || e.key === "ArrowDown") {
        consume(e);
        navigateBlocks(e.key === "ArrowUp" ? -1 : 1);
        return;
      }
      if (e.key === "Enter") {
        consume(e);
        insertSelectedBlock();
        return;
      }
      if (e.key === "Escape") {
        consume(e);
        exitNavMode(true);
        return;
      }
      exitNavMode(false);
    }

    // Alt+arrows navigate between panes (works without Ctrl). We
    // stopImmediatePropagation so xterm doesn't also receive the key (some
    // shells interpret Alt+arrow as word-jump, which is annoying when the user
    // wanted to focus a sibling pane).
    if (e.altKey && !e.ctrlKey && !e.shiftKey) {
      if (e.key === "ArrowLeft") {
        consume(e);
        navigatePane("left");
        return;
      }
      if (e.key === "ArrowRight") {
        consume(e);
        navigatePane("right");
        return;
      }
      if (e.key === "ArrowUp") {
        consume(e);
        navigatePane("up");
        return;
      }
      if (e.key === "ArrowDown") {
        consume(e);
        navigatePane("down");
        return;
      }
    }

    // Remappable app shortcuts, dispatched from the keybindings config.
    if (combo) {
      const action = reverseBindings()[combo];
      if (action) {
        actionHandlers[action](e);
        return;
      }
    }

    // Cmd on macOS, Ctrl elsewhere — the tab/zoom shortcuts below follow the
    // platform convention just like the remappable ones above.
    if (!modKey(e)) return;

    // Go to tab N — matched on the PHYSICAL key (e.code) so it works on AZERTY
    // and other layouts where the number row needs Shift for digits.
    const tabDigit = /^(?:Digit|Numpad)([1-9])$/.exec(e.code);
    if (!e.shiftKey && tabDigit) {
      consume(e);
      const i = Number(tabDigit[1]) - 1;
      if (i < tabs.length) setActiveId(tabs[i].id);
      return;
    }

    // Zoom text size. Reset on the physical 0 key; +/-/= for in/out. Digit keys
    // were already handled above (so Ctrl+6 on AZERTY = tab 6, not zoom).
    // stopImmediatePropagation so xterm doesn't forward the key to the shell.
    if (e.code === "Digit0" || e.code === "Numpad0") {
      consume(e);
      resetFontSize();
      return;
    }
    if (e.key === "+" || e.key === "=") {
      consume(e);
      adjustFontSize(1);
      return;
    }
    if (e.key === "-") {
      consume(e);
      adjustFontSize(-1);
      return;
    }

    if (!e.shiftKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
      const leaf = activeLeaf();
      if (!leaf || leaf.blocks.length === 0) return;
      // A fullscreen app (nano, vim, htop…) owns the keyboard: let Ctrl+↑/↓
      // flow through to the terminal instead of hijacking it for block nav.
      if (leafAltScreenFns.get(leaf.id)?.()) return;
      consume(e);
      setBlockNavMode(true);
      navigateBlocks(e.key === "ArrowUp" ? -1 : 1);
      return;
    }
  };

  // Registered on mount, before the children's own listeners: Tabs must see
  // keydown (capture, window) before xterm does.
  onMount(() => {
    window.addEventListener("keydown", onKeyDown, true);
    onCleanup(() => window.removeEventListener("keydown", onKeyDown, true));
  });

  return { resetBindings };
}
