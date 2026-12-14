// The tab store (tabs + panes) and the cheap lookups derived from it.

import { createSignal } from "solid-js";
import { createStore } from "solid-js/store";
import { leafIds, type LeafData } from "../panes";
import { type TabState, MAX_PANES_PER_TAB } from "./types";
import { makeEmptyTab, loadSession } from "./session";
export type TabsStoreState = ReturnType<typeof useTabsStore>;

export function useTabsStore() {
  const restored = loadSession();
  const initialTabs: TabState[] = restored?.tabs ?? [makeEmptyTab()];
  const [tabs, setTabs] = createStore<TabState[]>(initialTabs);
  const [activeId, setActiveId] = createSignal(
    restored?.activeId ?? initialTabs[0].id
  );

  const tabPaneCount = (tabId: number): number => {
    const tab = tabs.find((t) => t.id === tabId);
    return tab ? leafIds(tab.tree).length : 0;
  };

  const canSplitTab = (tabId: number): boolean => {
    return tabPaneCount(tabId) < MAX_PANES_PER_TAB;
  };

  const isActiveTabId = (id: number) => activeId() === id;
  const tabIndex = (id: number) => tabs.findIndex((t) => t.id === id);
  const activeTab = () => tabs.find((t) => t.id === activeId());
  const activeLeaf = (): LeafData | null => {
    const t = activeTab();
    if (!t) return null;
    return t.leaves[t.activeLeafId] ?? null;
  };

  return { tabs, setTabs, activeId, setActiveId, canSplitTab, isActiveTabId, tabIndex, activeTab, activeLeaf };
}
