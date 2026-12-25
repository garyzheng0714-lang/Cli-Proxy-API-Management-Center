import { useProviderRecentRequests } from '@/components/providers/hooks/useProviderRecentRequests';
import type { ApiKeyUsageResponse } from '@/utils/recentRequests';
import {
  ComponentHarness,
  assert,
  createStepQueue,
  deferred,
  flushMicrotasks,
  runtimeEnv,
  settleAndFlush,
  type ScenarioContext,
} from '../lifecycleHarness';

export const recentRequestsScenarios: Record<string, (ctx: ScenarioContext) => Promise<void>> = {
  // 55-3: useProviderRecentRequests settled while disabled -> reconnect must not stick isLoading=true
  'recent-reconnect-settled-while-disabled': async (ctx) => {
    ctx.setAuth({ apiBase: 'https://server-recent-1.local', managementKey: 'key-recent-1' });
    let enabled = true;
    const usageGate = deferred<ApiKeyUsageResponse>();
    const usageQueue = createStepQueue([() => usageGate.promise]);
    ctx.apis.apiKeyUsageApi.getUsage = usageQueue.fn;

    const h = new ComponentHarness(() => useProviderRecentRequests({ enabled }));
    let state = h.render();
    assert(usageQueue.calls() === 1 && state.isLoading === true, 'initial fetch started');

    enabled = false;
    state = h.render();
    assert(state.isLoading === false, 'loading hidden while disabled');

    usageGate.resolve({ openai: { key1: { success: 5 } } });
    await settleAndFlush(h);

    enabled = true;
    h.render();
    state = await settleAndFlush(h);

    assert(usageQueue.calls() === 1, 'reused fresh cache without extra network call');
    assert(state.usageByProvider.size === 1, 'restored fresh cached usage');
    assert(state.isLoading === false, 'isLoading must be false after reconnect hits fresh cache');
    h.unmount();
  },

  // In-flight request still running across reconnect (both cold cache and warm cache forced refresh)
  'recent-reconnect-still-inflight': async (ctx) => {
    ctx.setAuth({ apiBase: 'https://server-recent-2.local', managementKey: 'key-recent-2' });
    let enabled = true;
    const req1 = deferred<ApiKeyUsageResponse>();
    const req2 = deferred<ApiKeyUsageResponse>();
    const usageQueue = createStepQueue([() => req1.promise, () => req2.promise]);
    ctx.apis.apiKeyUsageApi.getUsage = usageQueue.fn;

    const h = new ComponentHarness(() => useProviderRecentRequests({ enabled }));
    h.render();
    assert(usageQueue.calls() === 1, 'cold req1 started');

    enabled = false;
    h.render();
    enabled = true;
    h.render();
    let state = await settleAndFlush(h);

    assert(usageQueue.calls() === 1, 'joined existing in-flight req1 instead of duplicating request');
    assert(state.isLoading === true, 'isLoading remains true while req1 is still in flight');

    req1.resolve({ openai: { key1: { success: 5 } } });
    state = await settleAndFlush(h);
    assert(state.isLoading === false, 'isLoading clears when req1 resolves');
    assert(state.usageByProvider.size === 1, 'cold req1 data applied');

    const refreshPromise = state.refreshRecentRequests();
    h.flushIfDirty();
    assert(usageQueue.calls() === 2, 'forced refresh started req2');

    enabled = false;
    h.render();
    enabled = true;
    h.render();
    state = await settleAndFlush(h);
    assert(usageQueue.calls() === 2, 'reconnect joins in-flight req2 without firing req3');
    assert(state.isLoading === true, 'isLoading reflects in-flight req2 across reconnect over warm cache');

    req2.resolve({
      openai: { key1: { success: 9 } },
      anthropic: { key2: { success: 3 } },
    });
    state = await settleAndFlush(h, refreshPromise);
    assert(state.isLoading === false, 'isLoading clears after req2 resolves');
    assert(state.usageByProvider.size === 2, 'new req2 payload replaces warm cache');
    h.unmount();
  },

  // Rejection while disabled / active + out-of-order server switch
  'recent-rejection-and-out-of-order-scopes': async (ctx) => {
    ctx.setAuth({ apiBase: 'https://server-recent-a.local', managementKey: 'key-a' });
    let enabled = true;

    const req1 = deferred<ApiKeyUsageResponse>();
    const req2 = deferred<ApiKeyUsageResponse>();
    const req3 = deferred<ApiKeyUsageResponse>();
    const reqWarmReject = deferred<ApiKeyUsageResponse>();
    const reqServerA = deferred<ApiKeyUsageResponse>();
    const reqServerB = deferred<ApiKeyUsageResponse>();
    const usageQueue = createStepQueue([
      () => req1.promise,
      () => req2.promise,
      () => req3.promise,
      () => reqWarmReject.promise,
      () => reqServerA.promise,
      () => reqServerB.promise,
    ]);
    ctx.apis.apiKeyUsageApi.getUsage = usageQueue.fn;

    const h = new ComponentHarness(() => useProviderRecentRequests({ enabled }));
    h.render();
    assert(usageQueue.calls() === 1, 'initial req1 started');

    enabled = false;
    h.render();
    req1.reject(new Error('network blip while disconnected'));
    await settleAndFlush(h);

    enabled = true;
    h.render();
    let state = await settleAndFlush(h);
    assert(usageQueue.calls() === 2, 'retrying after failed request on reconnect');
    assert(state.isLoading === true, 'loading true for retry req2');

    req2.resolve({ openai: { key1: { success: 7 } } });
    state = await settleAndFlush(h);
    assert(state.isLoading === false && state.usageByProvider.size === 1, 'req2 succeeded');

    const failedRefresh = state.refreshRecentRequests();
    h.flushIfDirty();
    req3.reject(new Error('temporary 503'));
    state = await settleAndFlush(h, failedRefresh);
    assert(state.isLoading === false && state.usageByProvider.size === 1, 'failed refresh preserves warm cache');

    const warmRefreshPromise = state.refreshRecentRequests();
    h.flushIfDirty();
    enabled = false;
    h.render();
    reqWarmReject.reject(new Error('503 while disconnected over warm cache'));
    await settleAndFlush(h, warmRefreshPromise);
    enabled = true;
    h.render();
    state = await settleAndFlush(h);
    assert(
      state.isLoading === false && state.usageByProvider.size === 1,
      'reconnect after warm-cache refresh rejection while disabled keeps warm cache and isLoading=false'
    );

    const refreshA = state.refreshRecentRequests();
    h.flushIfDirty();
    ctx.setAuth({ apiBase: 'https://server-recent-b.local' });
    h.render();
    await settleAndFlush(h);

    assert(usageQueue.calls() === 6, 'server-b started its own fetch');
    reqServerB.resolve({ anthropic: { keyB: { success: 4 } } });
    await settleAndFlush(h);

    reqServerA.resolve({ openai: { keyOld: { success: 99 } } });
    state = await settleAndFlush(h, refreshA);
    assert(state.isLoading === false, 'server-b loading false');
    assert(
      state.usageByProvider.has('anthropic') && !state.usageByProvider.has('openai'),
      'late server-a response must not overwrite server-b'
    );
    h.unmount();
  },

  // Hidden tab pause/resume + unmount cleanup
  'recent-visibility-hidden-and-unmount': async (ctx) => {
    ctx.setAuth({ apiBase: 'https://server-recent-vis.local', managementKey: 'key-vis' });
    let enabled = true;
    const unmountGate = deferred<ApiKeyUsageResponse>();
    let usageCalls = 0;
    ctx.apis.apiKeyUsageApi.getUsage = () => {
      usageCalls += 1;
      if (usageCalls === 3) return unmountGate.promise;
      return Promise.resolve({ openai: { key1: { success: usageCalls } } });
    };

    const h = new ComponentHarness(() => useProviderRecentRequests({ enabled }));
    h.render();
    await settleAndFlush(h);
    assert(usageCalls === 1, 'initial load completed');
    assert(runtimeEnv.activeIntervalCount() === 1, '240s interval registered while visible');
    assert(runtimeEnv.documentListenerCount('visibilitychange') === 1, 'visibilitychange listener registered');

    runtimeEnv.dispatchVisibility(true);
    assert(runtimeEnv.activeIntervalCount() === 0, 'interval paused when tab hidden');
    runtimeEnv.advanceIntervals(600_000);
    await flushMicrotasks();
    assert(usageCalls === 1, 'zero fetches while hidden for 10 minutes');

    runtimeEnv.dispatchVisibility(false);
    let state = await settleAndFlush(h);
    assert(usageCalls === 2, 'resuming after stale hidden duration fetches once');
    assert(state.isLoading === false, 'catch-up fetch finished cleanly');

    runtimeEnv.dispatchVisibility(true);
    enabled = false;
    h.render();
    assert(runtimeEnv.documentListenerCount('visibilitychange') === 0, 'disabled hook removes visibility listener');
    assert(runtimeEnv.activeIntervalCount() === 0, 'disabled hook clears interval');
    runtimeEnv.dispatchVisibility(false);
    await flushMicrotasks();
    assert(usageCalls === 2, 'no fetch when resumed while disabled');

    enabled = true;
    h.render();
    state = await settleAndFlush(h);
    const inFlightRefresh = state.refreshRecentRequests();
    h.flushIfDirty();
    assert(usageCalls === 3, 'in-flight refresh started before unmount');

    h.unmount();
    assert(runtimeEnv.activeIntervalCount() === 0, 'unmount clears interval');
    assert(runtimeEnv.documentListenerCount('visibilitychange') === 0, 'unmount removes visibility listener');

    unmountGate.reject(new Error('late reject after unmount'));
    await inFlightRefresh;
    await flushMicrotasks();
    assert(h.postUnmountStateWrites === 0, 'zero post-unmount state writes on useProviderRecentRequests');
  },
};
