import type { AuthFilesResponse, PluginListResponse } from '@/types';
import { MainLayout } from '@/components/layout/MainLayout';
import { AUTH_FILES_CHANGED_EVENT } from '@/features/authFiles/authFilesEvents';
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
  type VNode,
} from '../lifecycleHarness';

const makeSidebarPluginResponse = (
  entries: Array<{
    id: string;
    logo?: string;
    menus: Array<{ menu: string; path: string; description?: string }>;
    effectiveEnabled?: boolean;
  }>
): PluginListResponse =>
  makePluginList(
    entries.map((entry) => ({
      ...makePlugin(entry.id, {
        enabled: true,
        effectiveEnabled: entry.effectiveEnabled ?? true,
        menus: entry.menus.map((m) => ({
          menu: m.menu,
          path: m.path,
          description: m.description ?? m.menu,
        })),
      }),
      logo: entry.logo ?? '',
    }))
  );

const makeAuthFilesResponse = (count: number, prefix = 'auth'): AuthFilesResponse => ({
  files: Array.from({ length: count }, (_, idx) => ({
    name: `${prefix}-${idx + 1}.json`,
  })),
  total: count,
});

const getNavLinks = (result: unknown): VNode[] =>
  findElements(result, (el) => getTypeName(el) === 'NavLink');

const getPluginNavLinks = (result: unknown): VNode[] =>
  getNavLinks(result).filter(
    (el) => typeof el.props.to === 'string' && el.props.to.startsWith('/plugin-pages/')
  );

const getPluginDrawerButtons = (result: unknown): VNode[] =>
  findElements(
    result,
    (el) =>
      getTypeName(el) === 'button' &&
      typeof el.props.className === 'string' &&
      el.props.className.includes('nav-drawer-toggle')
  );

const getPluginSidebarIcons = (result: unknown): VNode[] =>
  findElements(result, (el) => getTypeName(el) === 'PluginSidebarIcon');

const getAuthFilesNavLink = (result: unknown): VNode => {
  const link = getNavLinks(result).find((el) => el.props.to === '/auth-files');
  assert(link !== undefined, 'expected /auth-files NavLink in sidebar');
  return link;
};

const getAuthFilesBadgeNumber = (result: unknown): number | null => {
  const link = getAuthFilesNavLink(result);
  const badge = findElements(link, (el) => el.props.className === 'nav-badge')[0];
  if (!badge) return null;
  const num = Number(badge.props.children);
  return Number.isFinite(num) ? num : null;
};

const getAuthFilesBadgeSrText = (result: unknown): string | null => {
  const link = getAuthFilesNavLink(result);
  const sr = findElements(link, (el) => el.props.className === 'nav-badge-sr-only')[0];
  return sr && typeof sr.props.children === 'string' ? sr.props.children : null;
};

const getHeaderRefreshButton = (result: unknown): VNode => {
  const btn = findElements(
    result,
    (el) => getTypeName(el) === 'Button' && el.props.title === 'header.refresh_all'
  )[0];
  assert(btn !== undefined, 'expected header refresh-all Button');
  return btn;
};

const waitTick = () => new Promise<void>((resolve) => setTimeout(resolve, 10));

const setupConfigStub = (ctx: ScenarioContext): { calls: () => number } => {
  let configCalls = 0;
  ctx.setFetchConfig(async () => {
    configCalls += 1;
    return {};
  });
  return { calls: () => configCalls };
};

