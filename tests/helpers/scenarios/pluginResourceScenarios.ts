import type { PluginListResponse } from '@/types';
import { PluginResourcePage } from '@/features/plugins/PluginResourcePage';
import { PLUGIN_RESOURCES_REFRESH_EVENT } from '@/features/plugins/pluginResources';
import {
  ComponentHarness,
  assert,
  collectRenderedStrings,
  createStepQueue,
  deferred,
  findElements,
  flushMicrotasks,
  getTypeName,
  makePlugin,
  makePluginList,
  runtimeEnv,
  settleAndFlush,
  type ScenarioContext,
} from '../lifecycleHarness';

const makeResourceResponse = (
  pluginId: string,
  menuPath: string,
  options: { label?: string; effectiveEnabled?: boolean; extraMenus?: Array<{ menu: string; path: string; description: string }> } = {}
): PluginListResponse =>
  makePluginList([
    makePlugin(pluginId, {
      enabled: true,
      effectiveEnabled: options.effectiveEnabled ?? true,
      menus: [
        { menu: options.label ?? `${pluginId} Panel`, path: menuPath, description: 'Panel' },
        ...(options.extraMenus ?? []),
      ],
    }),
  ]);

const getIframes = (result: unknown) =>
  findElements(result, (el) => getTypeName(el) === 'iframe');

const getEmptyStates = (result: unknown) =>
  findElements(result, (el) => getTypeName(el) === 'EmptyState');

const isLoadingPanel = (result: unknown) =>
  findElements(result, (el) => el.props.className === 'statusPanel').length === 1;

