// Remote control: this Lume as a server (status polling, tab list published
// to clients, LAN/tunnel toggles) and as a client (terminals of other Lumes).

import { createEffect, createMemo, on, createSignal, onCleanup, onMount } from "solid-js";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { remoteInstallCloudflared, remoteSetTabs, remoteSetTarget, remoteStart, remoteStatus, remoteStop, type RemoteClientTabs, type RemoteInfo } from "../remote";
import { t } from "../i18n";
import { leafIds } from "../panes";
import { makeEmptyTab } from "./session";
import type { ConfigState } from "./configState";
import type { TabsStoreState } from "./store";
import type { UiState } from "./ui";
export type RemoteControlState = ReturnType<typeof useRemoteControl>;

export function useRemoteControl(ctx: ConfigState & TabsStoreState & UiState) {
  const { activeLeaf, config, flashToast, setActiveId, setRemoteDialogOpen, setTabs, tabs } = ctx;
  /** Terminals offered by the remote Lumes this one is a client of, keyed by
   *  the local session (pty) id of the pane showing them. */
  const [remoteClientTabs, setRemoteClientTabs] = createSignal<
    Record<number, RemoteClientTabs>
  >({});

  // When a remote client taps "+", point THAT connection at the new tab once
  // its pty spawns (a freshly-created leaf has ptyId === null for a moment).
  const [remoteFocus, setRemoteFocus] = createSignal<{
    tabId: number;
    conn: number | null;
  } | null>(null);
  createEffect(() => {
    const f = remoteFocus();
    if (f === null) return;
    const tab = tabs.find((t) => t.id === f.tabId);
    const pid = tab?.leaves[tab.activeLeafId]?.ptyId;
    if (typeof pid === "number") {
      void remoteSetTarget(pid, f.conn).catch(() => {});
      setRemoteFocus(null);
    }
  });

  const [remoteInfo, setRemoteInfo] = createSignal<RemoteInfo | null>(null);
  let remotePollTimer: ReturnType<typeof setInterval> | undefined;
  const stopRemotePoll = () => {
    if (remotePollTimer) clearInterval(remotePollTimer);
    remotePollTimer = undefined;
  };

  // Publish the tab list to remote clients so the phone can switch terminals.
  // The phone picks its own target (decoupled from the desktop's focus); the
  // initial target is set when remote control starts. Gated on the server
  // actually running: every cd/title change re-runs this effect, and most
  // sessions never start the remote — don't cross the IPC for nothing. When
  // `running` flips true the effect re-runs and pushes the current list.
  // remoteInfo is replaced by a fresh object every 2 s while polling; reading
  // only this boolean keeps the effect below from re-running on each poll.
  const remoteRunning = createMemo(() => !!remoteInfo()?.running);
  let lastRemoteTabs = "";
  createEffect(() => {
    if (!remoteRunning()) {
      lastRemoteTabs = "";
      return;
    }
    // Every pane is reachable (not just each tab's focused one). Panes that
    // are themselves a client of another Lume are never re-shared.
    const list: { id: number; title: string }[] = [];
    for (const t of tabs) {
      const ids = leafIds(t.tree);
      ids.forEach((lid, i) => {
        const l = t.leaves[lid];
        if (!l || l.remote || typeof l.ptyId !== "number") return;
        list.push({
          id: l.ptyId,
          title: ids.length > 1 ? `${t.title} · ${i + 1}` : t.title,
        });
      });
    }
    const key = JSON.stringify(list);
    if (key === lastRemoteTabs) return;
    lastRemoteTabs = key;
    void remoteSetTabs(list).catch(() => {});
  });
  // Live refresh of the connected-clients count + tunnel URL while running.
  const refreshRemote = async () => {
    try {
      const s = await remoteStatus();
      setRemoteInfo(s);
      if (!s.running) stopRemotePoll();
    } catch {
      stopRemotePoll();
    }
  };
  const startRemoteControl = async () => {
    try {
      const status = await remoteStatus();
      const port = config.remote?.port || 4530;
      const info = status.running
        ? status
        : await remoteStart(
            port,
            status.tunnelAvailable &&
              (config.remote?.autoTunnel !== false || config.remote?.lanAccess === false)
          );
      setRemoteInfo(info);
      void remoteSetTarget(activeLeaf()?.ptyId ?? null);
      setRemoteDialogOpen(true);
      if (!remotePollTimer) remotePollTimer = setInterval(refreshRemote, 2000);
    } catch (e) {
      console.error("remote start", e);
    }
  };
  // lanAccess is read by the backend when the server starts: restart a running
  // server (after the config save debounce) so the toggle takes effect now.
  createEffect(
    on(
      () => config.remote?.lanAccess,
      (v, prev) => {
        if (v === prev || !remoteRunning()) return;
        const h = setTimeout(async () => {
          try {
            await remoteStop();
            const st = await remoteStatus();
            setRemoteInfo(
              await remoteStart(
                config.remote?.port || 4530,
                st.tunnelAvailable &&
                  (config.remote?.autoTunnel !== false || config.remote?.lanAccess === false)
              )
            );
          } catch (e) {
            console.error("remote restart", e);
          }
        }, 800);
        onCleanup(() => clearTimeout(h));
      },
      { defer: true }
    )
  );
  const stopRemoteControl = async () => {
    stopRemotePoll();
    try {
      setRemoteInfo(await remoteStop());
    } catch (e) {
      console.error("remote stop", e);
    }
    setRemoteDialogOpen(false);
  };
  // Install cloudflared then re-arm the remote with a public tunnel.
  const [remoteInstalling, setRemoteInstalling] = createSignal(false);
  const enableTunnel = async () => {
    if (remoteInstalling()) return;
    setRemoteInstalling(true);
    try {
      // Already installed (auto-tunnel turned off in settings): just restart
      // the share with the tunnel on.
      if (!remoteInfo()?.tunnelAvailable) await remoteInstallCloudflared();
      await remoteStop();
      const port = config.remote?.port || 4530;
      const info = await remoteStart(port, true);
      setRemoteInfo(info);
      void remoteSetTarget(activeLeaf()?.ptyId ?? null);
      if (!remotePollTimer) remotePollTimer = setInterval(refreshRemote, 2000);
    } catch (e) {
      console.error("install cloudflared", e);
    } finally {
      setRemoteInstalling(false);
    }
  };
  onCleanup(stopRemotePoll);

  // Same as addTab, but flags the new tab so the remote client that asked
  // for it follows it.
  const addTabFromRemote = (conn: number | null) => {
    const tab = makeEmptyTab();
    setTabs((prev) => [...prev, tab]);
    setActiveId(tab.id);
    setRemoteFocus({ tabId: tab.id, conn });
  };

  let unlistenRemoteNewTab: UnlistenFn | undefined;
  let unlistenRemotePaired: UnlistenFn | undefined;
  let unlistenRemoteClientTabs: UnlistenFn | undefined;

  onMount(async () => {
    // Registered before the awaits below (see useBlockAi).
    onCleanup(() => {
      unlistenRemoteNewTab?.();
      unlistenRemotePaired?.();
      unlistenRemoteClientTabs?.();
    });

    unlistenRemoteNewTab = await listen<{ conn?: number }>("remote:new-tab", (e) =>
      addTabFromRemote(typeof e.payload?.conn === "number" ? e.payload.conn : null)
    );
    unlistenRemotePaired = await listen<{ name?: string }>("remote:paired", (e) => {
      flashToast(t("remote.pairedToast", { name: e.payload?.name ?? "?" }));
      void refreshRemote();
    });
    unlistenRemoteClientTabs = await listen<RemoteClientTabs>("remote-client:tabs", (e) => {
      setRemoteClientTabs((m) => ({ ...m, [e.payload.id]: e.payload }));
    });

  });

  return { remoteClientTabs, remoteInfo, setRemoteInfo, startRemoteControl, stopRemoteControl, remoteInstalling, enableTunnel };
}