export const mainLayoutSidebarScenarios: Record<string, (ctx: ScenarioContext) => Promise<void>> = {
  // 1. Server (apiBase) switch: first render MUST NOT leak old plugin menus/logos or auth count;
  //    late responses/rejections from old servers and rapid A->B->A->B bounces are isolated.
  'sidebar-server-switch-first-render-and-isolation': async (ctx) => {
    setupConfigStub(ctx);
    runtimeEnv.setTranslator((key, opts) =>
      opts && 'count' in opts ? `${key}:${String(opts.count)}` : key
    );

    const pA1 = deferred<PluginListResponse>();
    const pB1 = deferred<PluginListResponse>();
    const pA2 = deferred<PluginListResponse>();
    const pB2 = deferred<PluginListResponse>();
    const aA1 = deferred<AuthFilesResponse>();
    const aB1 = deferred<AuthFilesResponse>();
    const aA2 = deferred<AuthFilesResponse>();
    const aB2 = deferred<AuthFilesResponse>();

    const pluginQueue = createStepQueue([
      () => pA1.promise,
      () => pB1.promise,
      () => pA2.promise,
      () => pB2.promise,
    ]);
    const authQueue = createStepQueue([
      () => aA1.promise,
      () => aB1.promise,
      () => aA2.promise,
      () => aB2.promise,
    ]);
    ctx.apis.pluginsApi.list = pluginQueue.fn;
    ctx.apis.authFilesApi.list = authQueue.fn;

    const h = new ComponentHarness(() => MainLayout());
    try {
      h.render();
      await waitTick();
      assert(pluginQueue.calls() === 1, 'initial plugin resources load started for server-a');
      assert(authQueue.calls() === 1, 'initial auth files count load started for server-a');

      pA1.resolve(
        makeSidebarPluginResponse([
          {
            id: 'p-alpha',
            logo: '/plugins/p-alpha/logo.png',
            menus: [{ menu: 'Alpha Panel', path: '/plugins/p-alpha/index.html' }],
          },
        ])
      );
      aA1.resolve(makeAuthFilesResponse(3, 'alpha'));
      await settleAndFlush(h);

      assert(getPluginNavLinks(h.lastResult).length === 1, 'server-a plugin nav rendered');
      assert(
        getPluginSidebarIcons(h.lastResult)[0]?.props.src ===
          'https://server-a.local/plugins/p-alpha/logo.png',
        'server-a plugin logo resolved against server-a'
      );
      assert(getAuthFilesBadgeNumber(h.lastResult) === 3, 'server-a authFilesCount badge is 3');
      assert(
        getAuthFilesBadgeSrText(h.lastResult) === 'sidebar.auth_files_count:3',
        'server-a authFilesCount sr label is 3'
      );

      // Switch apiBase while connected: check FIRST SYNCHRONOUS RENDER BEFORE effects!
      ctx.setAuth({ apiBase: 'https://server-b.local' });
      const firstRenderOnB = h.renderOnly();
      assert(
        getPluginNavLinks(firstRenderOnB).length === 0,
        'first render after apiBase switch MUST drop stale server-a plugin nav links'
      );
      assert(
        getPluginSidebarIcons(firstRenderOnB).length === 0,
        'first render after apiBase switch MUST NOT combine server-a logo with server-b apiBase'
      );
      assert(
        !collectRenderedStrings(firstRenderOnB).some((s) => s.includes('Alpha Panel')),
        'stale server-a plugin label must not appear on server-b first render'
      );
      assert(
        getAuthFilesBadgeNumber(firstRenderOnB) === null,
        'first render after apiBase switch MUST drop stale server-a authFilesCount badge'
      );
      assert(
        getAuthFilesBadgeSrText(firstRenderOnB) === null,
        'first render after apiBase switch MUST drop stale server-a authFilesCount sr label'
      );

      // Flush effects: starts fresh loads for server-b synchronously (no setTimeout lag)
      h.flushEffects();
      assert(pluginQueue.calls() === 2, 'server-b plugin resources load started');
      assert(authQueue.calls() === 2, 'server-b auth files count load started');
      assert(
        getPluginNavLinks(h.lastResult).length === 0 &&
          getAuthFilesBadgeNumber(h.lastResult) === null,
        'stale server-a data remains hidden while server-b loads are pending'
      );

      // Rapid bounce B -> A -> B while requests are still in flight
      ctx.setAuth({ apiBase: 'https://server-a.local' });
      assert(
        getPluginNavLinks(h.renderOnly()).length === 0 &&
          getAuthFilesBadgeNumber(h.lastResult) === null,
        'bounce back to server-a starts clean on first render'
      );
      h.flushEffects();
      assert(pluginQueue.calls() === 3 && authQueue.calls() === 3, 'server-a #3 loads started');

      ctx.setAuth({ apiBase: 'https://server-b.local' });
      h.render();
      assert(pluginQueue.calls() === 4 && authQueue.calls() === 4, 'server-b #4 loads started');

      // Earlier server-b #2 resolves and server-a #3 rejects while active server-b #4 is pending
      pB1.resolve(
        makeSidebarPluginResponse([
          {
            id: 'p-stale-b1',
            menus: [{ menu: 'Stale B1', path: '/plugins/b1/index.html' }],
          },
        ])
      );
      aB1.resolve(makeAuthFilesResponse(99, 'stale-b1'));
      pA2.reject(new Error('stale server-a plugin error'));
      aA2.reject(new Error('stale server-a auth error'));
      await settleAndFlush(h);

      assert(
        getPluginNavLinks(h.lastResult).length === 0,
        'stale server-b #2 resolve must not write while #4 is active'
      );
      assert(
        getAuthFilesBadgeNumber(h.lastResult) === null,
        'stale server-b #2 auth count must not write while #4 is active'
      );

      // Active server-b #4 resolves (including a multi-menu drawer plugin)
      pB2.resolve(
        makeSidebarPluginResponse([
          {
            id: 'p-beta',
            logo: '/plugins/p-beta/icon.png',
            menus: [
              { menu: 'Beta Main', path: '/plugins/p-beta/main.html' },
              { menu: 'Beta Stats', path: '/plugins/p-beta/stats.html' },
            ],
          },
        ])
      );
      aB2.resolve(makeAuthFilesResponse(5, 'beta'));
      await settleAndFlush(h);

      assert(getPluginDrawerButtons(h.lastResult).length === 1, 'server-b multi-menu drawer rendered');
      assert(
        getPluginSidebarIcons(h.lastResult)[0]?.props.src ===
          'https://server-b.local/plugins/p-beta/icon.png',
        'server-b plugin icon resolved against server-b'
      );
      assert(getAuthFilesBadgeNumber(h.lastResult) === 5, 'server-b authFilesCount badge is 5');
      assert(runtimeEnv.activeTimeoutCount() === 0, 'zero active timeouts after server switch');
    } finally {
      h.unmount();
    }
  },

  // 2. managementKey switch on SAME apiBase: first render drops stale plugin menus & auth badge,
  //    reloads both resources, isolates late responses/rejections, and never leaks credentials.
  'sidebar-management-key-switch-and-no-credential-leak': async (ctx) => {
    setupConfigStub(ctx);
    runtimeEnv.setTranslator((key, opts) =>
      opts && 'count' in opts ? `${key}:${String(opts.count)}` : key
    );
    const secretKeyA = 'mgmt-secret-sidebar-alpha-4411';
    const secretKeyB = 'mgmt-secret-sidebar-beta-8822';
    ctx.setAuth({
      apiBase: 'https://shared-sidebar.local',
      managementKey: secretKeyA,
      supportsPlugin: true,
    });

    const pKeyA1 = deferred<PluginListResponse>();
    const pKeyB1 = deferred<PluginListResponse>();
    const pKeyAStale = deferred<PluginListResponse>();
    const pKeyBFinal = deferred<PluginListResponse>();
    const aKeyA1 = deferred<AuthFilesResponse>();
    const aKeyB1 = deferred<AuthFilesResponse>();
    const aKeyAStale = deferred<AuthFilesResponse>();
    const aKeyBFinal = deferred<AuthFilesResponse>();

    const pluginQueue = createStepQueue([
      () => pKeyA1.promise,
      () => pKeyB1.promise,
      () => pKeyAStale.promise,
      () => pKeyBFinal.promise,
    ]);
    const authQueue = createStepQueue([
      () => aKeyA1.promise,
      () => aKeyB1.promise,
      () => aKeyAStale.promise,
      () => aKeyBFinal.promise,
    ]);
    ctx.apis.pluginsApi.list = pluginQueue.fn;
    ctx.apis.authFilesApi.list = authQueue.fn;

    const assertNoSecrets = (tree: unknown, phase: string) => {
      const rendered = collectRenderedStrings(tree).join('\n');
      assert(!rendered.includes(secretKeyA), `secretKeyA leaked into sidebar during ${phase}`);
      assert(!rendered.includes(secretKeyB), `secretKeyB leaked into sidebar during ${phase}`);
    };

    const h = new ComponentHarness(() => MainLayout());
    try {
      h.render();
      await waitTick();
      pKeyA1.resolve(
        makeSidebarPluginResponse([
          {
            id: 'p-key-a',
            logo: '/plugins/p-key-a/logo.png',
            menus: [{ menu: 'Key A Menu', path: '/plugins/p-key-a/index.html' }],
          },
        ])
      );
      aKeyA1.resolve(makeAuthFilesResponse(4, 'key-a'));
      await settleAndFlush(h);

      assert(getPluginNavLinks(h.lastResult).length === 1, 'key-a plugin link rendered');
      assert(getAuthFilesBadgeNumber(h.lastResult) === 4, 'key-a auth badge is 4');
      assertNoSecrets(h.lastResult, 'key-a loaded');

      // Switch managementKey on SAME apiBase: FIRST SYNCHRONOUS RENDER must clear both!
      ctx.setAuth({ managementKey: secretKeyB });
      const firstRenderKeyB = h.renderOnly();
      assert(
        getPluginNavLinks(firstRenderKeyB).length === 0,
        'first render after managementKey switch MUST clear key-a plugin links'
      );
      assert(
        getAuthFilesBadgeNumber(firstRenderKeyB) === null &&
          getAuthFilesBadgeSrText(firstRenderKeyB) === null,
        'first render after managementKey switch MUST clear key-a auth badge and sr label'
      );
      assertNoSecrets(firstRenderKeyB, 'key-b first render');

      h.flushEffects();
      assert(pluginQueue.calls() === 2, 'managementKey switch must reload plugin resources');
      assert(authQueue.calls() === 2, 'managementKey switch must reload authFilesCount');

      // Key B returns empty plugins and 0 auth files (0 hides numeric badge, keeps sr label)
      pKeyB1.resolve(makePluginList([]));
      aKeyB1.resolve(makeAuthFilesResponse(0, 'key-b'));
      await settleAndFlush(h);

      assert(getPluginNavLinks(h.lastResult).length === 0, 'key-b has no plugin links');
      assert(getAuthFilesBadgeNumber(h.lastResult) === null, 'count=0 hides visual numeric badge');
      assert(
        getAuthFilesBadgeSrText(h.lastResult) === 'sidebar.auth_files_count:0',
        'count=0 preserves accessible badge label'
      );
      assertNoSecrets(h.lastResult, 'key-b empty');

      // Switch to Key A (starts in-flight #3) -> immediately switch to Key B (#4) before #3 settles:
      // Key B MUST NOT reuse Key A's in-flight request, and late Key A resolve/reject is ignored.
      ctx.setAuth({ managementKey: secretKeyA });
      h.render();
      assert(pluginQueue.calls() === 3 && authQueue.calls() === 3, 'key-a #3 requests started');

      ctx.setAuth({ managementKey: secretKeyB });
      assert(
        getPluginNavLinks(h.renderOnly()).length === 0 &&
          getAuthFilesBadgeSrText(h.lastResult) === null,
        'first render back to key-b starts clean'
      );
      h.flushEffects();
      assert(
        pluginQueue.calls() === 4 && authQueue.calls() === 4,
        'key-b MUST NOT reuse in-flight key-a requests'
      );

      pKeyBFinal.resolve(
        makeSidebarPluginResponse([
          {
            id: 'p-key-b',
            menus: [{ menu: 'Key B Menu', path: '/plugins/p-key-b/index.html' }],
          },
        ])
      );
      aKeyBFinal.resolve(makeAuthFilesResponse(2, 'key-b-final'));
      await settleAndFlush(h);

      // Late Key A plugin resolve & auth rejection MUST NOT taint Key B
      pKeyAStale.resolve(
        makeSidebarPluginResponse([
          {
            id: 'p-key-a-stale',
            menus: [{ menu: 'Key A Stale', path: '/plugins/p-key-a/stale.html' }],
          },
        ])
      );
      aKeyAStale.reject(new Error('late key-a 401'));
      await settleAndFlush(h);

      const finalLinks = getPluginNavLinks(h.lastResult);
      assert(
        finalLinks.length === 1 && finalLinks[0].props.to === '/plugin-pages/p-key-b/0',
        'key-b plugin link preserved after late key-a resolve'
      );
      assert(
        getAuthFilesBadgeNumber(h.lastResult) === 2,
        'key-b auth count preserved after late key-a rejection'
      );
      assertNoSecrets(h.lastResult, 'key-b final');
    } finally {
      h.unmount();
    }
  },

  // 3. Disconnect / error / supportsPlugin toggle / recovery:
  //    first render clears stale state, zero calls while disconnected, stale pre-disconnect
  //    in-flight requests never taint recovered state, and supportsPlugin toggle isolates plugins only.
  'sidebar-disconnect-recovery-and-plugin-support-toggle': async (ctx) => {
    setupConfigStub(ctx);
    const p1 = deferred<PluginListResponse>();
    const pPreDrop = deferred<PluginListResponse>();
    const pRecovered = deferred<PluginListResponse>();
    const pReEnabled = deferred<PluginListResponse>();
    const a1 = deferred<AuthFilesResponse>();
    const aPreDrop = deferred<AuthFilesResponse>();
    const aRecovered = deferred<AuthFilesResponse>();

    const pluginQueue = createStepQueue([
      () => p1.promise,
      () => pPreDrop.promise,
      () => pRecovered.promise,
      () => pReEnabled.promise,
    ]);
    const authQueue = createStepQueue([
      () => a1.promise,
      () => aPreDrop.promise,
      () => aRecovered.promise,
    ]);
    ctx.apis.pluginsApi.list = pluginQueue.fn;
    ctx.apis.authFilesApi.list = authQueue.fn;

    const basePluginEventListeners = runtimeEnv.windowListenerCount(PLUGIN_RESOURCES_REFRESH_EVENT);
    const baseAuthEventListeners = runtimeEnv.windowListenerCount(AUTH_FILES_CHANGED_EVENT);

    const h = new ComponentHarness(() => MainLayout());
    try {
      h.render();
      await waitTick();
      p1.resolve(
        makeSidebarPluginResponse([
          {
            id: 'p-live',
            menus: [{ menu: 'Live Plugin', path: '/plugins/p-live/index.html' }],
          },
        ])
      );
      a1.resolve(makeAuthFilesResponse(6, 'live'));
      await settleAndFlush(h);

      assert(getPluginNavLinks(h.lastResult).length === 1, 'initial live plugin rendered');
      assert(getAuthFilesBadgeNumber(h.lastResult) === 6, 'initial auth count 6 rendered');

      // Start refresh requests right before disconnect
      ctx.notifyPluginResourcesChanged();
      ctx.notifyAuthFilesChanged();
      assert(pluginQueue.calls() === 2 && authQueue.calls() === 2, 'pre-disconnect refreshes started');

      // Disconnect: FIRST RENDER must immediately drop plugin menus and auth badge
      ctx.setAuth({ connectionStatus: 'disconnected' });
      const firstDisconnected = h.renderOnly();
      assert(
        getPluginNavLinks(firstDisconnected).length === 0,
        'first render on disconnect must immediately drop plugin nav links'
      );
      assert(
        getAuthFilesBadgeNumber(firstDisconnected) === null &&
          getAuthFilesBadgeSrText(firstDisconnected) === null,
        'first render on disconnect must immediately drop auth badge'
      );
      h.flushEffects();

      // Event listeners detached while disconnected; firing events or flapping offline makes 0 calls
      assert(
        runtimeEnv.windowListenerCount(PLUGIN_RESOURCES_REFRESH_EVENT) === basePluginEventListeners,
        'plugin refresh listener detached while disconnected'
      );
      assert(
        runtimeEnv.windowListenerCount(AUTH_FILES_CHANGED_EVENT) === baseAuthEventListeners,
        'auth files listener detached while disconnected'
      );
      ctx.setAuth({ connectionStatus: 'connecting' });
      h.render();
      ctx.setAuth({ connectionStatus: 'error' });
      h.render();
      ctx.notifyPluginResourcesChanged();
      ctx.notifyAuthFilesChanged();
      assert(
        pluginQueue.calls() === 2 && authQueue.calls() === 2,
        'zero network calls while disconnected/connecting/error'
      );

      // Reconnect (recovery) while pre-disconnect requests are STILL pending:
      // first render must stay empty, flushEffects starts fresh post-recovery #3 requests!
      ctx.setAuth({ connectionStatus: 'connected' });
      const firstReconnect = h.renderOnly();
      assert(
        getPluginNavLinks(firstReconnect).length === 0 &&
          getAuthFilesBadgeNumber(firstReconnect) === null,
        'first render on recovery must not flash pre-disconnect data'
      );
      h.flushEffects();
      assert(
        pluginQueue.calls() === 3 && authQueue.calls() === 3,
        'recovery starts fresh requests instead of reusing dead pre-disconnect requests'
      );

      pRecovered.resolve(
        makeSidebarPluginResponse([
          {
            id: 'p-recovered',
            menus: [{ menu: 'Recovered Plugin', path: '/plugins/p-recovered/index.html' }],
          },
        ])
      );
      aRecovered.resolve(makeAuthFilesResponse(8, 'recovered'));
      await settleAndFlush(h);

      // Pre-disconnect requests settle late (one resolves stale data, one rejects) -> MUST be ignored!
      pPreDrop.resolve(
        makeSidebarPluginResponse([
          {
            id: 'p-pre-drop',
            menus: [{ menu: 'Pre Drop Stale', path: '/plugins/p-pre-drop/index.html' }],
          },
        ])
      );
      aPreDrop.reject(new Error('pre-disconnect socket closed'));
      await settleAndFlush(h);

      assert(
        getPluginNavLinks(h.lastResult)[0]?.props.to === '/plugin-pages/p-recovered/0',
        'recovered plugin nav preserved after late pre-disconnect resolve'
      );
      assert(
        getAuthFilesBadgeNumber(h.lastResult) === 8,
        'recovered auth badge preserved after late pre-disconnect reject'
      );

      // Toggle supportsPlugin false -> true while connected:
      // MUST NOT disturb authFilesCount or trigger redundant authFilesApi.list()!
      ctx.setAuth({ supportsPlugin: false });
      assert(
        getPluginNavLinks(h.renderOnly()).length === 0,
        'supportsPlugin=false immediately drops plugin nav links on first render'
      );
      assert(
        getAuthFilesBadgeNumber(h.lastResult) === 8,
        'supportsPlugin=false keeps authFilesCount badge intact'
      );
      h.flushEffects();
      assert(authQueue.calls() === 3, 'supportsPlugin=false must NOT refetch authFilesCount');
      assert(
        runtimeEnv.windowListenerCount(PLUGIN_RESOURCES_REFRESH_EVENT) === basePluginEventListeners,
        'plugin refresh listener detached when supportsPlugin=false'
      );
      assert(
        runtimeEnv.windowListenerCount(AUTH_FILES_CHANGED_EVENT) === baseAuthEventListeners + 1,
        'auth files listener remains attached when supportsPlugin=false'
      );

      ctx.setAuth({ supportsPlugin: true });
      assert(
        getPluginNavLinks(h.renderOnly()).length === 0,
        'supportsPlugin=true first render does not flash stale plugins before fresh load'
      );
      h.flushEffects();
      assert(pluginQueue.calls() === 4, 'supportsPlugin=true triggers fresh plugin resources load');
      assert(authQueue.calls() === 3, 'supportsPlugin=true must NOT refetch authFilesCount');

      pReEnabled.resolve(
        makeSidebarPluginResponse([
          {
            id: 'p-re-enabled',
            menus: [{ menu: 'Re-enabled', path: '/plugins/p-re-enabled/index.html' }],
          },
        ])
      );
      await settleAndFlush(h);
      assert(
        getPluginNavLinks(h.lastResult)[0]?.props.to === '/plugin-pages/p-re-enabled/0',
        're-enabled plugin nav rendered cleanly'
      );
    } finally {
      h.unmount();
    }
  },

  // 4. Concurrent refreshes (events + header refresh all), out-of-order resolves/rejects,
  //    StrictMode in-flight reuse, zero polling, and non-network re-renders (route/i18n).
  'sidebar-concurrent-refresh-strictmode-and-no-polling': async (ctx) => {
    const configStub = setupConfigStub(ctx);
    const p1 = deferred<PluginListResponse>();
    const p2Slow = deferred<PluginListResponse>();
    const p3Fast = deferred<PluginListResponse>();
    const p4SlowReject = deferred<PluginListResponse>();
    const p5Fast = deferred<PluginListResponse>();
    const a1 = deferred<AuthFilesResponse>();
    const a2Slow = deferred<AuthFilesResponse>();
    const a3Fast = deferred<AuthFilesResponse>();
    const a4SlowReject = deferred<AuthFilesResponse>();
    const a5Fast = deferred<AuthFilesResponse>();

    const pluginQueue = createStepQueue([
      () => p1.promise,
      () => p2Slow.promise,
      () => p3Fast.promise,
      () => p4SlowReject.promise,
      () => p5Fast.promise,
      () => {
        throw new Error('sync plugin failure');
      },
    ]);
    const authQueue = createStepQueue([
      () => a1.promise,
      () => a2Slow.promise,
      () => a3Fast.promise,
      () => a4SlowReject.promise,
      () => a5Fast.promise,
      () => Promise.reject(new Error('latest auth failure')),
    ]);
    ctx.apis.pluginsApi.list = pluginQueue.fn;
    ctx.apis.authFilesApi.list = authQueue.fn;

    const h = new ComponentHarness(() => MainLayout());
    try {
      h.render();
      assert(pluginQueue.calls() === 1 && authQueue.calls() === 1, 'initial loads started synchronously');
      assert(runtimeEnv.activeIntervalCount() === 0, 'zero polling intervals registered');
      assert(runtimeEnv.activeTimeoutCount() === 0, 'zero setTimeout timers registered');

      // StrictMode double-effect reuses in-flight requests without duplicating loads
      h.simulateStrictModeRemount();
      assert(
        pluginQueue.calls() === 1 && authQueue.calls() === 1,
        'StrictMode remount reuses in-flight sidebar requests'
      );

      p1.resolve(
        makeSidebarPluginResponse([
          { id: 'p-v1', menus: [{ menu: 'V1', path: '/plugins/p-v1/index.html' }] },
        ])
      );
      a1.resolve(makeAuthFilesResponse(1, 'v1'));
      await settleAndFlush(h);
      assert(getPluginNavLinks(h.lastResult)[0]?.props.to === '/plugin-pages/p-v1/0', 'v1 plugin rendered');
      assert(getAuthFilesBadgeNumber(h.lastResult) === 1, 'v1 auth badge rendered');

      // Route change & language switch must NOT trigger redundant sidebar fetches
      runtimeEnv.setLocation('/auth-files');
      h.render();
      runtimeEnv.setTranslator((key) => `zh:${key}`);
      h.render();
      assert(
        pluginQueue.calls() === 1 && authQueue.calls() === 1,
        'route and translation changes must not refetch sidebar data'
      );
      runtimeEnv.setTranslator((key) => key);
      h.render();

      // Event fires slow #2, then header Refresh All fires fast #3
      ctx.notifyPluginResourcesChanged();
      ctx.notifyAuthFilesChanged();
      assert(pluginQueue.calls() === 2 && authQueue.calls() === 2, 'events started slow #2');

      const refreshBtn = getHeaderRefreshButton(h.lastResult);
      const refreshAllPromise = (refreshBtn.props.onClick as () => Promise<void>)();
      assert(pluginQueue.calls() === 3 && authQueue.calls() === 3, 'header Refresh All started fast #3');
      assert(ctx.getConfigCacheClears() === 1, 'header Refresh All still clears config cache');

      p3Fast.resolve(
        makeSidebarPluginResponse([
          { id: 'p-v3', menus: [{ menu: 'V3', path: '/plugins/p-v3/index.html' }] },
        ])
      );
      a3Fast.resolve(makeAuthFilesResponse(9, 'v3'));
      await settleAndFlush(h, refreshAllPromise);

      assert(configStub.calls() >= 2, 'header Refresh All still calls fetchConfig(true)');
      assert(
        ctx.getNotifications().some((n) => n.type === 'success' && n.message === 'notification.data_refreshed'),
        'header Refresh All still emits success notification'
      );
      assert(getPluginNavLinks(h.lastResult)[0]?.props.to === '/plugin-pages/p-v3/0', 'v3 plugin rendered');
      assert(getAuthFilesBadgeNumber(h.lastResult) === 9, 'v3 auth badge is 9');

      // Slow #2 resolves late -> MUST NOT overwrite fresh #3
      p2Slow.resolve(
        makeSidebarPluginResponse([
          { id: 'p-v2-stale', menus: [{ menu: 'V2 Stale', path: '/plugins/p-v2/index.html' }] },
        ])
      );
      a2Slow.resolve(makeAuthFilesResponse(2, 'v2-stale'));
      await settleAndFlush(h);

      assert(
        getPluginNavLinks(h.lastResult)[0]?.props.to === '/plugin-pages/p-v3/0',
        'late slow #2 plugin resolve must not overwrite fresh #3'
      );
      assert(
        getAuthFilesBadgeNumber(h.lastResult) === 9,
        'late slow #2 auth resolve must not overwrite fresh #3'
      );

      // Slow #4 rejects late after fast #5 resolves -> MUST NOT wipe #5 to empty/null
      ctx.notifyPluginResourcesChanged();
      ctx.notifyAuthFilesChanged();
      const refresh5 = (getHeaderRefreshButton(h.lastResult).props.onClick as () => Promise<void>)();
      assert(pluginQueue.calls() === 5 && authQueue.calls() === 5, '#4 and #5 started');

      p5Fast.resolve(
        makeSidebarPluginResponse([
          { id: 'p-v5', menus: [{ menu: 'V5', path: '/plugins/p-v5/index.html' }] },
        ])
      );
      a5Fast.resolve(makeAuthFilesResponse(11, 'v5'));
      await settleAndFlush(h, refresh5);

      p4SlowReject.reject(new Error('stale plugin 502'));
      a4SlowReject.reject(new Error('stale auth 502'));
      await settleAndFlush(h);

      assert(
        getPluginNavLinks(h.lastResult)[0]?.props.to === '/plugin-pages/p-v5/0',
        'late #4 plugin rejection must not wipe fresh #5'
      );
      assert(
        getAuthFilesBadgeNumber(h.lastResult) === 11,
        'late #4 auth rejection must not wipe fresh #5'
      );

      // Latest #6 fails (sync throw + async reject): clears cleanly without rejecting Refresh All
      const refresh6 = (getHeaderRefreshButton(h.lastResult).props.onClick as () => Promise<void>)();
      await settleAndFlush(h, refresh6);
      assert(
        getPluginNavLinks(h.lastResult).length === 0 &&
          getAuthFilesBadgeNumber(h.lastResult) === null,
        'latest failure clears stale sidebar items and auth count cleanly'
      );
      assert(
        runtimeEnv.activeIntervalCount() === 0 && runtimeEnv.activeTimeoutCount() === 0,
        'no polling or stray timers introduced'
      );
    } finally {
      h.unmount();
    }
  },

  // 5. Unmount cleanup: removes event listeners, clears timers, zero post-unmount state writes,
  //    and stale Refresh All closures after unmount perform zero sidebar API calls or writes.
  'sidebar-unmount-cleanup-and-zero-writes': async (ctx) => {
    setupConfigStub(ctx);
    const p1 = deferred<PluginListResponse>();
    const p2 = deferred<PluginListResponse>();
    const a1 = deferred<AuthFilesResponse>();
    const a2 = deferred<AuthFilesResponse>();

    const pluginQueue = createStepQueue([() => p1.promise, () => p2.promise]);
    const authQueue = createStepQueue([() => a1.promise, () => a2.promise]);
    ctx.apis.pluginsApi.list = pluginQueue.fn;
    ctx.apis.authFilesApi.list = authQueue.fn;

    const basePluginListeners = runtimeEnv.windowListenerCount(PLUGIN_RESOURCES_REFRESH_EVENT);
    const baseAuthListeners = runtimeEnv.windowListenerCount(AUTH_FILES_CHANGED_EVENT);
    const baseResizeListeners = runtimeEnv.windowListenerCount('resize');
    const baseKeydownListeners = runtimeEnv.windowListenerCount('keydown');

    const h = new ComponentHarness(() => MainLayout());
    try {
      h.render();
      await waitTick();
      assert(
        runtimeEnv.windowListenerCount(PLUGIN_RESOURCES_REFRESH_EVENT) === basePluginListeners + 1,
        'plugin refresh event listener attached while mounted'
      );
      assert(
        runtimeEnv.windowListenerCount(AUTH_FILES_CHANGED_EVENT) === baseAuthListeners + 1,
        'auth files event listener attached while mounted'
      );

      const staleRefreshOnClick = getHeaderRefreshButton(h.lastResult).props.onClick as () => Promise<void>;
      ctx.notifyPluginResourcesChanged();
      ctx.notifyAuthFilesChanged();
      assert(pluginQueue.calls() === 2 && authQueue.calls() === 2, 'req #2 started before unmount');

      h.unmount();

      assert(
        runtimeEnv.windowListenerCount(PLUGIN_RESOURCES_REFRESH_EVENT) === basePluginListeners,
        'plugin refresh listener removed on unmount'
      );
      assert(
        runtimeEnv.windowListenerCount(AUTH_FILES_CHANGED_EVENT) === baseAuthListeners,
        'auth files listener removed on unmount'
      );
      assert(
        runtimeEnv.windowListenerCount('resize') === baseResizeListeners,
        'resize listeners removed on unmount'
      );
      assert(
        runtimeEnv.windowListenerCount('keydown') === baseKeydownListeners,
        'keydown listener removed on unmount'
      );
      assert(runtimeEnv.activeTimeoutCount() === 0, 'zero active timeouts after unmount');
      assert(runtimeEnv.activeIntervalCount() === 0, 'zero active intervals after unmount');

      // Pending requests settle AFTER unmount
      p1.resolve(
        makeSidebarPluginResponse([
          { id: 'p-after-unmount', menus: [{ menu: 'Ghost', path: '/plugins/ghost/index.html' }] },
        ])
      );
      p2.reject(new Error('late plugin reject after unmount'));
      a1.resolve(makeAuthFilesResponse(7, 'after-unmount'));
      a2.reject(new Error('late auth reject after unmount'));
      await flushMicrotasks();
      assert(
        h.postUnmountStateWrites === 0,
        `expected 0 post-unmount state writes after pending requests settled, got ${h.postUnmountStateWrites}`
      );

      // Dispatching events and calling stale Refresh All after unmount must not touch sidebar APIs
      ctx.notifyPluginResourcesChanged();
      ctx.notifyAuthFilesChanged();
      await staleRefreshOnClick();
      await flushMicrotasks();

      assert(
        pluginQueue.calls() === 2 && authQueue.calls() === 2,
        'zero sidebar API calls after unmount even if events or stale refresh fire'
      );
      assert(
        h.postUnmountStateWrites === 0,
        `expected 0 post-unmount state writes on MainLayout, got ${h.postUnmountStateWrites}`
      );
    } finally {
      h.unmount();
    }
  },
};
