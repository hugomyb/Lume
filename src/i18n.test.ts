import { describe, expect, it } from "vitest";
import { en, fr, LANGUAGES, type Dict } from "./i18n";

const LANG_CODES = LANGUAGES.map((l) => l.code).filter(
  (c) => c !== "en" && c !== "fr"
);

const placeholders = (s: string) =>
  (s.match(/\{[A-Za-z]+\}/g) ?? []).sort().join(",");

async function load(code: string): Promise<Dict> {
  const m = await import(`./i18n/${code}.ts`);
  return m[code] as Dict;
}

describe("i18n dictionaries", () => {
  const dicts: [string, () => Promise<Dict>][] = [
    ["fr", async () => fr],
    ...LANG_CODES.map((c): [string, () => Promise<Dict>] => [c, () => load(c)]),
  ];

  it("covers every language declared in LANGUAGES", () => {
    expect(LANG_CODES.length).toBe(12);
  });

  for (const [code, get] of dicts) {
    it(`${code}: same keys as English`, async () => {
      const d = await get();
      const ek = Object.keys(en);
      expect(ek.filter((k) => !(k in d))).toEqual([]);
      expect(Object.keys(d).filter((k) => !(k in en))).toEqual([]);
    });

    it(`${code}: same placeholders as English`, async () => {
      const d = await get();
      const bad = Object.keys(en).filter(
        (k) => k in d && placeholders(d[k]) !== placeholders(en[k])
      );
      expect(bad).toEqual([]);
    });

    it(`${code}: no empty values`, async () => {
      const d = await get();
      expect(Object.keys(d).filter((k) => !d[k].trim())).toEqual([]);
    });
  }
});
