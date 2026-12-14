import { describe, expect, it } from "vitest";
import {
  ACTIONS,
  comboToAction,
  comboToLabel,
  defaultBindings,
  eventToCombo,
  resolveBindings,
} from "./keybindings";

const ev = (o: Partial<KeyboardEvent>) =>
  ({ key: "", ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...o }) as KeyboardEvent;

describe("eventToCombo", () => {
  it("returns null for a lone modifier", () => {
    expect(eventToCombo(ev({ key: "Control", ctrlKey: true }))).toBeNull();
    expect(eventToCombo(ev({ key: "Shift", shiftKey: true }))).toBeNull();
  });
  it("normalizes letters to lowercase and orders modifiers", () => {
    expect(eventToCombo(ev({ key: "T", ctrlKey: true, shiftKey: true }))).toBe("Ctrl+Shift+t");
    expect(eventToCombo(ev({ key: "x", ctrlKey: true, altKey: true }))).toBe("Ctrl+Alt+x");
  });
  it("names the space key and keeps special keys", () => {
    expect(eventToCombo(ev({ key: " ", ctrlKey: true }))).toBe("Ctrl+Space");
    expect(eventToCombo(ev({ key: "Tab", ctrlKey: true }))).toBe("Ctrl+Tab");
  });
  it("keeps the non-app modifier distinct", () => {
    expect(eventToCombo(ev({ key: "a", metaKey: true }))).toBe("Meta+a");
  });
});

describe("comboToLabel", () => {
  it("spells the combo out and upper-cases single characters", () => {
    expect(comboToLabel("Ctrl+Shift+t")).toBe("Ctrl + Shift + T");
    expect(comboToLabel("Ctrl+Tab")).toBe("Ctrl + Tab");
  });
  it("renders an empty combo as a dash", () => {
    expect(comboToLabel("")).toBe("—");
  });
});

describe("bindings", () => {
  it("defaults cover every action with a unique combo", () => {
    const d = defaultBindings();
    expect(Object.keys(d).sort()).toEqual(ACTIONS.map((a) => a.id).sort());
    const combos = Object.values(d);
    expect(new Set(combos).size).toBe(combos.length);
  });
  it("resolveBindings overrides defaults and keeps empty as unbound", () => {
    const r = resolveBindings({ newTab: "Ctrl+n", closeTab: "", bogus: "Ctrl+q" });
    expect(r.newTab).toBe("Ctrl+n");
    expect(r.closeTab).toBe("");
    expect(r.nextTab).toBe("Ctrl+Tab");
    expect("bogus" in r).toBe(false);
  });
  it("comboToAction reverses bindings and skips unbound actions", () => {
    const map = comboToAction(resolveBindings({ closeTab: "" }));
    expect(map["Ctrl+Shift+t"]).toBe("newTab");
    expect(Object.values(map)).not.toContain("closeTab");
  });
});
