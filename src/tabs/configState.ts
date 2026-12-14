// Config store (loaded asynchronously, saved debounced), font zoom, and the
// two reactive side effects that follow it: UI language and CSS theme vars.

import { createEffect, createSignal } from "solid-js";
import { createStore, reconcile, unwrap } from "solid-js/store";
import { loadConfig, saveConfig, DEFAULT_CONFIG, type Config } from "../config";
import { setLocale } from "../i18n";
import { applyCssVars } from "./theme";
export type ConfigState = ReturnType<typeof useConfigState>;

export function useConfigState() {
  const [config, setConfig] = createStore<Config>(
    JSON.parse(JSON.stringify(DEFAULT_CONFIG)) as Config
  );
  const [configReady, setConfigReady] = createSignal(false);
  loadConfig()
    .then(async (c) => {
      setConfig(reconcile(c));
      // Load the saved language's dictionary before the first real render.
      await setLocale(c.language || "en");
    })
    .catch((e) => console.error("load config", e))
    .finally(() => setConfigReady(true));

  let cfgSaveTimer: ReturnType<typeof setTimeout> | null = null;
  const persistConfig = () => {
    if (cfgSaveTimer) clearTimeout(cfgSaveTimer);
    cfgSaveTimer = setTimeout(() => {
      saveConfig(unwrap(config)).catch((e) => console.error("save config", e));
    }, 400);
  };

  const adjustFontSize = (delta: number) => {
    const next = Math.max(
      8,
      Math.min(40, config.appearance.fontSize + delta)
    );
    setConfig("appearance", "fontSize", next);
    persistConfig();
  };
  const resetFontSize = () => {
    setConfig("appearance", "fontSize", DEFAULT_CONFIG.appearance.fontSize);
    persistConfig();
  };

  // Apply the UI language from config (reactive — switching re-renders).
  createEffect(() => setLocale(config.language || "en"));

  createEffect(() => applyCssVars(config));

  return { config, setConfig, configReady, persistConfig, adjustFontSize, resetFontSize };
}
