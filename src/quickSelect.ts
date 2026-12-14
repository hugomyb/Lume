// Quick select ("hints", like kitty): scan the visible viewport for URLs,
// paths, git hashes, IPv4 addresses and e-mails, label each one, and let a
// keystroke copy (or, with Shift, type) the match.

export type MatchKind = "url" | "email" | "path" | "ip" | "hash";

export type TextMatch = {
  kind: MatchKind;
  /** Offsets in the scanned string (end exclusive). */
  start: number;
  end: number;
  text: string;
};

const URL_RE = /\b(?:https?|ftp|file):\/\/[^\s<>"'`]+/g;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
// Absolute, ~/, ./ and ../ paths.
const ABS_PATH_RE = /(?<![\w/.:~@-])(?:~|\.\.?)?\/(?:[\w.@+%=~,-]+\/?)+/g;
// Relative path: has a slash and ends in a file extension.
const REL_PATH_RE =
  /(?<![\w/.:~@-])(?:[\w@+-][\w.@+-]*\/)+[\w@+-][\w.@+-]*\.[A-Za-z][A-Za-z0-9]*/g;
const IPV4_RE =
  /(?<![\d.])(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?::\d{1,5})?(?![\d]|\.\d)/g;
const HASH_RE = /(?<![\w-])[0-9a-f]{7,40}(?![\w-])/g;

/** Trailing punctuation that belongs to the sentence, not to the match. */
function trimTrailing(s: string): string {
  let out = s.replace(/[.,;:!?'"]+$/, "");
  // A closing bracket stays only when its opener is inside the match.
  for (;;) {
    const last = out[out.length - 1];
    const open = last === ")" ? "(" : last === "]" ? "[" : last === "}" ? "{" : "";
    if (!open) break;
    if (out.split(open).length >= out.split(last).length) break;
    out = out.slice(0, -1).replace(/[.,;:!?'"]+$/, "");
  }
  return out;
}

/** All matches in `text`, non-overlapping, in reading order. Earlier kinds win
 *  an overlap (URL over e-mail over path over IP over hash). */
export function findMatches(text: string): TextMatch[] {
  const found: (TextMatch & { prio: number })[] = [];
  const scan = (re: RegExp, kind: MatchKind, prio: number, trim = false) => {
    for (const m of text.matchAll(re)) {
      let value = m[0];
      if (trim) value = trimTrailing(value);
      if (!value) continue;
      if (kind === "hash" && !(/\d/.test(value) && /[a-f]/.test(value))) continue;
      const start = m.index ?? 0;
      found.push({ kind, start, end: start + value.length, text: value, prio });
    }
  };
  scan(URL_RE, "url", 0, true);
  scan(EMAIL_RE, "email", 1);
  scan(ABS_PATH_RE, "path", 2, true);
  scan(REL_PATH_RE, "path", 2);
  scan(IPV4_RE, "ip", 3);
  scan(HASH_RE, "hash", 4);
  found.sort((a, b) => a.prio - b.prio || a.start - b.start);
  const kept: TextMatch[] = [];
  for (const f of found) {
    if (kept.some((k) => f.start < k.end && k.start < f.end)) continue;
    kept.push({ kind: f.kind, start: f.start, end: f.end, text: f.text });
  }
  return kept.sort((a, b) => a.start - b.start);
}

const HINT_ALPHABET = "asdfjklghqweruiopzxcvbnm";

/** Labels for `n` matches: single letters when they fit, else all two-letter
 *  (so no label is a prefix of another). Capped at the available labels. */
export function makeLabels(n: number): string[] {
  const A = HINT_ALPHABET;
  if (n <= A.length) return Array.from(A).slice(0, n);
  const out: string[] = [];
  for (const a of A) for (const b of A) out.push(a + b);
  return out.slice(0, n);
}

// --- Viewport scan -----------------------------------------------------------

export type Placed = TextMatch & { row: number; col: number };

/** The slice of xterm's buffer API we read (kept structural for testing). */
export interface BufferLike {
  getLine(y: number):
    | {
        isWrapped: boolean;
        getCell(
          x: number
        ): { getChars(): string; getWidth(): number } | undefined;
      }
    | undefined;
}

/** Matches in rows [top, top + rows) of the buffer, each with its start cell.
 *  Soft-wrapped lines are scanned as one logical line so a long URL or path
 *  that wraps still matches; offsets map back to (row, col) per character. */
export function scanBuffer(
  buf: BufferLike,
  cols: number,
  top: number,
  rows: number
): Placed[] {
  const out: Placed[] = [];
  let y = top;
  // Start from the first row of a wrapped group that straddles the top edge.
  while (y > 0 && buf.getLine(y)?.isWrapped) y--;
  const end = top + rows;
  while (y < end) {
    let text = "";
    const pos: { row: number; col: number }[] = [];
    let row = y;
    for (;;) {
      const line = buf.getLine(row);
      if (!line) break;
      for (let x = 0; x < cols; x++) {
        const cell = line.getCell(x);
        if (!cell || cell.getWidth() === 0) continue;
        const ch = cell.getChars() || " ";
        for (let i = 0; i < ch.length; i++) pos.push({ row, col: x });
        text += ch;
      }
      const next = buf.getLine(row + 1);
      if (next?.isWrapped) row++;
      else break;
    }
    for (const m of findMatches(text)) {
      const p = pos[m.start];
      if (p && p.row >= top && p.row < end) out.push({ ...m, row: p.row, col: p.col });
    }
    y = row + 1;
  }
  return out;
}

// --- Overlay + keys ----------------------------------------------------------

let active = false;
/** True while hints are shown (the global shortcut handler steps aside). */
export const isQuickSelectActive = () => active;

export type QuickSelectOptions = {
  matches: Placed[];
  /** Viewport px of the grid's top-left corner and the cell size. */
  originX: number;
  originY: number;
  cellW: number;
  cellH: number;
  onCopy: (text: string) => void;
  onInsert: (text: string) => void;
  onDone: () => void;
};

/** Show the labels and grab the keyboard until a label, Escape or any other
 *  key ends the mode. Returns a canceller. */
export function startQuickSelect(o: QuickSelectOptions): () => void {
  const labels = makeLabels(o.matches.length);
  const shown = o.matches.slice(0, labels.length);
  const root = document.createElement("div");
  const els = shown.map((m, i) => {
    const el = document.createElement("div");
    el.className = "lume-hint";
    el.textContent = labels[i];
    el.style.left = `${o.originX + m.col * o.cellW}px`;
    el.style.top = `${o.originY + m.row * o.cellH}px`;
    el.style.height = `${Math.max(14, o.cellH - 2)}px`;
    root.appendChild(el);
    return el;
  });
  document.body.appendChild(root);
  active = true;
  let typed = "";

  const syncOverlays = () => window.dispatchEvent(new Event("lume-overlay-sync"));
  const finish = () => {
    if (!active) return;
    active = false;
    window.removeEventListener("keydown", onKey, true);
    window.removeEventListener("keyup", swallow, true);
    window.removeEventListener("keypress", swallow, true);
    root.remove();
    syncOverlays();
    o.onDone();
  };
  const swallow = (e: KeyboardEvent) => {
    e.preventDefault();
    e.stopImmediatePropagation();
  };
  const onKey = (e: KeyboardEvent) => {
    if (["Control", "Shift", "Alt", "Meta"].includes(e.key)) return;
    swallow(e);
    if (e.key.length !== 1 || e.ctrlKey || e.altKey || e.metaKey) return finish();
    typed += e.key.toLowerCase();
    const hits = labels.map((l, i) => (l.startsWith(typed) ? i : -1)).filter((i) => i >= 0);
    if (!hits.length) return finish();
    const exact = labels.indexOf(typed);
    if (exact >= 0 && exact < shown.length) {
      const text = shown[exact].text;
      finish();
      if (e.shiftKey) o.onInsert(text);
      else o.onCopy(text);
      return;
    }
    els.forEach((el, i) => el.classList.toggle("dim", !hits.includes(i)));
  };
  window.addEventListener("keydown", onKey, true);
  window.addEventListener("keyup", swallow, true);
  window.addEventListener("keypress", swallow, true);
  requestAnimationFrame(syncOverlays);
  return finish;
}
