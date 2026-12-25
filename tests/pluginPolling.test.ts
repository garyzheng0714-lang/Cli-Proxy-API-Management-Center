import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import * as pluginPollingCore from '@/features/plugins/pluginPollingCore';
import type { PollingClock } from '@/features/plugins/pluginPollingCore';
import { runLifecycleScenario } from './helpers/runLifecycleScenario';

const { pollUntilState } = pluginPollingCore;

interface TimerEntry {
  id: number;
  fn: () => void;
  at: number;
}

function createFakePollingClock(startAt = 0) {
  let now = startAt;
  let nextId = 0;
  const timers = new Map<number, TimerEntry>();
  const scheduledDelays: number[] = [];

  const clock: PollingClock = {
    now: () => now,
    setTimeout: (fn, ms) => {
      const id = nextId++;
      scheduledDelays.push(ms);
      timers.set(id, { id, fn, at: now + Math.max(0, ms) });
      return id;
    },
    clearTimeout: (id) => {
      timers.delete(id as number);
    },
  };

  async function flushMicrotasks(rounds = 8) {
    for (let i = 0; i < rounds; i += 1) {
      await Promise.resolve();
    }
  }

  async function advance(ms: number) {
    await flushMicrotasks();
    const target = now + ms;
    for (;;) {
      let earliest: TimerEntry | null = null;
      for (const entry of timers.values()) {
        if (
          entry.at <= target &&
          (!earliest || entry.at < earliest.at || (entry.at === earliest.at && entry.id < earliest.id))
        ) {
          earliest = entry;
        }
      }
      if (!earliest) break;
      now = earliest.at;
      timers.delete(earliest.id);
      earliest.fn();
      await flushMicrotasks();
    }
    now = target;
    await flushMicrotasks();
  }

  return {
    clock,
    activeTimers: () => timers.size,
    scheduledDelays: () => [...scheduledDelays],
    flushMicrotasks,
    advance,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('pollUntilState', () => {
  test('aborts immediately on page exit at 1s with zero post-unmount requests or leftover timers', async () => {
    const fake = createFakePollingClock();
    const controller = new AbortController();
    let calls = 0;

    const resultPromise = pollUntilState({
      fetchList: async () => {
        calls += 1;
        return { plugins: [{ id: 'p1', ready: false }] };
      },
      findItem: (response) => response.plugins.find((item) => item.id === 'p1') ?? null,
      predicate: (item) => item.ready,
      timeoutMs: 15_000,
      intervalMs: 500,
      signal: controller.signal,
      clock: fake.clock,
    });

    await fake.advance(1000);
    expect(calls).toBe(3); // t=0, 500, 1000
    expect(fake.activeTimers()).toBe(1);

    controller.abort();
    await fake.flushMicrotasks();
    expect(fake.activeTimers()).toBe(0);

    await fake.advance(15_000);
    const result = await resultPromise;
    expect(result.aborted).toBe(true);
    expect(result.timedOut).toBe(false);
    expect(calls).toBe(3);
    expect(fake.activeTimers()).toBe(0);
  });

  test('resolves aborted immediately even if an in-flight fetch hangs or rejects later', async () => {
    const fake = createFakePollingClock();
    const controller = new AbortController();
    const pending = deferred<{ plugins: Array<{ id: string; ready: boolean }> }>();
    let calls = 0;

    const resultPromise = pollUntilState({
      fetchList: () => {
        calls += 1;
        return pending.promise;
      },
      findItem: (response) => response.plugins[0] ?? null,
      predicate: (item) => item.ready,
      timeoutMs: 15_000,
      intervalMs: 500,
      signal: controller.signal,
      clock: fake.clock,
    });

    await fake.flushMicrotasks();
    expect(calls).toBe(1);

    let settled = false;
    void resultPromise.then(() => {
      settled = true;
    });

    controller.abort();
    await fake.flushMicrotasks();
    expect(settled).toBe(true);

    const result = await resultPromise;
    expect(result).toEqual({ response: null, plugin: null, timedOut: false, aborted: true });
    expect(fake.activeTimers()).toBe(0);

    // Late rejection from the abandoned request must not trigger an unhandled rejection.
    pending.reject(new Error('late network error after unmount'));
    await fake.flushMicrotasks();
    expect(calls).toBe(1);
  });

  test('short-circuits with zero requests when signal is already aborted', async () => {
    const fake = createFakePollingClock();
    const controller = new AbortController();
    controller.abort();
    let calls = 0;

    const result = await pollUntilState({
      fetchList: async () => {
        calls += 1;
        return { plugins: [] as Array<{ id: string }> };
      },
      findItem: () => null,
      predicate: () => false,
      signal: controller.signal,
      clock: fake.clock,
    });

    expect(result).toEqual({ response: null, plugin: null, timedOut: false, aborted: true });
    expect(calls).toBe(0);
    expect(fake.activeTimers()).toBe(0);
  });

  test('resolves ready without leaking timers when predicate succeeds before deadline', async () => {
    const fake = createFakePollingClock();
    let calls = 0;

    const resultPromise = pollUntilState({
      fetchList: async () => {
        calls += 1;
        return { plugins: [{ id: 'p1', ready: calls >= 3 }] };
      },
      findItem: (response) => response.plugins[0] ?? null,
      predicate: (item) => item.ready,
      timeoutMs: 15_000,
      intervalMs: 500,
      clock: fake.clock,
    });

    await fake.advance(1000);
    const result = await resultPromise;
    expect(result.aborted).toBe(false);
    expect(result.timedOut).toBe(false);
    expect(result.plugin?.ready).toBe(true);
    expect(calls).toBe(3);
    expect(fake.activeTimers()).toBe(0);
  });

  test('times out cleanly at deadline and propagates non-aborted fetch errors', async () => {
    const fake = createFakePollingClock();
    let calls = 0;

    const timeoutPromise = pollUntilState({
      fetchList: async () => {
        calls += 1;
        return { plugins: [{ id: 'p1', ready: false }] };
      },
      findItem: (response) => response.plugins[0] ?? null,
      predicate: (item) => item.ready,
      timeoutMs: 1000,
      intervalMs: 500,
      clock: fake.clock,
    });

    await fake.advance(1000);
    const timedOut = await timeoutPromise;
    expect(timedOut.aborted).toBe(false);
    expect(timedOut.timedOut).toBe(true);
    expect(calls).toBe(3);
    expect(fake.activeTimers()).toBe(0);

    await expect(
      pollUntilState({
        fetchList: async () => {
          throw new Error('backend 500');
        },
        findItem: () => null,
        predicate: () => false,
        clock: fake.clock,
      })
    ).rejects.toThrow('backend 500');
  });

  test('sanitizes non-positive or non-finite intervalMs and negative timeoutMs', async () => {
    const fake = createFakePollingClock();
    let calls = 0;

    const resultPromise = pollUntilState({
      fetchList: async () => {
        calls += 1;
        return { plugins: [{ id: 'p1', ready: calls >= 2 }] };
      },
      findItem: (response) => response.plugins[0] ?? null,
      predicate: (item) => item.ready,
      timeoutMs: 1000,
      intervalMs: -100,
      clock: fake.clock,
    });

    await fake.advance(500);
    const result = await resultPromise;
    expect(result.timedOut).toBe(false);
    expect(result.aborted).toBe(false);
    expect(fake.scheduledDelays()).toEqual([500]);

    const immediateTimeout = await pollUntilState({
      fetchList: async () => ({ plugins: [{ id: 'p1', ready: false }] }),
      findItem: (response) => response.plugins[0] ?? null,
      predicate: (item) => item.ready,
      timeoutMs: -50,
      intervalMs: 0,
      clock: fake.clock,
    });
    expect(immediateTimeout.timedOut).toBe(true);
    expect(fake.activeTimers()).toBe(0);
  });
});

describe('createPollingScope', () => {
  test('supports StrictMode remount, aborts pre-poll mutations on exit, and supersedes overlapping polls', () => {
    const firstScope = pluginPollingCore.createPollingScope();
    const firstOpSignal = firstScope.startOperation();
    expect(firstScope.aborted).toBe(false);
    expect(firstOpSignal.aborted).toBe(false);

    // Concurrent second operation supersedes the first without aborting the page scope.
    const secondOpSignal = firstScope.startOperation();
    expect(firstOpSignal.aborted).toBe(true);
    expect(secondOpSignal.aborted).toBe(false);
    expect(firstScope.aborted).toBe(false);

    // Simulated StrictMode cleanup / page unmount aborts both scope and active operation.
    firstScope.abort();
    firstScope.abort(); // idempotent
    expect(firstScope.aborted).toBe(true);
    expect(secondOpSignal.aborted).toBe(true);

    // Starting an operation on an already-aborted scope returns an already-aborted signal.
    expect(firstScope.startOperation().aborted).toBe(true);

    // Fresh scope on remount is active.
    const remountedScope = pluginPollingCore.createPollingScope();
    expect(remountedScope.aborted).toBe(false);
    expect(remountedScope.startOperation().aborted).toBe(false);
  });

  test('superseding an overlapping poll stops the first poll before its next request', async () => {
    const fake = createFakePollingClock();
    const scope = pluginPollingCore.createPollingScope();
    let firstCalls = 0;
    let secondCalls = 0;

    const firstSignal = scope.startOperation();
    const firstPoll = pollUntilState({
      fetchList: async () => {
        firstCalls += 1;
        return { plugins: [{ id: 'p1', ready: false }] };
      },
      findItem: (response) => response.plugins[0] ?? null,
      predicate: (item) => item.ready,
      timeoutMs: 5000,
      intervalMs: 500,
      signal: firstSignal,
      clock: fake.clock,
    });

    await fake.advance(500);
    expect(firstCalls).toBe(2);

    const secondSignal = scope.startOperation();
    const secondPoll = pollUntilState({
      fetchList: async () => {
        secondCalls += 1;
        return { plugins: [{ id: 'p1', ready: secondCalls >= 2 }] };
      },
      findItem: (response) => response.plugins[0] ?? null,
      predicate: (item) => item.ready,
      timeoutMs: 5000,
      intervalMs: 500,
      signal: secondSignal,
      clock: fake.clock,
    });

    await fake.advance(500);
    const [firstResult, secondResult] = await Promise.all([firstPoll, secondPoll]);
    expect(firstResult.aborted).toBe(true);
    expect(firstCalls).toBe(2);
    expect(secondResult.aborted).toBe(false);
    expect(secondResult.timedOut).toBe(false);
    expect(secondCalls).toBe(2);
    expect(fake.activeTimers()).toBe(0);
  });
});

describe('plugin polling wiring and compatibility', () => {
  const pollingSource = readFileSync(
    new URL('../src/features/plugins/pluginPolling.ts', import.meta.url),
    'utf8'
  );
  const pluginsPageSource = readFileSync(
    new URL('../src/features/plugins/PluginsPage.tsx', import.meta.url),
    'utf8'
  );
  const storePageSource = readFileSync(
    new URL('../src/features/plugins/PluginStorePage.tsx', import.meta.url),
    'utf8'
  );

  test('pluginPolling preserves positional signatures and delegates both waiters to pollUntilState', () => {
    expect(pollingSource).toContain('export async function waitForPluginState(');
    expect(pollingSource).toContain('export async function waitForPluginStoreState(');
    expect(pollingSource).toContain('signal?: AbortSignal');
    expect(pollingSource.match(/return pollUntilState\(/g)?.length).toBe(2);
    expect(pollingSource).not.toContain('window.setTimeout');
  });

  test('PluginsPage keeps aborted scope across unmount and captures operation signal before mutations', () => {
    expect(pluginsPageSource).toContain('createPollingScope');
    expect(pluginsPageSource).toContain('pollAbortRef');
    expect(pluginsPageSource).not.toContain('pollAbortRef.current = null');
    expect(pluginsPageSource).toContain('const signal = scope.startOperation();');
    expect(pluginsPageSource).toContain('if (signal.aborted) return;');
    expect(pluginsPageSource).toContain('if (!signal.aborted)');
    expect(pluginsPageSource).toContain("status === 'aborted'");
    expect(pluginsPageSource).toContain('usePluginPageScopeTokens');
    expect(pluginsPageSource).toContain('useScopedState');
    expect(pluginsPageSource).not.toContain('${apiBase}\\0${managementKey}');
  });

  test('PluginStorePage keeps aborted scope across unmount and guards install modal state updates', () => {
    expect(storePageSource).toContain('createPollingScope');
    expect(storePageSource).toContain('pollAbortRef');
    expect(storePageSource).not.toContain('pollAbortRef.current = null');
    expect(storePageSource).toContain('const signal = scope.startOperation();');
    expect(storePageSource).toContain('installedState.aborted');
    expect(storePageSource).toContain('registeredState.aborted');
    expect(storePageSource).not.toContain('if (pollAbortRef.current?.aborted) return;');
    expect(storePageSource).toContain('if (!completed) return;');
    expect(storePageSource).toContain('usePluginPageScopeTokens');
    expect(storePageSource).toContain('useScopedState');
    expect(storePageSource).not.toContain('${apiBase}\\0${managementKey}');
  });
});

describe('plugin pages async lifecycle regression', () => {
  test('PluginsPage unlocks mutatingID after reconnect and isolates stale toggle rejections', () => {
    runLifecycleScenario('plugins-reconnect-toggle');
  });

  test('PluginsPage cleans up config loading, config saving, and stale delete confirmations across reconnect and server switch', () => {
    runLifecycleScenario('plugins-reconnect-config-and-delete');
  });

  test('PluginsPage reloads and clears loading when apiBase or managementKey changes while connected', () => {
    runLifecycleScenario('plugins-server-switch-loading');
  });

  test('PluginsPage ignores out-of-order list responses, stale rejections, and slow refreshes superseded by toggle polling', () => {
    runLifecycleScenario('plugins-out-of-order-and-rejection');
  });

  test('PluginsPage performs zero post-unmount state writes, cache clears, or notifications', () => {
    runLifecycleScenario('plugins-unmount-cleanup');
  });

  test('PluginStorePage unlocks installingKey after reconnect and keeps aborted install modals open for retry or close', () => {
    runLifecycleScenario('store-reconnect-install');
  });

  test('PluginStorePage reloads on server switch and prevents stale list loads from overwriting newer or post-install state', () => {
    runLifecycleScenario('store-server-switch-and-out-of-order');
  });

  test('PluginStorePage cancels resize animation frames and suppresses all post-unmount writes and notifications', () => {
    runLifecycleScenario('store-unmount-cleanup');
  });

  test('PluginsPage clears stale list, logos, errors, and config sheet on first render after server or key switch while preserving same-server reconnect draft', () => {
    runLifecycleScenario('plugins-first-paint-server-and-key-switch');
  });

  test('PluginStorePage clears stale cards, logos, banners, and install modals on first render after server or key switch while preserving same-server reconnect modal', () => {
    runLifecycleScenario('store-first-paint-server-and-key-switch');
  });
});
