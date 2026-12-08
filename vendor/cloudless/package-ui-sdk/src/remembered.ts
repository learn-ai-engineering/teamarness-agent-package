/**
 * Remembered UI state: a debounced, size-bounded save for state a Package keeps across a Package
 * switch (panel layout, selection, drafts). The Package owns where it goes. `load` and `save` call
 * the Package's own remembered-state operations, usually held in its Backend's memory (ADR 0056).
 */

/** How long changes must pause before the state is saved, unless the Package chooses another delay. */
export const REMEMBERED_STATE_DEBOUNCE_MS = 300;

export type RememberedStateOptions<T> = Readonly<{
  /** Reads the remembered state. A rejection, `undefined` or `null` all mean "nothing remembered". */
  load: () => Promise<T | null | undefined>;
  /** Saves one state. Saves run one at a time, in order. A failure is ignored. */
  save: (state: T) => Promise<unknown> | unknown;
  /** Delay after the last `update` before saving. Default `REMEMBERED_STATE_DEBOUNCE_MS`. */
  debounceMs?: number;
  /** The largest state, as compact UTF-8 JSON, that `update` accepts. Keep it within the Backend's bound. */
  maxBytes: number;
}>;

export type RememberedStateStore<T> = Readonly<{
  /** The remembered state, or `null`. Never rejects. */
  load(): Promise<T | null>;
  /**
   * Notes the latest state; it is saved once changes pause. Returns `false`, and keeps the last
   * accepted state pending, when the state is larger than `maxBytes` or the store is closed.
   */
  update(state: T): boolean;
  /** Saves a pending state now and resolves once every save so far has settled. */
  flush(): Promise<void>;
  /** Flushes, then ignores later updates. Call it from the unmount. Idempotent. */
  close(): Promise<void>;
}>;

/** The size `update` checks: compact JSON in UTF-8 bytes. */
export function rememberedStateBytes(state: unknown): number {
  const json = JSON.stringify(state);
  return json === undefined ? 0 : new TextEncoder().encode(json).length;
}

/** Creates the debounced, bounded saver. Remembering is a convenience: no failure reaches the UI. */
export function createRememberedState<T>(options: RememberedStateOptions<T>): RememberedStateStore<T> {
  const delay = options.debounceMs ?? REMEMBERED_STATE_DEBOUNCE_MS;
  if (!Number.isFinite(delay) || delay < 0) throw new Error("debounceMs must be a finite, non-negative number");
  if (!Number.isFinite(options.maxBytes) || options.maxBytes <= 0) throw new Error("maxBytes must be a positive number");

  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: { state: T } | null = null;
  let closed = false;
  let queue: Promise<void> = Promise.resolve();

  const flush = (): Promise<void> => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (pending !== null) {
      const { state } = pending;
      pending = null;
      queue = queue.then(() => options.save(state)).then(() => undefined, () => undefined);
    }
    return queue;
  };

  return Object.freeze({
    async load() {
      try {
        return (await options.load()) ?? null;
      } catch {
        return null;
      }
    },
    update(state: T) {
      if (closed) return false;
      let size: number;
      try {
        size = rememberedStateBytes(state);
      } catch {
        return false;
      }
      if (size > options.maxBytes) return false;
      pending = { state };
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        void flush();
      }, delay);
      return true;
    },
    flush,
    async close() {
      const flushed = flush();
      closed = true;
      await flushed;
    },
  });
}
