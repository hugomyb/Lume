import { describe, expect, it } from "vitest";
import { findMatches, makeLabels, scanBuffer, type BufferLike } from "./quickSelect";

const texts = (s: string) => findMatches(s).map((m) => `${m.kind}:${m.text}`);

describe("findMatches", () => {
  it("finds URLs and trims sentence punctuation", () => {
    expect(texts("see https://example.com/a?b=1, ok")).toEqual([
      "url:https://example.com/a?b=1",
    ]);
    expect(texts("(http://x.io/foo)")).toEqual(["url:http://x.io/foo"]);
    expect(texts("http://x.io/wiki/A_(b)")).toEqual(["url:http://x.io/wiki/A_(b)"]);
  });

  it("does not split a URL into a path", () => {
    expect(texts("https://example.com/a/b.html")).toEqual([
      "url:https://example.com/a/b.html",
    ]);
  });

  it("finds absolute, home and dot paths", () => {
    expect(texts("cd /usr/local/bin now")).toEqual(["path:/usr/local/bin"]);
    expect(texts("open ~/projects/lume/src")).toEqual(["path:~/projects/lume/src"]);
    expect(texts("run ./scripts/build.sh;")).toEqual(["path:./scripts/build.sh"]);
    expect(texts("../up/file.txt")).toEqual(["path:../up/file.txt"]);
  });

  it("finds relative paths with an extension only", () => {
    expect(texts("error in src/tabs/keyboard.ts:12")).toEqual([
      "path:src/tabs/keyboard.ts",
    ]);
    expect(texts("and/or 12/31/2020 1.5/2.0")).toEqual([]);
  });

  it("finds git hashes with a digit and a letter", () => {
    expect(texts("commit 3f2a9c1 fixed")).toEqual(["hash:3f2a9c1"]);
    expect(
      texts("a1b2c3d4e5f60718293a4b5c6d7e8f9012345678")
    ).toEqual(["hash:a1b2c3d4e5f60718293a4b5c6d7e8f9012345678"]);
    expect(texts("deadbeef 12345678 abcdefabc")).toEqual([]);
    expect(texts("abc123")).toEqual([]); // too short
  });

  it("finds IPv4 with an optional port", () => {
    expect(texts("host 192.168.1.10:8080 up")).toEqual(["ip:192.168.1.10:8080"]);
    expect(texts("10.0.0.1.")).toEqual(["ip:10.0.0.1"]);
    expect(texts("999.1.1.1")).toEqual([]);
    expect(texts("version 1.2.3.4.5")).toEqual([]);
  });

  it("finds e-mails", () => {
    expect(texts("mail me@example.co.uk, thanks")).toEqual(["email:me@example.co.uk"]);
  });

  it("returns matches in reading order without overlaps", () => {
    const m = findMatches("ssh 10.0.0.1 then /etc/hosts and 3f2a9c1");
    expect(m.map((x) => x.kind)).toEqual(["ip", "path", "hash"]);
    for (let i = 1; i < m.length; i++) expect(m[i].start).toBeGreaterThanOrEqual(m[i - 1].end);
  });
});

describe("makeLabels", () => {
  it("uses single letters when they fit", () => {
    expect(makeLabels(3)).toEqual(["a", "s", "d"]);
  });
  it("switches to prefix-free two-letter labels", () => {
    const l = makeLabels(40);
    expect(l).toHaveLength(40);
    expect(l.every((x) => x.length === 2)).toBe(true);
    expect(new Set(l).size).toBe(40);
  });
});

describe("scanBuffer", () => {
  const mk = (rows: { s: string; wrapped?: boolean }[], cols: number): BufferLike => ({
    getLine: (y) => {
      const r = rows[y];
      if (!r) return undefined;
      return {
        isWrapped: !!r.wrapped,
        getCell: (x) => {
          if (x >= cols) return undefined;
          const c = r.s[x] ?? "";
          return { getChars: () => c, getWidth: () => 1 };
        },
      };
    },
  });

  it("maps matches to their start cell", () => {
    const buf = mk([{ s: "" }, { s: "go to /tmp/x ok" }], 20);
    const r = scanBuffer(buf, 20, 0, 2);
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ text: "/tmp/x", row: 1, col: 6 });
  });

  it("joins soft-wrapped lines", () => {
    const buf = mk([{ s: "x https://exam" }, { s: "ple.com/path", wrapped: true }], 14);
    const r = scanBuffer(buf, 14, 0, 2);
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ text: "https://example.com/path", row: 0, col: 2 });
  });
});
