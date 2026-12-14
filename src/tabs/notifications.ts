// Desktop notification when a long command finishes while Lume is in the
// background.

import { invoke } from "@tauri-apps/api/core";
import { t } from "../i18n";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { ConfigState } from "./configState";
export type CommandNotificationsState = ReturnType<typeof useCommandNotifications>;

export function useCommandNotifications(ctx: ConfigState) {
  const { config } = ctx;
  // Desktop notification when a long command finishes while Lume is in the
  // background. Run-start time is tracked per leaf (output start → output end).
  // Uses the Tauri notification plugin (the Web Notification API is unreliable
  // under WebKitGTK). Toggle + threshold live in config.notifications.
  const commandRunStart = new Map<number, number>();
  /** Where each pane's running command was launched (cwd + branch at 133;C):
   *  a `cd` or `git checkout` changes them before the command's 133;D. */
  const commandStartCtx = new Map<number, { cwd: string | null; branch: string | null }>();

  // `document.hasFocus()` is unreliable under WebKitGTK, so track focus from
  // Tauri's native window events (driven by the window manager), with DOM
  // focus/blur as a backup.
  let windowFocused = true;
  window.addEventListener("focus", () => (windowFocused = true));
  window.addEventListener("blur", () => (windowFocused = false));
  void getCurrentWindow()
    .onFocusChanged(({ payload }) => (windowFocused = payload))
    .catch(() => {});

  // Send via our own Rust `notify` command (the bundled plugin's Linux path
  // silently fails — it runs notify-rust's blocking show() inside tokio).
  const sendNotify = (title: string, body: string) =>
    invoke("notify", {
      title,
      body,
      sound: config.notifications.sound,
    }).catch((e) => console.error("[notif] send failed", e));

  // Manual test from devtools: `__lumeTestNotif()`. Waits 3s so you can click
  // another window first — GNOME may suppress banners from the *focused* app,
  // which is exactly the real (unfocused) scenario.
  // Dev builds only: never exposed in production.
  if (import.meta.env.DEV) {
    let testNotifN = 0;
    (window as unknown as { __lumeTestNotif: () => void }).__lumeTestNotif =
      async () => {
        testNotifN++;
        console.info(
          "[notif] clique une AUTRE fenêtre maintenant — envoi dans 3s…"
        );
        await new Promise((r) => setTimeout(r, 3000));
        try {
          await invoke("notify", {
            title: `Test Lume #${testNotifN}`,
            body: `Notification n°${testNotifN} — ${new Date().toLocaleTimeString()}`,
            sound: config.notifications.sound,
          });
          console.info("[notif] invoke resolved OK (no error from Rust)");
        } catch (e) {
          console.error("[notif] invoke REJECTED:", e);
        }
      };
  }

  const notifyCommandDone = (
    command: string | null,
    exitCode: number | null,
    durationMs: number
  ) => {
    if (!config.notifications.enabled) return;
    const thresholdMs =
      Math.max(0, config.notifications.minDurationSec ?? 10) * 1000;
    if (durationMs < thresholdMs || windowFocused) return;
    const ok = exitCode === 0 || exitCode === null;
    // Include the finish time so two identical commands still each banner
    // (GNOME coalesces notifications with identical content).
    void sendNotify(
      ok ? t("notif.cmdDone") : t("notif.cmdFailed", { code: exitCode ?? "?" }),
      `${(command ?? "").slice(0, 100)} · ${Math.round(
        durationMs / 1000
      )}s · ${new Date().toLocaleTimeString()}`
    );
  };

  return { commandRunStart, commandStartCtx, notifyCommandDone };
}
