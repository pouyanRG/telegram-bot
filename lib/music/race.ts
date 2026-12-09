/** Single-consumer queue: values are delivered as they arrive. */
class ResultQueue<T> implements AsyncIterable<T> {
  private values: T[] = [];
  private waiting: ((value: IteratorResult<T>) => void) | undefined;
  private done = false;

  push(value: T): void {
    if (this.done) return;
    if (this.waiting) {
      const resolve = this.waiting;
      this.waiting = undefined;
      resolve({ value, done: false });
    } else this.values.push(value);
  }

  close(): void {
    if (this.done) return;
    this.done = true;
    if (this.waiting) {
      this.waiting({ value: undefined, done: true });
      this.waiting = undefined;
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        if (this.values.length) return Promise.resolve({ value: this.values.shift()!, done: false });
        if (this.done) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => { this.waiting = resolve; });
      },
      return: async () => { this.values = []; this.close(); return { value: undefined, done: true }; },
    };
  }
}

/** Stop waiting when the caller's fallback budget expires, even if a producer
 * ignores cancellation. A rejected producer is treated as an exhausted stream. */
export function nextBeforeAbort<T>(iterator: AsyncIterator<T>, signal: AbortSignal): Promise<IteratorResult<T>> {
  if (signal.aborted) return Promise.resolve({ done: true, value: undefined });
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: IteratorResult<T>) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const onAbort = () => finish({ done: true, value: undefined });
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve().then(() => iterator.next()).then(finish, onAbort);
  });
}

/** Concurrently merge a stream of branches and their nested streams. */
export async function* mergeFallbackStreams<T, U>(
  outer: AsyncIterable<T>,
  initial: AsyncIterable<U> | undefined,
  expand: (item: T) => { values: U[]; stream?: AsyncIterable<U> } | null
): AsyncGenerator<U> {
  type Event = { kind: "outer"; value: IteratorResult<T> } | { kind: "inner"; value: IteratorResult<U>; id: number };
  const outerIterator = outer[Symbol.asyncIterator]();
  const active = new Map<number, { iterator: AsyncIterator<U>; next: Promise<Event> }>();
  let outerNext: Promise<Event> | undefined;
  let nextId = 0;
  const add = (stream: AsyncIterable<U>) => {
    const id = nextId++;
    const iterator = stream[Symbol.asyncIterator]();
    active.set(id, { iterator, next: iterator.next().then((value) => ({ kind: "inner", value, id }), () => ({ kind: "inner", value: { done: true, value: undefined }, id })) });
  };
  const pullOuter = (): Promise<Event> => outerIterator.next().then((value): Event => ({ kind: "outer", value }), (): Event => ({ kind: "outer", value: { done: true, value: undefined } }));
  if (initial) add(initial);
  outerNext = pullOuter();
  try {
    while (outerNext || active.size) {
      const event = await Promise.race([...(outerNext ? [outerNext] : []), ...[...active.values()].map((x) => x.next)]);
      if (event.kind === "outer") {
        if (event.value.done) { outerNext = undefined; continue; }
        outerNext = pullOuter();
        let branch: ReturnType<typeof expand>;
        try { branch = expand(event.value.value); } catch { branch = null; }
        if (!branch) continue;
        if (branch.stream) add(branch.stream);
        for (const value of branch.values) yield value;
      } else {
        const current = active.get(event.id);
        if (!current) continue;
        if (event.value.done) { active.delete(event.id); continue; }
        current.next = current.iterator.next().then((value) => ({ kind: "inner", value, id: event.id }), () => ({ kind: "inner", value: { done: true, value: undefined }, id: event.id }));
        yield event.value.value;
      }
    }
  } finally {
    // AbortSignal owners cancel providers. Do not await return() on blocked iterators.
    void outerIterator.return?.().catch(() => {});
    for (const item of active.values()) void item.iterator.return?.().catch(() => {});
  }
}

/** Return a usable result promptly, while collecting later results until the
 * shared budget expires. Providers retain their own HTTP cancellation/timeouts. */
export async function raceProviderResults<T>(
  tasks: Promise<T | null>[],
  timeoutMs: number,
  signal?: AbortSignal,
  options?: { graceMs?: number; rank?: (value: T) => number; accept?: (value: T) => boolean }
): Promise<{ first: T; pending: Promise<T[]>; stream: AsyncIterable<T> } | null> {
  if (!tasks.length || signal?.aborted) return null;
  const results: T[] = [];
  const stream = new ResultQueue<T>();
  let selected: T | null = null;
  let remaining = tasks.length;
  let closed = false;
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  let resolveFirst!: (value: T | null) => void;
  let resolvePending!: (value: T[]) => void;
  const first = new Promise<T | null>((resolve) => { resolveFirst = resolve; });
  const pending = new Promise<T[]>((resolve) => { resolvePending = resolve; });
  const select = () => {
    if (selected !== null || !results.length) return;
    // Rankers are supplied by callers; a broken ranker must not crash a timer.
    try {
      selected = options?.rank ? results.reduce((best, item) => options.rank!(item) > options.rank!(best) ? item : best) : results[0];
    } catch {
      selected = results[0];
    }
    for (const item of results) if (item !== selected) stream.push(item);
    resolveFirst(selected);
  };
  const finish = (aborted = false) => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    if (graceTimer) clearTimeout(graceTimer);
    signal?.removeEventListener("abort", onAbort);
    if (!aborted) select();
    resolveFirst(selected);
    resolvePending(results.filter((item) => item !== selected));
    stream.close();
  };
  const onAbort = () => finish(true);
  const timer = setTimeout(() => finish(), Math.max(0, timeoutMs));
  signal?.addEventListener("abort", onAbort, { once: true });
  for (const task of tasks) {
    Promise.resolve(task).then((value) => {
      if (closed || value == null) return;
      try { if (options?.accept && !options.accept(value)) return; } catch { return; }
      results.push(value);
      if (selected !== null) stream.push(value);
      if (selected === null && !graceTimer) {
        if (options?.graceMs) graceTimer = setTimeout(select, options.graceMs);
        else select();
      }
    }, () => {}).finally(() => {
      if (--remaining === 0) finish();
    });
  }
  const value = await first;
  return value == null ? null : { first: value, pending, stream };
}
