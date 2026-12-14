import { createEffect, createSignal, onCleanup, type Accessor } from "solid-js";

/** Accessor that follows `source` only after it has been stable for `ms`.
 *  Used so text fields that drive expensive effects (CLI probes, usage
 *  refreshes) don't fire on every keystroke. */
export function createDebounced<T>(source: Accessor<T>, ms: number): Accessor<T> {
  const [value, setValue] = createSignal<T>(source());
  createEffect(() => {
    const v = source();
    const h = setTimeout(() => setValue(() => v), ms);
    onCleanup(() => clearTimeout(h));
  });
  return value;
}
