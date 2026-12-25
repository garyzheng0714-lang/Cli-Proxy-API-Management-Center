export const PLUGIN_STATE_TIMEOUT_MS = 15_000;
export const PLUGIN_STATE_INTERVAL_MS = 500;

export interface PollingClock {
  now: () => number;
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (id: unknown) => void;
}

export interface StateWaitResult<TResponse, TItem> {
  response: TResponse | null;
  plugin: TItem | null;
  timedOut: boolean;
  aborted: boolean;
}

export interface PollingScope {
  readonly scopeKey?: string;
  readonly aborted: boolean;
  readonly signal: AbortSignal;
  startOperation: () => AbortSignal;
  abort: () => void;
}

const defaultClock: PollingClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (id) => globalThis.clearTimeout(id as ReturnType<typeof setTimeout>),
};

export function createPollingScope(scopeKey?: string): PollingScope {
  const scopeController = new AbortController();
  let activeOperation: AbortController | null = null;

  return {
    scopeKey,
    get aborted() {
      return scopeController.signal.aborted;
    },
    get signal() {
      return scopeController.signal;
    },
    startOperation() {
      if (activeOperation && !activeOperation.signal.aborted) {
        activeOperation.abort();
      }
      const operation = new AbortController();
      if (scopeController.signal.aborted) {
        operation.abort();
        activeOperation = null;
        return operation.signal;
      }
      activeOperation = operation;
      return operation.signal;
    },
    abort() {
      if (!scopeController.signal.aborted) {
        scopeController.abort();
      }
      if (activeOperation && !activeOperation.signal.aborted) {
        activeOperation.abort();
      }
      activeOperation = null;
    },
  };
}

type FetchOutcome<TResponse> =
  | { aborted: true }
  | { aborted: false; value: TResponse };

function awaitFetchWithSignal<TResponse>(
  fetchPromise: Promise<TResponse>,
  signal: AbortSignal | undefined
): Promise<FetchOutcome<TResponse>> {
  if (!signal) {
    return fetchPromise.then((value) => ({ aborted: false, value }));
  }
  if (signal.aborted) {
    void fetchPromise.catch(() => {});
    return Promise.resolve({ aborted: true });
  }

  return new Promise<FetchOutcome<TResponse>>((resolve, reject) => {
    let settled = false;

    const cleanup = () => {
      signal.removeEventListener('abort', onAbort);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ aborted: true });
    };

    signal.addEventListener('abort', onAbort, { once: true });

    fetchPromise.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(signal.aborted ? { aborted: true } : { aborted: false, value });
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (signal.aborted) {
          resolve({ aborted: true });
          return;
        }
        reject(error);
      }
    );
  });
}

function waitWithSignal(
  ms: number,
  signal: AbortSignal | undefined,
  clock: PollingClock
): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    let timerId: unknown = null;
    const onAbort = () => {
      if (timerId !== null) {
        clock.clearTimeout(timerId);
        timerId = null;
      }
      resolve(true);
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    timerId = clock.setTimeout(() => {
      timerId = null;
      signal?.removeEventListener('abort', onAbort);
      resolve(false);
    }, Math.max(0, ms));
  });
}

export async function pollUntilState<TResponse, TItem>(options: {
  fetchList: (signal?: AbortSignal) => Promise<TResponse>;
  findItem: (response: TResponse) => TItem | null;
  predicate: (item: TItem, response: TResponse) => boolean;
  timeoutMs?: number;
  intervalMs?: number;
  signal?: AbortSignal;
  clock?: PollingClock;
}): Promise<StateWaitResult<TResponse, TItem>> {
  const {
    fetchList,
    findItem,
    predicate,
    timeoutMs = PLUGIN_STATE_TIMEOUT_MS,
    intervalMs = PLUGIN_STATE_INTERVAL_MS,
    signal,
    clock = defaultClock,
  } = options;

  if (signal?.aborted) {
    return { response: null, plugin: null, timedOut: false, aborted: true };
  }

  const safeTimeoutMs = Number.isFinite(timeoutMs)
    ? Math.max(0, timeoutMs)
    : PLUGIN_STATE_TIMEOUT_MS;
  const safeIntervalMs =
    Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : PLUGIN_STATE_INTERVAL_MS;
  const deadline = clock.now() + safeTimeoutMs;
  let latest: TResponse | null = null;

  const abortedResult = (): StateWaitResult<TResponse, TItem> => ({
    response: latest,
    plugin: latest ? findItem(latest) : null,
    timedOut: false,
    aborted: true,
  });

  const runFetch = async (): Promise<FetchOutcome<TResponse>> => {
    let promise: Promise<TResponse>;
    try {
      promise = fetchList(signal);
    } catch (error: unknown) {
      if (signal?.aborted) {
        return { aborted: true };
      }
      throw error;
    }
    return awaitFetchWithSignal(promise, signal);
  };

  for (;;) {
    const outcome = await runFetch();
    if (outcome.aborted || signal?.aborted) {
      return abortedResult();
    }
    latest = outcome.value;
    const plugin = findItem(latest);
    if (plugin && predicate(plugin, latest)) {
      return { response: latest, plugin, timedOut: false, aborted: false };
    }
    if (clock.now() >= deadline) {
      return { response: latest, plugin, timedOut: true, aborted: false };
    }
    const waitMs = Math.min(safeIntervalMs, Math.max(0, deadline - clock.now()));
    const wasAborted = await waitWithSignal(waitMs, signal, clock);
    if (wasAborted || signal?.aborted) {
      return { response: latest, plugin, timedOut: false, aborted: true };
    }
  }
}