export const pluginResourceScenarios: Record<string, (ctx: ScenarioContext) => Promise<void>> = {
  // Server (apiBase) switch: first render MUST NOT combine stale menu with new apiBase;
  // late resolves/rejects from old servers and A->B->A bounces are isolated.
  'resource-server-switch-first-render-and-isolation': async (ctx) => {
    runtimeEnv.setRouteParams({ pluginId: 'p1', menuIndex: '0' });
    const reqA1 = deferred<PluginListResponse>();
    const reqB1 = deferred<PluginListResponse>();
    const reqA2 = deferred<PluginListResponse>();
    const reqB2 = deferred<PluginListResponse>();
    const reqA3 = deferred<PluginListResponse>();
    const listQueue = createStepQueue([
      () => reqA1.promise,
      () => reqB1.promise,
      () => reqA2.promise,
      () => reqB2.promise,
      () => reqA3.promise,
    ]);
    ctx.apis.pluginsApi.list = listQueue.fn;

    const h = new ComponentHarness(() => PluginResourcePage());
    h.render();
    assert(listQueue.calls() === 1, 'initial load for server-a started');
    assert(isLoadingPanel(h.lastResult), 'loading state shown on mount');

    reqA1.resolve(makeResourceResponse('p1', '/plugins/p1/server-a.html', { label: 'Server A UI' }));
    await settleAndFlush(h);

    let iframes = getIframes(h.lastResult);
    assert(iframes.length === 1, 'server-a iframe rendered');
    assert(
      iframes[0].props.src === 'https://server-a.local/plugins/p1/server-a.html',
      `expected server-a iframe src, got ${String(iframes[0].props.src)}`
    );
    assert(iframes[0].props.referrerPolicy === 'no-referrer', 'referrerPolicy preserved');
    assert(
      iframes[0].props.allow === 'clipboard-read; clipboard-write',
      'iframe allow permissions unchanged'
    );

    // Switch apiBase while connected: check FIRST SYNCHRONOUS RENDER BEFORE useEffect!
    ctx.setAuth({ apiBase: 'https://server-b.local' });
    const firstRenderOnB = h.renderOnly();
    assert(
      getIframes(firstRenderOnB).length === 0,
      'first render after apiBase switch MUST NOT render stale menu against new server-b apiBase'
    );
    assert(
      !collectRenderedStrings(firstRenderOnB).some((s) => s.includes('server-a.html')),
      'stale server-a menu path must not leak into server-b first render'
    );
    assert(isLoadingPanel(firstRenderOnB), 'first render after apiBase switch shows loading');

    // Run effects -> must trigger fresh load for server-b
    h.flushEffects();
    assert(listQueue.calls() === 2, 'apiBase switch while connected must reload pluginsApi.list()');

    // Switch B -> A -> B -> A while previous requests are pending: late responses ignored
    ctx.setAuth({ apiBase: 'https://server-a.local' });
    const firstRenderBackA = h.renderOnly();
    assert(getIframes(firstRenderBackA).length === 0, 'bounce back to A clears stale state on first render');
    h.flushEffects();
    assert(listQueue.calls() === 3, 'returning to server-a starts fresh request #3');

    ctx.setAuth({ apiBase: 'https://server-b.local' });
    h.render();
    assert(listQueue.calls() === 4, 'switching to server-b starts fresh request #4');

    // Earlier server-b #2 resolves and server-a #3 rejects while server-b #4 is still pending
    reqB1.resolve(makeResourceResponse('p1', '/plugins/p1/stale-b1.html'));
    reqA2.reject(new Error('stale server-a failure'));
    await settleAndFlush(h);
    assert(isLoadingPanel(h.lastResult), 'stale responses must not clear loading while req #4 is pending');
    assert(getIframes(h.lastResult).length === 0, 'stale B1 must not render during B2');
    assert(getEmptyStates(h.lastResult).length === 0, 'stale A2 rejection must not render error');

    // Active server-b #4 resolves
    reqB2.resolve(makeResourceResponse('p1', '/plugins/p1/server-b.html', { label: 'Server B UI' }));
    await settleAndFlush(h);
    iframes = getIframes(h.lastResult);
    assert(iframes.length === 1, 'server-b iframe rendered after #4 resolves');
    assert(
      iframes[0].props.src === 'https://server-b.local/plugins/p1/server-b.html',
      `expected server-b iframe src, got ${String(iframes[0].props.src)}`
    );

    // Bounce back to A (#5) and verify late B resolves never taint A
    ctx.setAuth({ apiBase: 'https://server-a.local' });
    assert(getIframes(h.renderOnly()).length === 0, 'first render on return to A has zero iframes');
    h.flushEffects();
    assert(listQueue.calls() === 5, 'request #5 started for server-a');
    reqA3.resolve(makeResourceResponse('p1', '/plugins/p1/final-a.html'));
    await settleAndFlush(h);
    iframes = getIframes(h.lastResult);
    assert(
      iframes.length === 1 && iframes[0].props.src === 'https://server-a.local/plugins/p1/final-a.html',
      'final server-a iframe rendered cleanly'
    );
    h.unmount();
  },

  // managementKey switch on the SAME apiBase: first render drops old iframe, reloads,
  // isolates late resolve/reject, never leaks managementKey anywhere in rendered output.
  'resource-management-key-switch-and-no-credential-leak': async (ctx) => {
    const secretKeyA = 'mgmt-secret-alpha-9911';
    const secretKeyB = 'mgmt-secret-beta-7733';
    ctx.setAuth({ apiBase: 'https://shared-host.local', managementKey: secretKeyA });
    runtimeEnv.setRouteParams({ pluginId: 'p1', menuIndex: '0' });

    const reqKeyA = deferred<PluginListResponse>();
    const reqKeyB = deferred<PluginListResponse>();
    const reqKeyAStale = deferred<PluginListResponse>();
    const reqKeyBFinal = deferred<PluginListResponse>();
    const listQueue = createStepQueue([
      () => reqKeyA.promise,
      () => reqKeyB.promise,
      () => reqKeyAStale.promise,
      () => reqKeyBFinal.promise,
    ]);
    ctx.apis.pluginsApi.list = listQueue.fn;

    const assertNoSecretsRendered = (tree: unknown, phase: string) => {
      const text = collectRenderedStrings(tree).join('\n');
      assert(!text.includes(secretKeyA), `secretKeyA leaked into rendered output during ${phase}`);
      assert(!text.includes(secretKeyB), `secretKeyB leaked into rendered output during ${phase}`);
    };

    const h = new ComponentHarness(() => PluginResourcePage());
    h.render();
    reqKeyA.resolve(makeResourceResponse('p1', '/plugins/p1/key-a.html', { label: 'Key A Panel' }));
    await settleAndFlush(h);

    let iframes = getIframes(h.lastResult);
    assert(
      iframes.length === 1 && iframes[0].props.src === 'https://shared-host.local/plugins/p1/key-a.html',
      'key-a iframe rendered'
    );
    assertNoSecretsRendered(h.lastResult, 'key-a loaded');

    // Switch managementKey on SAME apiBase while connected: FIRST RENDER must drop key-a iframe!
    ctx.setAuth({ managementKey: secretKeyB });
    const firstRenderKeyB = h.renderOnly();
    assert(
      getIframes(firstRenderKeyB).length === 0,
      'first render after managementKey switch MUST NOT keep key-a iframe'
    );
    assert(isLoadingPanel(firstRenderKeyB), 'first render after managementKey switch shows loading');
    assertNoSecretsRendered(firstRenderKeyB, 'key-b first render');

    h.flushEffects();
    assert(listQueue.calls() === 2, 'managementKey switch must trigger reload');

    // Key B does not have p1 -> must show not_found instead of key-a iframe
    reqKeyB.resolve(makePluginList([]));
    await settleAndFlush(h);
    assert(getIframes(h.lastResult).length === 0, 'no iframe when key-b lacks plugin');
    const emptyStates = getEmptyStates(h.lastResult);
    assert(
      emptyStates.length === 1 && emptyStates[0].props.title === 'plugin_resource.not_found',
      'key-b without plugin renders not_found'
    );
    assertNoSecretsRendered(h.lastResult, 'key-b not_found');

    // Start in-flight request under key-a, switch to key-b before key-a finishes:
    // key-b MUST NOT reuse key-a's in-flight request, and late key-a resolve/reject must be ignored.
    ctx.setAuth({ managementKey: secretKeyA });
    h.render();
    assert(listQueue.calls() === 3, 'key-a request #3 started');

    ctx.setAuth({ managementKey: secretKeyB });
    assert(getIframes(h.renderOnly()).length === 0, 'first render switching back to key-b has no iframe');
    h.flushEffects();
    assert(listQueue.calls() === 4, 'key-b MUST NOT reuse in-flight key-a request');

    reqKeyBFinal.resolve(
      makeResourceResponse('p1', '/plugins/p1/key-b.html', { label: 'Key B Panel' })
    );
    await settleAndFlush(h);

    reqKeyAStale.reject(new Error('late key-a 401'));
    await settleAndFlush(h);

    iframes = getIframes(h.lastResult);
    assert(
      iframes.length === 1 && iframes[0].props.src === 'https://shared-host.local/plugins/p1/key-b.html',
      'key-b iframe preserved after late key-a rejection'
    );
    assert(iframes[0].props.referrerPolicy === 'no-referrer', 'referrerPolicy remains no-referrer');
    assert(
      iframes[0].props.allow === 'clipboard-read; clipboard-write',
      'allow attribute remains restricted to clipboard-read; clipboard-write'
    );
    assertNoSecretsRendered(h.lastResult, 'key-b final');
    h.unmount();
  },

  // Out-of-order resolves & late rejections across header refresh and PLUGIN_RESOURCES_REFRESH_EVENT
  'resource-out-of-order-resolve-and-reject': async (ctx) => {
    runtimeEnv.setRouteParams({ pluginId: 'p1', menuIndex: '0' });
    const req1 = deferred<PluginListResponse>();
    const req2 = deferred<PluginListResponse>();
    const req3 = deferred<PluginListResponse>();
    const req4 = deferred<PluginListResponse>();
    const req5 = deferred<PluginListResponse>();
    const req6 = deferred<PluginListResponse>();
    const listQueue = createStepQueue([
      () => req1.promise,
      () => req2.promise,
      () => req3.promise,
      () => req4.promise,
      () => req5.promise,
      () => req6.promise,
    ]);
    ctx.apis.pluginsApi.list = listQueue.fn;

    const h = new ComponentHarness(() => PluginResourcePage());
    h.render();
    assert(listQueue.calls() === 1, 'initial req1 started');

    // Header refresh starts req2 while req1 is pending; req2 resolves first, req1 resolves late
    const refresh2 = ctx.triggerHeaderRefresh();
    assert(listQueue.calls() === 2, 'header refresh forced new req2');

    req2.resolve(makeResourceResponse('p1', '/plugins/p1/v2.html'));
    await settleAndFlush(h, refresh2);
    assert(
      getIframes(h.lastResult)[0].props.src === 'https://server-a.local/plugins/p1/v2.html',
      'v2 iframe rendered'
    );

    req1.resolve(makeResourceResponse('p1', '/plugins/p1/v1-stale.html'));
    await settleAndFlush(h);
    assert(
      getIframes(h.lastResult)[0].props.src === 'https://server-a.local/plugins/p1/v2.html',
      'late req1 resolve must NOT overwrite fresh v2 iframe'
    );

    // PLUGIN_RESOURCES_REFRESH_EVENT starts slow req3, then header refresh starts fast req4;
    // req4 resolves, then slow req3 REJECTS -> must NOT show error or clear v4 iframe!
    ctx.notifyPluginResourcesChanged();
    assert(listQueue.calls() === 3, 'refresh event started req3');
    const refresh4 = ctx.triggerHeaderRefresh();
    assert(listQueue.calls() === 4, 'header refresh started req4');

    req4.resolve(makeResourceResponse('p1', '/plugins/p1/v4.html'));
    await settleAndFlush(h, refresh4);
    assert(
      getIframes(h.lastResult)[0].props.src === 'https://server-a.local/plugins/p1/v4.html',
      'v4 iframe rendered'
    );

    req3.reject(new Error('stale req3 502'));
    await settleAndFlush(h);
    assert(getEmptyStates(h.lastResult).length === 0, 'late req3 rejection must not show error');
    assert(
      getIframes(h.lastResult)[0].props.src === 'https://server-a.local/plugins/p1/v4.html',
      'v4 iframe preserved after stale req3 rejection'
    );

    // Earlier req5 rejects BEFORE newer req6 resolves: loading must stay true until req6 settles
    ctx.notifyPluginResourcesChanged();
    const refresh6 = ctx.triggerHeaderRefresh();
    assert(listQueue.calls() === 6, 'req5 and req6 started');

    req5.reject(new Error('stale req5 timeout'));
    await settleAndFlush(h);
    assert(isLoadingPanel(h.lastResult), 'stale req5 rejection must not drop loading while req6 pending');
    assert(getEmptyStates(h.lastResult).length === 0, 'stale req5 must not flash error while req6 pending');

    req6.resolve(makeResourceResponse('p1', '/plugins/p1/v6.html'));
    await settleAndFlush(h, refresh6);
    assert(
      getIframes(h.lastResult)[0].props.src === 'https://server-a.local/plugins/p1/v6.html',
      'req6 iframe rendered cleanly'
    );
    h.unmount();
  },

  // Disconnect/reconnect lifecycle + reusing the same in-flight request without duplicate redundant loads
  'resource-disconnect-reconnect-and-request-reuse': async (ctx) => {
    runtimeEnv.setRouteParams({ pluginId: 'p1', menuIndex: '0' });
    const req1 = deferred<PluginListResponse>();
    const req2 = deferred<PluginListResponse>();
    const req3 = deferred<PluginListResponse>();
    const req4 = deferred<PluginListResponse>();
    const req5 = deferred<PluginListResponse>();
    const req6 = deferred<PluginListResponse>();
    const listQueue = createStepQueue([
      () => req1.promise,
      () => req2.promise,
      () => req3.promise,
      () => req4.promise,
      () => req5.promise,
      () => req6.promise,
    ]);
    ctx.apis.pluginsApi.list = listQueue.fn;

    const h = new ComponentHarness(() => PluginResourcePage());
    h.render();
    assert(listQueue.calls() === 1, 'initial req1 started');

    // 1. StrictMode double-effect while req1 is in-flight MUST reuse req1 (no duplicate load!)
    h.simulateStrictModeRemount();
    assert(listQueue.calls() === 1, 'StrictMode remount must reuse in-flight req1 without duplicate load');

    // 2. Disconnect -> connecting -> error -> reconnect on SAME server/key while req1 is STILL pending
    ctx.setAuth({ connectionStatus: 'disconnected' });
    const firstRenderDisconnected = h.renderOnly();
    assert(getIframes(firstRenderDisconnected).length === 0, 'disconnected first render has zero iframes');
    assert(
      getEmptyStates(firstRenderDisconnected)[0]?.props.description ===
        'notification.connection_required',
      'disconnected first render immediately shows connection_required'
    );
    h.flushEffects();

    // Non-connected transitions and refresh events while disconnected emit ZERO API calls
    ctx.setAuth({ connectionStatus: 'connecting' });
    h.render();
    ctx.setAuth({ connectionStatus: 'error' });
    h.render();
    ctx.notifyPluginResourcesChanged();
    assert(listQueue.calls() === 1, 'zero network calls while disconnected/connecting/error');

    // Reconnect on SAME (apiBase, managementKey) while req1 is STILL in-flight -> REUSES req1!
    ctx.setAuth({ connectionStatus: 'connected' });
    const firstRenderReconnect = h.renderOnly();
    assert(isLoadingPanel(firstRenderReconnect), 'reconnect first render shows loading (no not_found flash)');
    h.flushEffects();
    assert(
      listQueue.calls() === 1,
      'reconnect on same server/key while req1 still in-flight must reuse req1'
    );

    req1.resolve(
      makeResourceResponse('p1', '/plugins/p1/menu0.html', {
        extraMenus: [{ menu: 'Menu 1', path: '/plugins/p1/menu1.html', description: 'Second' }],
      })
    );
    await settleAndFlush(h);
    assert(
      getIframes(h.lastResult)[0].props.src === 'https://server-a.local/plugins/p1/menu0.html',
      'reused req1 populates iframe after reconnect'
    );

    // 3. Switching route params (menuIndex 0 -> 1) or translator `t` on same server triggers ZERO extra loads
    runtimeEnv.setRouteParams({ pluginId: 'p1', menuIndex: '1' });
    h.render();
    assert(listQueue.calls() === 1, 'switching menuIndex on same server does not refetch');
    assert(
      getIframes(h.lastResult)[0].props.src === 'https://server-a.local/plugins/p1/menu1.html',
      'renders menu1 immediately from already-loaded data'
    );

    runtimeEnv.setTranslator((key) => `zh:${key}`);
    h.render();
    assert(listQueue.calls() === 1, 'changing translation function t must not trigger redundant refetch');

    // 4. Refresh starts req2 -> disconnect -> req2 RESOLVES while disconnected -> reconnect starts fresh req3
    const refreshBeforeDrop = ctx.triggerHeaderRefresh();
    assert(listQueue.calls() === 2, 'explicit refresh started req2');
    ctx.setAuth({ connectionStatus: 'disconnected' });
    h.render();
    req2.resolve(makeResourceResponse('p1', '/plugins/p1/while-disconnected.html'));
    await settleAndFlush(h, refreshBeforeDrop);
    assert(
      getEmptyStates(h.lastResult)[0]?.props.description === 'zh:notification.connection_required',
      'resolved response while disconnected must not replace connection_required'
    );

    ctx.setAuth({ connectionStatus: 'connected' });
    assert(isLoadingPanel(h.renderOnly()), 'reconnect after settled request shows loading on first render');
    h.flushEffects();
    assert(listQueue.calls() === 3, 'reconnect after settled request starts fresh req3');
    req3.resolve(
      makeResourceResponse('p1', '/plugins/p1/reconnected.html', {
        extraMenus: [{ menu: 'Menu 1', path: '/plugins/p1/reconnected-1.html', description: 'Reconnected' }],
      })
    );
    await settleAndFlush(h);
    assert(
      getIframes(h.lastResult)[0].props.src === 'https://server-a.local/plugins/p1/reconnected-1.html',
      'reconnected req3 renders fresh iframe'
    );

    // 5. Refresh starts req4 -> disconnect -> req4 REJECTS while disconnected -> reconnect starts fresh req5
    const refreshBeforeReject = ctx.triggerHeaderRefresh();
    assert(listQueue.calls() === 4, 'refresh started req4');
    ctx.setAuth({ connectionStatus: 'disconnected' });
    h.render();
    req4.reject(new Error('network lost during disconnect'));
    await settleAndFlush(h, refreshBeforeReject);

    ctx.setAuth({ connectionStatus: 'connected' });
    h.render();
    assert(listQueue.calls() === 5, 'reconnect after rejected request starts fresh req5');
    req5.resolve(
      makeResourceResponse('p1', '/plugins/p1/recovered.html', {
        extraMenus: [{ menu: 'Menu 1', path: '/plugins/p1/recovered-1.html', description: 'Recovered' }],
      })
    );
    await settleAndFlush(h);
    assert(
      getIframes(h.lastResult)[0].props.src === 'https://server-a.local/plugins/p1/recovered-1.html',
      'recovered cleanly after disconnect rejection'
    );

    // 6. Forced refresh in flight across disconnect -> reconnect reuses req6 without firing req7
    const forcedBeforeFlap = ctx.triggerHeaderRefresh();
    assert(listQueue.calls() === 6, 'forced refresh started req6');
    await ctx.reconnectSameServer(h);
    assert(listQueue.calls() === 6, 'reconnect reuses in-flight forced refresh req6');
    assert(isLoadingPanel(h.lastResult), 'loading stays true while reused req6 is in flight');
    req6.resolve(
      makeResourceResponse('p1', '/plugins/p1/forced.html', {
        extraMenus: [{ menu: 'Menu 1', path: '/plugins/p1/forced-1.html', description: 'Forced' }],
      })
    );
    await settleAndFlush(h, forcedBeforeFlap);
    assert(
      getIframes(h.lastResult)[0].props.src === 'https://server-a.local/plugins/p1/forced-1.html',
      'reused forced refresh req6 populates iframe cleanly'
    );
    h.unmount();
  },

  // Unmount cleanup (zero post-unmount writes, listener teardown) + error/encoding/path boundaries
  'resource-unmount-cleanup-and-boundaries': async (ctx) => {
    runtimeEnv.setRouteParams({ pluginId: 'p1', menuIndex: '0' });
    const req1 = deferred<PluginListResponse>();
    const req2 = deferred<PluginListResponse>();
    const listQueue = createStepQueue([() => req1.promise, () => req2.promise]);
    ctx.apis.pluginsApi.list = listQueue.fn;

    const baseRefreshListeners = runtimeEnv.windowListenerCount(PLUGIN_RESOURCES_REFRESH_EVENT);
    const h = new ComponentHarness(() => PluginResourcePage());
    h.render();
    assert(
      runtimeEnv.windowListenerCount(PLUGIN_RESOURCES_REFRESH_EVENT) === baseRefreshListeners + 1,
      'refresh event listener attached while mounted'
    );

    // Start a second in-flight request via refresh event, then unmount while both are pending
    ctx.notifyPluginResourcesChanged();
    assert(listQueue.calls() === 2, 'req2 started before unmount');
    h.unmount();

    assert(
      runtimeEnv.windowListenerCount(PLUGIN_RESOURCES_REFRESH_EVENT) === baseRefreshListeners,
      'refresh event listener removed on unmount'
    );
    await ctx.triggerHeaderRefresh();
    assert(listQueue.calls() === 2, 'header refresh cleared on unmount');

    req1.resolve(makeResourceResponse('p1', '/plugins/p1/after-unmount.html'));
    req2.reject(new Error('late reject after unmount'));
    await flushMicrotasks();
    assert(
      h.postUnmountStateWrites === 0,
      `expected 0 post-unmount state writes on PluginResourcePage, got ${h.postUnmountStateWrites}`
    );

    // Boundary checks on fresh mount: 404, generic error + language switch without refetch,
    // URL-encoded pluginId, disabled plugin, invalid menuIndex, absolute https:// URL.
    const h2 = new ComponentHarness(() => PluginResourcePage());
    let boundaryCalls = 0;
    ctx.apis.pluginsApi.list = async () => {
      boundaryCalls += 1;
      throw { status: 404 };
    };
    h2.render();
    await settleAndFlush(h2);
    assert(
      getEmptyStates(h2.lastResult)[0]?.props.description === 'plugin_management.unsupported_backend',
      '404 shows unsupported_backend'
    );

    // Changing translator re-translates 404 error without triggering another network call
    runtimeEnv.setTranslator((key) => `i18n:${key}`);
    h2.render();
    assert(boundaryCalls === 1, 'language change re-translates error without refetch');
    assert(
      getEmptyStates(h2.lastResult)[0]?.props.description ===
        'i18n:plugin_management.unsupported_backend',
      '404 error updated for new translator'
    );
    runtimeEnv.setTranslator((key) => key);

    // Synchronous throw from pluginsApi.list() is caught and clears loading cleanly
    ctx.apis.pluginsApi.list = () => {
      throw new Error('sync transport error');
    };
    await settleAndFlush(h2, ctx.triggerHeaderRefresh());
    assert(
      getEmptyStates(h2.lastResult)[0]?.props.description === 'sync transport error',
      'synchronous throw surfaces error message without hanging in loading'
    );

    // Empty non-404 error falls back to plugin_resource.load_failed
    ctx.apis.pluginsApi.list = async () => {
      throw {};
    };
    await settleAndFlush(h2, ctx.triggerHeaderRefresh());
    assert(
      getEmptyStates(h2.lastResult)[0]?.props.description === 'plugin_resource.load_failed',
      'non-404 empty error falls back to load_failed'
    );

    // URL-encoded pluginId + absolute external URL + disabled plugin + invalid menuIndex
    runtimeEnv.setRouteParams({ pluginId: 'my%20plugin', menuIndex: '0' });
    ctx.apis.pluginsApi.list = async () =>
      makePluginList([
        makePlugin('my plugin', {
          enabled: true,
          effectiveEnabled: true,
          menus: [{ menu: 'Docs', path: 'https://cdn.example.local/panel.html', description: 'Docs' }],
        }),
        makePlugin('disabled-plugin', {
          enabled: false,
          effectiveEnabled: false,
          menus: [{ menu: 'Hidden', path: '/plugins/disabled/index.html', description: 'Hidden' }],
        }),
      ]);
    await settleAndFlush(h2, ctx.triggerHeaderRefresh());
    assert(
      getIframes(h2.lastResult)[0]?.props.src === 'https://cdn.example.local/panel.html',
      'decoded pluginId and absolute menu URL resolved cleanly'
    );

    runtimeEnv.setRouteParams({ pluginId: 'disabled-plugin', menuIndex: '0' });
    h2.render();
    assert(
      getEmptyStates(h2.lastResult)[0]?.props.title === 'plugin_resource.not_found',
      'disabled plugin excluded from rendered resource'
    );

    runtimeEnv.setRouteParams({ pluginId: 'my%20plugin', menuIndex: '-1' });
    h2.render();
    assert(
      getEmptyStates(h2.lastResult)[0]?.props.title === 'plugin_resource.not_found',
      'invalid menuIndex renders not_found'
    );
    h2.unmount();
  },
};
