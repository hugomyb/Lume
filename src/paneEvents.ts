import { listen, type UnlistenFn } from "@tauri-apps/api/event";

// One Tauri listen() per event name, shared by every pane. Before this each
// pane subscribed to the global pty:* events and filtered by id, so N panes
// meant N handler invocations per event.
//
// A subscription starts "unbound": it sees every event of that name (a pane
// registers before its PTY id exists, so it can buffer early events exactly
// as it used to). Once `bind(id)` is called it only receives its own id.

type Handler<T> = (payload: T) => void;

interface Sub<T> {
  handler: Handler<T>;
  id?: number;
}

interface Channel<T = { id: number }> {
  subs: Set<Sub<T>>;
  /** Id-agnostic consumers, deduped by function identity. */
  globals: Map<Handler<T>, number>;
  byId: Map<number, Set<Sub<T>>>;
  unlisten?: UnlistenFn;
  ready: Promise<void>;
}

const channels = new Map<string, Channel<any>>();

function channelFor<T extends { id?: number }>(name: string): Channel<T> {
  let ch = channels.get(name) as Channel<T> | undefined;
  if (ch) return ch;
  const created: Channel<T> = {
    subs: new Set(),
    globals: new Map(),
    byId: new Map(),
    ready: Promise.resolve(),
  };
  created.ready = listen<T>(name, (e) => {
    const p = e.payload;
    // Copy: a handler may unsubscribe/bind while we iterate.
    const targets: Sub<T>[] = [];
    if (typeof p?.id === "number") {
      const bound = created.byId.get(p.id);
      if (bound) targets.push(...bound);
    }
    for (const s of created.subs) if (s.id === undefined) targets.push(s);
    for (const s of targets) s.handler(p);
    for (const g of created.globals.keys()) g(p);
  }).then((u) => {
    // Released before the listen resolved: drop it right away.
    if (channels.get(name) === created) created.unlisten = u;
    else u();
  });
  channels.set(name, created);
  return created;
}

/** Subscribe an id-agnostic handler (e.g. user-global data every pane would
 *  report identically). Pass a stable module-level function: registering the
 *  same reference again is a no-op, so N panes cost one call per event. */
export async function subscribeGlobalPaneEvent<T extends { id?: number }>(
  name: string,
  handler: Handler<T>
): Promise<() => void> {
  const ch = channelFor<T>(name);
  ch.globals.set(handler, (ch.globals.get(handler) ?? 0) + 1);
  await ch.ready;
  return () => {
    const n = (ch.globals.get(handler) ?? 1) - 1;
    if (n <= 0) ch.globals.delete(handler);
    else ch.globals.set(handler, n);
    releaseIfIdle(name, ch);
  };
}

function releaseIfIdle(name: string, ch: Channel<any>) {
  if (ch.subs.size === 0 && ch.byId.size === 0 && ch.globals.size === 0) {
    ch.unlisten?.();
    if (channels.get(name) === ch) channels.delete(name);
  }
}

export interface PaneSubscription {
  /** Restrict this subscription to events of one PTY id. */
  bind: (id: number) => void;
  dispose: () => void;
}

/** Subscribe to a global pty:* event. Resolves once the shared listener is
 *  registered (so nothing emitted afterwards is missed). */
export async function subscribePaneEvent<T extends { id?: number }>(
  name: string,
  handler: Handler<T>
): Promise<PaneSubscription> {
  const ch = channelFor<T>(name);
  const sub: Sub<T> = { handler };
  ch.subs.add(sub);
  let disposed = false;
  const detach = () => {
    ch.subs.delete(sub);
    if (sub.id !== undefined) {
      const set = ch.byId.get(sub.id);
      set?.delete(sub);
      if (set && set.size === 0) ch.byId.delete(sub.id);
    }
  };
  await ch.ready;
  return {
    bind(id) {
      if (disposed) return;
      detach();
      sub.id = id;
      let set = ch.byId.get(id);
      if (!set) ch.byId.set(id, (set = new Set()));
      set.add(sub);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      detach();
      releaseIfIdle(name, ch);
    },
  };
}
