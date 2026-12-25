import type {
  PluginDeleteResult,
  PluginListResponse,
  PluginStoreEntry,
  PluginStoreInstallResult,
  PluginStoreResponse,
} from '@/types';
import { PluginsPage } from '@/features/plugins/PluginsPage';
import { PluginStorePage } from '@/features/plugins/PluginStorePage';
import { PluginInstallGateModal } from '@/features/plugins/components/PluginInstallGateModal';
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
  makeStoreEntry,
  makeStoreList,
  runtimeEnv,
  settleAndFlush,
  type ScenarioContext,
} from '../lifecycleHarness';

const makeDeleteResult = (id: string): PluginDeleteResult => ({
  status: 'ok',
  id,
  path: `/plugins/${id}`,
  fileDeleted: true,
  configuredRemoved: true,
  restartRequired: false,
});

const makeInstallResult = (id: string, sourceId = 'official'): PluginStoreInstallResult => ({
  status: 'ok',
  sourceId,
  sourceName: sourceId === 'official' ? 'official' : 'community',
  sourceUrl: '',
  id,
  version: '1.0.0',
  installType: 'binary',
  path: `/plugins/${id}`,
  pluginsEnabled: true,
  restartRequired: false,
});

const getToggles = (result: unknown) =>
  findElements(result, (el) => getTypeName(el) === 'ToggleSwitch');

const getCardSmallButtons = (result: unknown) =>
  findElements(result, (el) => getTypeName(el) === 'Button' && el.props.size === 'sm');

export const pluginsPageScenarios: Record<string, (ctx: ScenarioContext) => Promise<void>> = {
  // 55-1A + late rejection + newer mutation not cleared by stale mutation
  'plugins-reconnect-toggle': async (ctx) => {
    const firstToggle = deferred<void>();
    const secondToggle = deferred<void>();
    let updateCalls = 0;
    let p2Enabled = false;

    ctx.apis.pluginsApi.list = async () =>
      makePluginList([makePlugin('p1', false), makePlugin('p2', p2Enabled)]);
    ctx.apis.pluginsApi.updateEnabled = (id, enabled) => {
      updateCalls += 1;
      if (updateCalls === 1) return firstToggle.promise;
      if (id === 'p2') p2Enabled = enabled;
      return secondToggle.promise;
    };

    const h = new ComponentHarness(() => PluginsPage());
    h.render();
    await settleAndFlush(h);

    const togglesBefore = getToggles(h.lastResult);
    assert(togglesBefore.length === 2, 'expected 2 plugin toggles');

    const toggle1Promise = (togglesBefore[0].props.onChange as (en: boolean) => Promise<void>)(true);
    h.flushIfDirty();

    await ctx.reconnectSameServer(h);

    const togglesRightAfterReconnect = getToggles(h.lastResult);
    assert(
      togglesRightAfterReconnect.every((t) => t.props.disabled === false),
      'toggles must unlock immediately after reconnect'
    );

    const toggle2Promise = (
      togglesRightAfterReconnect[1].props.onChange as (en: boolean) => Promise<void>
    )(true);
    h.flushIfDirty();
    assert(
      getToggles(h.lastResult).every((t) => t.props.disabled === true),
      'toggles disabled while new toggle #2 is active'
    );

    firstToggle.reject(new Error('stale toggle error'));
    await settleAndFlush(h, toggle1Promise);

    assert(ctx.getNotifications().length === 0, 'aborted toggle must not show notifications');
    assert(
      getToggles(h.lastResult).every((t) => t.props.disabled === true),
      'stale toggle settlement must not prematurely unlock active toggle #2'
    );

    secondToggle.resolve();
    await settleAndFlush(h, toggle2Promise);

    const togglesFinal = getToggles(h.lastResult);
    assert(
      togglesFinal.every((t) => t.props.disabled === false),
      'all toggles unlocked after toggle #2 finishes'
    );
    assert(togglesFinal[1].props.checked === true, 'p2 updated to enabled=true');
    const notifs = ctx.getNotifications();
    assert(notifs.length === 1 && notifs[0].type === 'success', 'toggle #2 succeeded');
    h.unmount();
  },

  // Config sheet: openConfigSheet + saveConfig across reconnect and server switch
  'plugins-reconnect-config-and-delete': async (ctx) => {
    const getConfigGate = deferred<Record<string, unknown>>();
    const patchGate = deferred<void>();
    let deleteCalls = 0;

    ctx.apis.pluginsApi.list = async () => makePluginList([makePlugin('p1', false)]);
    const configQueue = createStepQueue(
      [() => getConfigGate.promise],
      () => Promise.resolve({ priority: 1 })
    );
    ctx.apis.pluginsApi.getConfig = () => configQueue.fn();
    ctx.apis.pluginsApi.patchConfig = () => patchGate.promise;
    ctx.apis.pluginsApi.deletePlugin = async (id) => {
      deleteCalls += 1;
      return makeDeleteResult(id);
    };

    const h = new ComponentHarness(() => PluginsPage());
    h.render();
    await settleAndFlush(h);

    const findEditBtn = () =>
      findElements(
        h.lastResult,
        (el) =>
          getTypeName(el) === 'Button' &&
          collectRenderedStrings(el).includes('plugin_management.edit_config')
      )[0];

    // 1. Reconnect during openConfigSheet clears openingConfigID and ignores late response
    const open1 = (findEditBtn().props.onClick as () => Promise<void>)();
    h.flushIfDirty();

    await ctx.reconnectSameServer(h);
    getConfigGate.resolve({ stale: true });
    await settleAndFlush(h, open1);

    let sheet = findElements(h.lastResult, (el) => getTypeName(el) === 'Sheet')[0];
    assert(sheet.props.open === false, 'aborted getConfig must not open sheet');

    // 2. Open config sheet cleanly, touch priority via real pluginConfigDraft, start Save, reconnect
    await (findEditBtn().props.onClick as () => Promise<void>)();
    await settleAndFlush(h);

    sheet = findElements(h.lastResult, (el) => getTypeName(el) === 'Sheet')[0];
    assert(sheet.props.open === true, 'config sheet opened');

    const priorityInput = findElements(
      sheet.props.children,
      (el) => getTypeName(el) === 'Input' && el.props.label === 'plugin_management.priority'
    )[0];
    (priorityInput.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: '2' },
    });
    h.flushIfDirty();

    sheet = findElements(h.lastResult, (el) => getTypeName(el) === 'Sheet')[0];
    const saveBtn = findElements(sheet.props.footer, (el) => getTypeName(el) === 'Button')[1];
    const savePromise = (saveBtn.props.onClick as () => Promise<void>)();
    h.flushIfDirty();

    await ctx.reconnectSameServer(h);
    patchGate.resolve();
    await settleAndFlush(h, savePromise);

    sheet = findElements(h.lastResult, (el) => getTypeName(el) === 'Sheet')[0];
    assert(sheet.props.closeDisabled === false, 'save spinner unlocked after reconnect');
    (sheet.props.onClose as () => void)();
    h.flushIfDirty();
    sheet = findElements(h.lastResult, (el) => getTypeName(el) === 'Sheet')[0];
    assert(sheet.props.open === false, 'sheet closes cleanly after reconnect unlock');

    // 3. Open delete confirmation on server-a, switch to server-b before confirming -> must NOT delete
    const deleteBtn = findElements(
      h.lastResult,
      (el) => getTypeName(el) === 'Button' && el.props.variant === 'danger'
    )[0];
    (deleteBtn.props.onClick as () => void)();
    const confirmation = ctx.getConfirmation();
    assert(confirmation !== null, 'confirmation dialog opened');

    ctx.setAuth({ apiBase: 'https://server-b.local' });
    h.render();
    await settleAndFlush(h);

    await confirmation.onConfirm();
    await settleAndFlush(h);
    assert(deleteCalls === 0, 'stale delete confirmation must not execute after server switch');
    h.unmount();
  },

  // 55-1C: apiBase / managementKey switch while connected during loadPlugins
  'plugins-server-switch-loading': async (ctx) => {
    const serverAGate = deferred<PluginListResponse>();
    const serverBGate = deferred<PluginListResponse>();
    const serverCGate = deferred<PluginListResponse>();
    const listQueue = createStepQueue([
      () => serverAGate.promise,
      () => serverBGate.promise,
      () => serverCGate.promise,
    ]);
    ctx.apis.pluginsApi.list = listQueue.fn;

    const h = new ComponentHarness(() => PluginsPage());
    h.render();
    assert(listQueue.calls() === 1, 'initial load started for server-a');

    ctx.setAuth({ apiBase: 'https://server-b.local' });
    h.render();
    assert(listQueue.calls() === 2, 'apiBase switch while connected must start reload for server-b');

    serverAGate.resolve(makePluginList([makePlugin('p-old')]));
    await settleAndFlush(h);
    assert(
      findElements(h.lastResult, (el) => el.props.className === 'skeletonRow').length === 4,
      'skeleton stays visible while server-b is still loading'
    );

    serverBGate.resolve(makePluginList([makePlugin('p-new', true)]));
    await settleAndFlush(h);
    assert(
      findElements(h.lastResult, (el) => el.props.className === 'skeletonRow').length === 0,
      'loading cleared after server-b resolves'
    );
    const pluginIds = findElements(h.lastResult, (el) => el.props.className === 'pluginId');
    assert(pluginIds.length === 1 && pluginIds[0].props.children === 'p-new', 'renders server-b plugin');

    ctx.setAuth({ managementKey: 'key-b' });
    h.render();
    assert(listQueue.calls() === 3, 'managementKey switch while connected must start reload');
    serverCGate.resolve(makePluginList([makePlugin('p-key-b')]));
    await settleAndFlush(h);
    const idsAfterKeySwitch = findElements(h.lastResult, (el) => el.props.className === 'pluginId');
    assert(
      idsAfterKeySwitch.length === 1 && idsAfterKeySwitch[0].props.children === 'p-key-b',
      'renders new key plugins'
    );
    h.unmount();
  },

  // 55-2: Same-scope out-of-order list loads, late rejections, and slow load vs mutation poll
  'plugins-out-of-order-and-rejection': async (ctx) => {
    const slow1 = deferred<PluginListResponse>();
    const fast2 = deferred<PluginListResponse>();
    const slowReject3 = deferred<PluginListResponse>();
    const fast4 = deferred<PluginListResponse>();
    const slowHeader5 = deferred<PluginListResponse>();
    const listQueue = createStepQueue(
      [
        () => slow1.promise,
        () => fast2.promise,
        () => slowReject3.promise,
        () => fast4.promise,
        () => slowHeader5.promise,
      ],
      () => Promise.resolve(makePluginList([makePlugin('p1', true)]))
    );
    ctx.apis.pluginsApi.list = listQueue.fn;
    ctx.apis.pluginsApi.updateEnabled = async () => {};

    const h = new ComponentHarness(() => PluginsPage());
    h.render();
    assert(listQueue.calls() === 1, 'initial load started');

    // Out-of-order #2 beats #1
    const refresh2 = ctx.triggerHeaderRefresh();
    fast2.resolve(makePluginList([makePlugin('p1', true)]));
    await settleAndFlush(h, refresh2);

    slow1.resolve(makePluginList([makePlugin('p1', false)]));
    await settleAndFlush(h);
    assert(getToggles(h.lastResult)[0].props.checked === true, 'stale slow load #1 must not overwrite fresh load #2');

    // Late rejection from slow #3 must not overwrite #4's data or set error banner
    const refresh3 = ctx.triggerHeaderRefresh();
    const refresh4 = ctx.triggerHeaderRefresh();
    fast4.resolve(makePluginList([makePlugin('p1', false)]));
    await settleAndFlush(h, refresh4);

    slowReject3.reject(new Error('stale network failure'));
    await settleAndFlush(h, refresh3);

    assert(
      findElements(h.lastResult, (el) => el.props.className === 'errorBox').length === 0,
      'stale rejected list load must not show error banner'
    );
    const toggle = getToggles(h.lastResult)[0];
    assert(toggle.props.checked === false, 'fresh data from #4 preserved');

    // Concurrent slow header refresh #5 vs toggle poll: poll result wins
    const togglePromise = (toggle.props.onChange as (en: boolean) => Promise<void>)(true);
    const refresh5 = ctx.triggerHeaderRefresh();
    await settleAndFlush(h, togglePromise);

    slowHeader5.resolve(makePluginList([makePlugin('p1', false)]));
    await settleAndFlush(h, refresh5);

    assert(
      findElements(h.lastResult, (el) => el.props.className === 'skeletonRow').length === 0,
      'loading cleared after toggle poll superseded slow header load'
    );
    assert(
      getToggles(h.lastResult)[0].props.checked === true,
      'stale header load must not overwrite post-toggle state'
    );
    h.unmount();
  },

  // PluginsPage unmount cleanup: zero post-unmount state writes, notifications, or cache clears
  'plugins-unmount-cleanup': async (ctx) => {
    const listGate = deferred<PluginListResponse>();
    const updateGate = deferred<void>();
    const configGate = deferred<Record<string, unknown>>();
    const listQueue = createStepQueue([
      () => Promise.resolve(makePluginList([makePlugin('p1', false)])),
      () => listGate.promise,
    ]);
    ctx.apis.pluginsApi.list = listQueue.fn;
    ctx.apis.pluginsApi.updateEnabled = () => updateGate.promise;
    ctx.apis.pluginsApi.getConfig = () => configGate.promise;

    const h = new ComponentHarness(() => PluginsPage());
    h.render();
    await settleAndFlush(h);

    const toggle = getToggles(h.lastResult)[0];
    const togglePromise = (toggle.props.onChange as (en: boolean) => Promise<void>)(true);
    const refreshPromise = ctx.triggerHeaderRefresh();
    h.flushIfDirty();

    h.unmount();

    updateGate.resolve();
    listGate.reject(new Error('late reject after unmount'));
    configGate.resolve({});
    await Promise.all([togglePromise, refreshPromise]);
    await flushMicrotasks();

    assert(
      h.postUnmountStateWrites === 0,
      `expected 0 post-unmount state writes, got ${h.postUnmountStateWrites}`
    );
    assert(ctx.getNotifications().length === 0, 'zero notifications after unmount');
    assert(ctx.getConfigCacheClears() === 0, 'aborted mutation must not clear config cache after unmount');
    assert(ctx.getResourceRefreshEvents() === 0, 'zero resource notifications after unmount');
    assert(listQueue.calls() === 2, 'aborted toggle must not start polling after unmount');
  },

  // 55-1B: PluginStorePage reconnect during install (official modal + third-party gate modal + rejection)
  'store-reconnect-install': async (ctx) => {
    const installGate1 = deferred<PluginStoreInstallResult>();
    const installGate2 = deferred<PluginStoreInstallResult>();
    const installQueue = createStepQueue([() => installGate1.promise, () => installGate2.promise]);

    ctx.apis.pluginStoreApi.list = async () =>
      makeStoreList([
        makeStoreEntry('s1', { installed: false, sourceId: 'official' }),
        makeStoreEntry('s2', { installed: false, sourceId: 'official' }),
        makeStoreEntry('u1', { installed: false, sourceId: 'third-party' }),
      ]);
    ctx.apis.pluginStoreApi.install = () => installQueue.fn();

    const h = new ComponentHarness(() => PluginStorePage());
    h.render();
    await settleAndFlush(h);

    // 1. Official plugin install options modal -> reconnect during in-flight install
    (getCardSmallButtons(h.lastResult)[1].props.onClick as () => void)();
    h.flushIfDirty();

    let optionsModal = findElements(
      h.lastResult,
      (el) => getTypeName(el) === 'PluginInstallOptionsModal'
    )[0];
    assert((optionsModal.props.entry as PluginStoreEntry | null)?.id === 's1', 'options modal opened for s1');

    const confirm1 = (optionsModal.props.onConfirm as () => Promise<void>)();
    h.flushIfDirty();

    await ctx.reconnectSameServer(h);
    installGate1.resolve(makeInstallResult('s1', 'official'));
    await settleAndFlush(h, confirm1);

    const btnsAfter = getCardSmallButtons(h.lastResult);
    assert(btnsAfter[1].props.loading === false, 's1 button must stop spinning after reconnect');
    assert(btnsAfter[2].props.disabled === false, 's2 button must unlock after reconnect');
    optionsModal = findElements(
      h.lastResult,
      (el) => getTypeName(el) === 'PluginInstallOptionsModal'
    )[0];
    assert(
      (optionsModal.props.entry as PluginStoreEntry | null)?.id === 's1',
      'aborted install must not falsely close options modal using new scope.aborted'
    );
    assert(optionsModal.props.installing === false, 'options modal installing flag cleared');
    assert(ctx.getNotifications().length === 0, 'aborted install must not emit notifications');

    (optionsModal.props.onClose as () => void)();
    h.flushIfDirty();
    optionsModal = findElements(
      h.lastResult,
      (el) => getTypeName(el) === 'PluginInstallOptionsModal'
    )[0];
    assert(optionsModal.props.entry === null, 'options modal closes cleanly after reconnect');

    // 2. Third-party plugin gate modal -> reconnect + late rejection
    (getCardSmallButtons(h.lastResult)[3].props.onClick as () => void)();
    h.flushIfDirty();
    optionsModal = findElements(
      h.lastResult,
      (el) => getTypeName(el) === 'PluginInstallOptionsModal'
    )[0];
    await (optionsModal.props.onConfirm as () => Promise<void>)();
    h.flushIfDirty();

    let gateModal = findElements(
      h.lastResult,
      (el) => getTypeName(el) === 'PluginInstallGateModal'
    )[0];
    assert(gateModal.props.open === true, 'third-party gate modal opened');

    const gateConfirmPromise = (gateModal.props.onConfirm as () => Promise<void>)();
    h.flushIfDirty();

    await ctx.reconnectSameServer(h);
    installGate2.reject(new Error('stale third-party error'));
    await settleAndFlush(h, gateConfirmPromise);

    gateModal = findElements(h.lastResult, (el) => getTypeName(el) === 'PluginInstallGateModal')[0];
    assert(gateModal.props.open === true, 'aborted third-party install keeps gate modal open for retry');
    assert(gateModal.props.installing === false, 'gate modal installing flag cleared after reconnect');
    assert(ctx.getNotifications().length === 0, 'aborted third-party rejection emits zero notifications');
    h.unmount();
  },

  // PluginStorePage: server switch while connected + same-scope out-of-order + install poll vs slow load
  'store-server-switch-and-out-of-order': async (ctx) => {
    const serverAGate = deferred<PluginStoreResponse>();
    const serverBGate = deferred<PluginStoreResponse>();
    const slowRefresh = deferred<PluginStoreResponse>();
    const fastRefresh = deferred<PluginStoreResponse>();
    const listQueue = createStepQueue([
      () => serverAGate.promise,
      () => serverBGate.promise,
      () => slowRefresh.promise,
      () => fastRefresh.promise,
    ]);
    ctx.apis.pluginStoreApi.list = listQueue.fn;
    ctx.apis.pluginStoreApi.install = async () => makeInstallResult('s1', 'official');

    const h = new ComponentHarness(() => PluginStorePage());
    h.render();
    assert(listQueue.calls() === 1, 'initial store load for server-a');

    ctx.setAuth({ apiBase: 'https://server-b.local' });
    h.render();
    assert(listQueue.calls() === 2, 'apiBase switch triggers server-b store load');

    serverAGate.resolve(makeStoreList([makeStoreEntry('old-a')]));
    await settleAndFlush(h);
    assert(
      findElements(h.lastResult, (el) => el.props.className === 'skeletonCard').length === 6,
      'store skeletons remain while server-b is loading'
    );

    serverBGate.resolve(makeStoreList([makeStoreEntry('s1', { installed: false })]));
    await settleAndFlush(h);
    assert(
      findElements(h.lastResult, (el) => el.props.className === 'skeletonCard').length === 0,
      'store loading cleared after server-b resolves'
    );

    // Same-scope slow #3 vs fast #4
    const r3 = ctx.triggerHeaderRefresh();
    const r4 = ctx.triggerHeaderRefresh();
    fastRefresh.resolve(makeStoreList([makeStoreEntry('s1', { installed: true })]));
    await settleAndFlush(h, r4);

    slowRefresh.resolve(makeStoreList([makeStoreEntry('s1', { installed: false })]));
    await settleAndFlush(h, r3);
    assert(
      findElements(h.lastResult, (el) => el.props.className === 'badgeSuccess').length === 1,
      'stale slow store load must not overwrite newer installed badge'
    );

    // Reset uninstalled, then run concurrent header refresh vs install poll
    ctx.apis.pluginStoreApi.list = async () =>
      makeStoreList([makeStoreEntry('s1', { installed: false })]);
    await settleAndFlush(h, ctx.triggerHeaderRefresh());

    const slowDuringInstall = deferred<PluginStoreResponse>();
    const installPhaseQueue = createStepQueue(
      [() => slowDuringInstall.promise],
      () => Promise.resolve(makeStoreList([makeStoreEntry('s1', { installed: true })]))
    );
    ctx.apis.pluginStoreApi.list = installPhaseQueue.fn;

    (getCardSmallButtons(h.lastResult)[1].props.onClick as () => void)();
    h.flushIfDirty();
    const modal = findElements(
      h.lastResult,
      (el) => getTypeName(el) === 'PluginInstallOptionsModal'
    )[0];

    const concurrentHeader = ctx.triggerHeaderRefresh();
    const installConfirm = (modal.props.onConfirm as () => Promise<void>)();
    await settleAndFlush(h, installConfirm);

    slowDuringInstall.resolve(makeStoreList([makeStoreEntry('s1', { installed: false })]));
    await settleAndFlush(h, concurrentHeader);

    assert(
      findElements(h.lastResult, (el) => el.props.className === 'badgeSuccess').length === 1,
      'slow store load must not overwrite post-install state'
    );
    assert(
      findElements(h.lastResult, (el) => el.props.className === 'skeletonCard').length === 0,
      'store loading cleared when install supersedes slow refresh'
    );
    h.unmount();
  },

  // PluginStorePage unmount cleanup including resize RAF cancellation
  'store-unmount-cleanup': async (ctx) => {
    const installGate = deferred<PluginStoreInstallResult>();
    ctx.apis.pluginStoreApi.list = async () =>
      makeStoreList([makeStoreEntry('s1', { installed: false })]);
    ctx.apis.pluginStoreApi.install = () => installGate.promise;

    const h = new ComponentHarness(() => PluginStorePage());
    h.render();
    await settleAndFlush(h);

    runtimeEnv.dispatchWindowResize();
    assert(runtimeEnv.activeRafCount() > 0, 'resize scheduled an animation frame');

    (getCardSmallButtons(h.lastResult)[1].props.onClick as () => void)();
    h.flushIfDirty();
    const modal = findElements(
      h.lastResult,
      (el) => getTypeName(el) === 'PluginInstallOptionsModal'
    )[0];
    const confirmPromise = (modal.props.onConfirm as () => Promise<void>)();
    h.flushIfDirty();

    h.unmount();
    assert(runtimeEnv.activeRafCount() === 0, 'unmount must cancel pending resize animation frames');
    assert(runtimeEnv.windowListenerCount('resize') === 0, 'unmount must remove resize listener');

    installGate.resolve(makeInstallResult('s1', 'official'));
    await confirmPromise;
    await flushMicrotasks();

    assert(h.postUnmountStateWrites === 0, 'zero post-unmount state writes on PluginStorePage');
    assert(ctx.getNotifications().length === 0, 'zero notifications after unmount');
    assert(ctx.getConfigCacheClears() === 0, 'aborted install must not clear config cache after unmount');
  },

  // First-paint isolation on PluginsPage: switching apiBase or managementKey must clear stale list,
  // logos, status bar, errors, and config sheet on the very first synchronous render (before effects),
  // while same-server disconnect/reconnect preserves the open config draft and recovery behavior.
  'plugins-first-paint-server-and-key-switch': async (ctx) => {
    const secretKeyA = 'mgmt-secret-alpha-9911';
    const secretKeyB = 'mgmt-secret-beta-7733';
    ctx.setAuth({
      connectionStatus: 'connected',
      apiBase: 'https://server-a.local',
      managementKey: secretKeyA,
    });

    const alphaPlugin = {
      ...makePlugin('p-alpha', true),
      logo: '/plugins/p-alpha/logo.png',
      path: '/srv/a/plugins/p-alpha',
      configFields: [
        {
          name: 'api_token',
          type: 'string',
          description: 'Alpha secret token',
          defaultValue: '',
          enumValues: [],
        },
      ],
      metadata: {
        name: 'Alpha Sync',
        author: 'team-a',
        version: '1.2.3',
        description: 'Server A plugin',
        githubRepository: 'https://github.com/router-for-me/p-alpha',
        logo: '/plugins/p-alpha/meta-logo.png',
      },
    };
    const betaPlugin = {
      ...makePlugin('p-beta', false),
      logo: '/plugins/p-beta/logo.png',
      path: '/srv/b/plugins/p-beta',
      configFields: [
        {
          name: 'endpoint',
          type: 'string',
          description: 'Beta endpoint',
          defaultValue: '',
          enumValues: [],
        },
      ],
      metadata: {
        name: 'Beta Sync',
        author: 'team-b',
        version: '2.0.0',
        description: 'Server B plugin',
        githubRepository: 'https://github.com/router-for-me/p-beta',
        logo: '',
      },
    };
    const betaEnabledPlugin = {
      ...betaPlugin,
      enabled: true,
      effectiveEnabled: true,
      registered: true,
    };
    const keyBPlugin = {
      ...makePlugin('p-key-b', true),
      logo: '/plugins/p-key-b/logo.png',
      path: '/srv/key-b/plugins/p-key-b',
    };

    const serverAList: PluginListResponse = {
      pluginsEnabled: false,
      pluginsDir: '/srv/a/plugins',
      plugins: [alphaPlugin],
    };
    const serverBList: PluginListResponse = {
      pluginsEnabled: true,
      pluginsDir: '/srv/b/plugins',
      plugins: [betaPlugin],
    };
    const serverBEnabledList: PluginListResponse = {
      pluginsEnabled: true,
      pluginsDir: '/srv/b/plugins',
      plugins: [betaEnabledPlugin],
    };
    const keyBList: PluginListResponse = {
      pluginsEnabled: true,
      pluginsDir: '/srv/key-b/plugins',
      plugins: [keyBPlugin],
    };

    const serverBGate = deferred<PluginListResponse>();
    const serverBErrorGate = deferred<PluginListResponse>();
    const keyBGate = deferred<PluginListResponse>();
    const bounceAGate = deferred<PluginListResponse>();
    const listQueue = createStepQueue([
      () => Promise.resolve(serverAList), // initial mount on server-a
      () => Promise.resolve(serverAList), // same-server reconnect reload
      () => serverBGate.promise, // apiBase -> server-b
      () => serverBErrorGate.promise, // header refresh error on server-b
      () => keyBGate.promise, // managementKey -> key-b
      () => bounceAGate.promise, // bounce back to server-a
      () => Promise.resolve(serverBEnabledList), // post-switch toggle poll on server-b
    ]);
    ctx.apis.pluginsApi.list = listQueue.fn;

    const configQueue = createStepQueue([
      () => Promise.resolve({ enabled: true, priority: 7, api_token: 'alpha-token-val' }),
      () => Promise.resolve({ enabled: false, priority: 3, endpoint: 'beta-endpoint' }),
    ]);
    ctx.apis.pluginsApi.getConfig = () => configQueue.fn();
    ctx.apis.pluginsApi.updateEnabled = async () => {};
    const patchGate = deferred<void>();
    ctx.apis.pluginsApi.patchConfig = () => patchGate.promise;

    const assertNoSecrets = (tree: unknown, phase: string) => {
      const rendered = collectRenderedStrings(tree).join('\n');
      assert(!rendered.includes(secretKeyA), `secretKeyA leaked in ${phase}`);
      assert(!rendered.includes(secretKeyB), `secretKeyB leaked in ${phase}`);
    };

    const getLogos = (tree: unknown) =>
      findElements(tree, (el) => getTypeName(el) === 'PluginCardLogo');
    const getSheet = (tree: unknown) => findElements(tree, (el) => getTypeName(el) === 'Sheet')[0];
    const getRefreshBtn = (tree: unknown) =>
      findElements(
        tree,
        (el) =>
          getTypeName(el) === 'Button' &&
          collectRenderedStrings(el).includes('plugin_management.refresh')
      )[0];

    const h = new ComponentHarness(() => PluginsPage());
    h.render();
    await settleAndFlush(h);

    assert(
      getLogos(h.lastResult)[0]?.props.src === 'https://server-a.local/plugins/p-alpha/logo.png',
      'server-a logo resolved against server-a'
    );
    assert(
      collectRenderedStrings(h.lastResult).includes('/srv/a/plugins'),
      'server-a status bar rendered'
    );

    // Open config sheet on server-a and edit draft fields
    const editBtnA = findElements(
      h.lastResult,
      (el) =>
        getTypeName(el) === 'Button' &&
        collectRenderedStrings(el).includes('plugin_management.edit_config')
    )[0];
    await (editBtnA.props.onClick as () => Promise<void>)();
    await settleAndFlush(h);

    let sheet = getSheet(h.lastResult);
    assert(sheet.props.open === true, 'server-a config sheet opened');
    const tokenInputA = findElements(
      sheet.props.children,
      (el) => getTypeName(el) === 'Input' && el.props.label === 'api_token'
    )[0];
    (tokenInputA.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'edited-alpha-draft' },
    });
    h.flushIfDirty();
    assert(
      collectRenderedStrings(getSheet(h.lastResult)).includes('edited-alpha-draft'),
      'edited draft present in server-a config sheet'
    );

    // 1. Same-server disconnect/reconnect MUST preserve open config draft and same-server list
    ctx.setAuth({ connectionStatus: 'connecting' });
    const sameServerDisconnectFirst = h.renderOnly();
    assert(
      getSheet(sameServerDisconnectFirst).props.open === true,
      'same-server disconnect must keep open config sheet'
    );
    assert(
      collectRenderedStrings(getSheet(sameServerDisconnectFirst)).includes('edited-alpha-draft'),
      'same-server disconnect must keep edited config draft'
    );
    h.flushEffects();
    assert(
      findElements(h.lastResult, (el) => el.props.className === 'errorBox').length === 1,
      'same-server disconnect shows connection_required banner'
    );
    assert(
      collectRenderedStrings(getSheet(h.lastResult)).includes('edited-alpha-draft'),
      'same-server disconnect keeps draft after effects'
    );

    ctx.setAuth({ connectionStatus: 'connected' });
    h.render();
    await settleAndFlush(h);
    assert(
      getSheet(h.lastResult).props.open === true &&
        collectRenderedStrings(getSheet(h.lastResult)).includes('edited-alpha-draft'),
      'same-server reconnect preserves open config sheet and edited draft'
    );

    // 2. Switch apiBase to server-b while connected -> check FIRST RENDER before useEffect!
    ctx.setAuth({ apiBase: 'https://server-b.local' });
    const firstRenderOnB = h.renderOnly();
    const stringsOnB = collectRenderedStrings(firstRenderOnB);
    assert(
      findElements(firstRenderOnB, (el) => el.props.className === 'pluginRow').length === 0,
      'first render after apiBase switch MUST NOT show stale server-a plugin list'
    );
    assert(
      getLogos(firstRenderOnB).length === 0,
      'first render after apiBase switch MUST NOT render stale plugin logos against server-b'
    );
    assert(
      !stringsOnB.some((s) => s.includes('server-b.local/plugins/p-alpha') || s.includes('p-alpha')),
      'first render after apiBase switch MUST NOT combine server-a logo path with server-b or leak p-alpha'
    );
    assert(
      !stringsOnB.includes('/srv/a/plugins') &&
        findElements(firstRenderOnB, (el) => el.props.className === 'statusBar').length === 0 &&
        findElements(firstRenderOnB, (el) => el.props.className === 'warningBox').length === 0,
      'first render after apiBase switch MUST clear server-a status bar and global disabled warning'
    );
    assert(
      findElements(firstRenderOnB, (el) => el.props.className === 'skeletonRow').length === 4,
      'first render after apiBase switch while connected must show loading skeletons'
    );
    assert(
      getRefreshBtn(firstRenderOnB).props.loading === true &&
        getRefreshBtn(firstRenderOnB).props.disabled === true,
      'refresh button enters loading state on server-b first render'
    );
    sheet = getSheet(firstRenderOnB);
    assert(
      sheet.props.open === false &&
        sheet.props.description === undefined &&
        sheet.props.children === null,
      'first render after apiBase switch MUST close and clear stale server-a config sheet'
    );
    assert(
      !collectRenderedStrings(sheet).includes('edited-alpha-draft') &&
        !collectRenderedStrings(sheet).includes('Alpha Sync'),
      'first render after apiBase switch MUST NOT leak server-a draft or title in Sheet'
    );
    assertNoSecrets(firstRenderOnB, 'server-b first render');

    // Flush effects and resolve server-b
    h.flushEffects();
    assert(listQueue.calls() === 3, 'server-b list load started');
    serverBGate.resolve(serverBList);
    await settleAndFlush(h);

    assert(
      getLogos(h.lastResult)[0]?.props.src === 'https://server-b.local/plugins/p-beta/logo.png',
      'server-b plugin logo resolved against server-b'
    );

    // Open config sheet for p-beta, start saving (mutatingID active), and trigger an error banner
    const editBtnB = findElements(
      h.lastResult,
      (el) =>
        getTypeName(el) === 'Button' &&
        collectRenderedStrings(el).includes('plugin_management.edit_config')
    )[0];
    await (editBtnB.props.onClick as () => Promise<void>)();
    await settleAndFlush(h);
    sheet = getSheet(h.lastResult);
    const endpointInputB = findElements(
      sheet.props.children,
      (el) => getTypeName(el) === 'Input' && el.props.label === 'endpoint'
    )[0];
    (endpointInputB.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'beta-draft-secret' },
    });
    h.flushIfDirty();
    sheet = getSheet(h.lastResult);
    const saveBtnB = findElements(sheet.props.footer, (el) => getTypeName(el) === 'Button')[1];
    const savePromiseB = (saveBtnB.props.onClick as () => Promise<void>)();
    h.flushIfDirty();

    const errRefresh = ctx.triggerHeaderRefresh();
    serverBErrorGate.reject(new Error('server-b load boom'));
    await settleAndFlush(h, errRefresh);
    assert(
      collectRenderedStrings(h.lastResult).includes('server-b load boom'),
      'server-b error banner visible before managementKey switch'
    );

    // 3. Switch managementKey on SAME apiBase -> check FIRST RENDER before useEffect!
    ctx.setAuth({ managementKey: secretKeyB });
    const firstRenderKeyB = h.renderOnly();
    const stringsKeyB = collectRenderedStrings(firstRenderKeyB);
    assert(
      findElements(firstRenderKeyB, (el) => el.props.className === 'pluginRow').length === 0 &&
        getLogos(firstRenderKeyB).length === 0,
      'first render after managementKey switch MUST clear previous key plugin list and logos'
    );
    assert(
      findElements(firstRenderKeyB, (el) => el.props.className === 'errorBox').length === 0 &&
        !stringsKeyB.includes('server-b load boom'),
      'first render after managementKey switch MUST clear previous key error banner'
    );
    assert(
      findElements(firstRenderKeyB, (el) => el.props.className === 'skeletonRow').length === 4,
      'first render after managementKey switch shows loading skeletons'
    );
    sheet = getSheet(firstRenderKeyB);
    assert(
      sheet.props.open === false &&
        sheet.props.closeDisabled === false &&
        sheet.props.description === undefined &&
        sheet.props.children === null &&
        !collectRenderedStrings(sheet).includes('beta-draft-secret'),
      'first render after managementKey switch MUST close config sheet, unlock closeDisabled, and hide old draft'
    );
    assertNoSecrets(firstRenderKeyB, 'key-b first render');

    h.flushEffects();
    assert(listQueue.calls() === 5, 'key-b list load started');
    patchGate.resolve();
    await settleAndFlush(h, savePromiseB);
    assert(ctx.getNotifications().length === 0, 'aborted server-b save must not notify on key-b');

    // 4. Rapid bounce back to server-a while key-b is pending must stay clean (Symbol token uniqueness)
    ctx.setAuth({ apiBase: 'https://server-a.local', managementKey: secretKeyA });
    const bounceFirstA = h.renderOnly();
    assert(
      findElements(bounceFirstA, (el) => el.props.className === 'pluginRow').length === 0 &&
        findElements(bounceFirstA, (el) => el.props.className === 'skeletonRow').length === 4,
      'rapid bounce A->B->A starts clean on first render'
    );
    h.flushEffects();
    assert(listQueue.calls() === 6, 'bounce back to server-a starts request #6');
    keyBGate.resolve(keyBList);
    bounceAGate.resolve(serverBList);
    await settleAndFlush(h);

    // 5. Verify post-switch toggle mutation writes under the new server scope cleanly
    const toggleAfterSwitch = getToggles(h.lastResult)[0];
    const togglePromise = (toggleAfterSwitch.props.onChange as (en: boolean) => Promise<void>)(true);
    await settleAndFlush(h, togglePromise);
    assert(
      getToggles(h.lastResult)[0]?.props.checked === true,
      'post-switch toggle waitForPluginRuntimeState updates data under active server scope'
    );

    // 6. Disconnected server switch / logout clears data on first render with loading=false
    ctx.setAuth({ apiBase: '', managementKey: '', connectionStatus: 'disconnected' });
    const logoutFirst = h.renderOnly();
    assert(
      findElements(logoutFirst, (el) => el.props.className === 'pluginRow').length === 0 &&
        getLogos(logoutFirst).length === 0 &&
        findElements(logoutFirst, (el) => el.props.className === 'skeletonRow').length === 0 &&
        findElements(logoutFirst, (el) => el.props.className === 'errorBox').length === 1,
      'logout / disconnected server switch clears list & logos immediately with loading=false'
    );
    assertNoSecrets(logoutFirst, 'logout first render');
    h.unmount();
  },

  // First-paint isolation on PluginStorePage: switching apiBase or managementKey must clear stale
  // store cards, logos, status bar, sourceErrors, restart banners, errors, and both install modals
  // on the very first synchronous render (before effects), while preserving same-server reconnect.
  'store-first-paint-server-and-key-switch': async (ctx) => {
    const secretKeyA = 'store-secret-alpha-1122';
    const secretKeyB = 'store-secret-beta-3344';
    ctx.setAuth({
      connectionStatus: 'connected',
      apiBase: 'https://server-a.local',
      managementKey: secretKeyA,
    });

    const alphaOfficial = {
      ...makeStoreEntry('s-alpha', { installed: false, sourceId: 'official' }),
      name: 'Alpha Store Plugin',
      logo: '/plugins/s-alpha/logo.png',
      version: '2.0.0',
    };
    const alphaInstalled = {
      ...alphaOfficial,
      installed: true,
      configured: true,
      enabled: true,
      registered: true,
      effectiveEnabled: true,
      installedVersion: '2.0.0',
    };
    const alphaUntrusted = {
      ...makeStoreEntry('u-alpha', { installed: false, sourceId: 'third-party' }),
      name: 'Untrusted Alpha',
      logo: '/plugins/u-alpha/logo.png',
    };
    const betaUntrusted = {
      ...makeStoreEntry('u-beta', { installed: false, sourceId: 'third-party' }),
      name: 'Untrusted Beta',
      logo: '/plugins/u-beta/logo.png',
    };
    const keyBUntrusted = {
      ...makeStoreEntry('u-key-b', { installed: false, sourceId: 'third-party' }),
      name: 'Untrusted Key B',
      logo: '/plugins/u-key-b/logo.png',
    };
    const keyBInstalled = {
      ...keyBUntrusted,
      installed: true,
      configured: true,
      enabled: true,
      registered: true,
      effectiveEnabled: true,
      installedVersion: '1.0.0',
    };

    const serverAList: PluginStoreResponse = {
      pluginsEnabled: false,
      pluginsDir: '/srv/a/store',
      plugins: [alphaOfficial, alphaUntrusted],
      sourceErrors: [
        {
          sourceId: 'src-a',
          sourceName: 'Alpha Registry',
          sourceUrl: 'https://reg-a.local',
          message: 'alpha-registry-timeout',
        },
      ],
    };
    const serverAAfterInstall: PluginStoreResponse = {
      ...serverAList,
      plugins: [alphaInstalled, alphaUntrusted],
    };
    const serverBList: PluginStoreResponse = {
      pluginsEnabled: true,
      pluginsDir: '/srv/b/store',
      plugins: [betaUntrusted],
      sourceErrors: [],
    };
    const keyBList: PluginStoreResponse = {
      pluginsEnabled: true,
      pluginsDir: '/srv/key-b/store',
      plugins: [keyBUntrusted],
      sourceErrors: [],
    };
    const keyBAfterInstall: PluginStoreResponse = {
      ...keyBList,
      plugins: [keyBInstalled],
    };

    const serverBGate = deferred<PluginStoreResponse>();
    const serverBErrorGate = deferred<PluginStoreResponse>();
    const keyBGate = deferred<PluginStoreResponse>();
    const serverCGate = deferred<PluginStoreResponse>();
    const listQueue = createStepQueue([
      () => Promise.resolve(serverAList), // initial mount server-a
      () => Promise.resolve(serverAAfterInstall), // poll after restartRequired install on server-a
      () => Promise.resolve(serverAAfterInstall), // same-server reconnect reload
      () => serverBGate.promise, // switch apiBase -> server-b
      () => serverBErrorGate.promise, // 502 error on server-b
      () => keyBGate.promise, // switch managementKey -> key-b
      () => Promise.resolve(keyBAfterInstall), // post-switch install poll #1 on key-b
      () => Promise.resolve(keyBAfterInstall), // post-switch install poll #2 (registered) on key-b
      () => serverCGate.promise, // switch apiBase -> server-c after closing gate modal
    ]);
    ctx.apis.pluginStoreApi.list = listQueue.fn;

    let installCount = 0;
    ctx.apis.pluginStoreApi.install = async (id) => {
      installCount += 1;
      return {
        ...makeInstallResult(id, installCount === 1 ? 'official' : 'third-party'),
        restartRequired: installCount === 1,
      };
    };

    const assertNoSecrets = (tree: unknown, phase: string) => {
      const rendered = collectRenderedStrings(tree).join('\n');
      assert(!rendered.includes(secretKeyA), `secretKeyA leaked in ${phase}`);
      assert(!rendered.includes(secretKeyB), `secretKeyB leaked in ${phase}`);
    };

    const getLogos = (tree: unknown) =>
      findElements(tree, (el) => getTypeName(el) === 'StoreCardLogo');
    const getOptionsModal = (tree: unknown) =>
      findElements(tree, (el) => getTypeName(el) === 'PluginInstallOptionsModal')[0];
    const getGateModal = (tree: unknown) =>
      findElements(tree, (el) => getTypeName(el) === 'PluginInstallGateModal')[0];
    const getFilterChipCounts = (tree: unknown) =>
      findElements(tree, (el) => el.props.className === 'filterChipCount').map((el) =>
        Number(el.props.children)
      );

    const h = new ComponentHarness(() => PluginStorePage());
    h.render();
    await settleAndFlush(h);

    assert(
      getLogos(h.lastResult)[0]?.props.src === 'https://server-a.local/plugins/s-alpha/logo.png',
      'server-a store card logo resolved against server-a'
    );

    // Install s-alpha with restartRequired=true so restartRequiredKeys banner is active
    (getCardSmallButtons(h.lastResult)[1].props.onClick as () => void)();
    h.flushIfDirty();
    await (getOptionsModal(h.lastResult).props.onConfirm as () => Promise<void>)();
    await settleAndFlush(h);
    assert(
      findElements(h.lastResult, (el) => el.props.className === 'warningBox').length === 3,
      'server-a shows sourceErrors, global disabled, and restart required warning boxes'
    );

    // Open install options modal for u-alpha and enter a manual version draft
    const uAlphaInstallBtn = findElements(
      h.lastResult,
      (el) =>
        getTypeName(el) === 'Button' &&
        collectRenderedStrings(el).includes('plugin_store.install')
    )[0];
    (uAlphaInstallBtn.props.onClick as () => void)();
    h.flushIfDirty();
    (getOptionsModal(h.lastResult).props.onVersionChange as (v: string) => void)('v2.1.0');
    h.flushIfDirty();
    assert(
      (getOptionsModal(h.lastResult).props.entry as PluginStoreEntry | null)?.id === 'u-alpha' &&
        getOptionsModal(h.lastResult).props.version === 'v2.1.0',
      'server-a install options modal open with draft version'
    );

    // 1. Same-server disconnect/reconnect MUST preserve open modal, version draft, and restart banner
    ctx.setAuth({ connectionStatus: 'connecting' });
    const sameServerDisconnectFirst = h.renderOnly();
    assert(
      (getOptionsModal(sameServerDisconnectFirst).props.entry as PluginStoreEntry | null)?.id ===
        'u-alpha' &&
        getOptionsModal(sameServerDisconnectFirst).props.version === 'v2.1.0',
      'same-server disconnect preserves open install options modal and version draft'
    );
    assert(
      findElements(sameServerDisconnectFirst, (el) => el.props.className === 'warningBox').length ===
        3,
      'same-server disconnect preserves restart banner and server-a warnings'
    );
    h.flushEffects();

    ctx.setAuth({ connectionStatus: 'connected' });
    h.render();
    await settleAndFlush(h);
    assert(
      (getOptionsModal(h.lastResult).props.entry as PluginStoreEntry | null)?.id === 'u-alpha' &&
        getOptionsModal(h.lastResult).props.version === 'v2.1.0',
      'same-server reconnect preserves install options modal and version draft'
    );

    // 2. Switch apiBase to server-b while connected -> check FIRST RENDER before useEffect!
    ctx.setAuth({ apiBase: 'https://server-b.local' });
    const firstRenderOnB = h.renderOnly();
    const stringsOnB = collectRenderedStrings(firstRenderOnB);
    assert(
      findElements(firstRenderOnB, (el) => el.props.className === 'card').length === 0 &&
        getLogos(firstRenderOnB).length === 0,
      'first render after apiBase switch MUST clear server-a store cards and logos'
    );
    assert(
      !stringsOnB.some(
        (s) =>
          s.includes('server-b.local/plugins/s-alpha') ||
          s.includes('server-b.local/plugins/u-alpha') ||
          s.includes('Alpha Store Plugin') ||
          s.includes('Untrusted Alpha')
      ),
      'first render after apiBase switch MUST NOT combine server-a logos with server-b or leak server-a cards'
    );
    assert(
      findElements(firstRenderOnB, (el) => el.props.className === 'warningBox').length === 0 &&
        findElements(firstRenderOnB, (el) => el.props.className === 'statusBar').length === 0 &&
        !stringsOnB.includes('Alpha Registry') &&
        !stringsOnB.includes('/srv/a/store'),
      'first render after apiBase switch MUST clear status bar, sourceErrors, global disabled, and restart banner'
    );
    assert(
      getFilterChipCounts(firstRenderOnB).every((count) => count === 0),
      'first render after apiBase switch resets filter chip counts to 0'
    );
    assert(
      findElements(firstRenderOnB, (el) => el.props.className === 'skeletonCard').length === 6,
      'first render after apiBase switch while connected shows 6 skeleton cards'
    );
    const optionsOnB = getOptionsModal(firstRenderOnB);
    assert(
      optionsOnB.props.entry === null &&
        optionsOnB.props.isUpdate === false &&
        optionsOnB.props.version === '' &&
        optionsOnB.props.installing === false,
      'first render after apiBase switch MUST close and clear install options modal'
    );
    const gateOnB = getGateModal(firstRenderOnB);
    assert(
      gateOnB.props.open === false && gateOnB.props.entry === null,
      'first render after apiBase switch keeps gate modal closed with null entry'
    );
    assertNoSecrets(firstRenderOnB, 'store server-b first render');

    // Flush effects and resolve server-b
    h.flushEffects();
    assert(listQueue.calls() === 4, 'server-b store load started');
    serverBGate.resolve(serverBList);
    await settleAndFlush(h);

    assert(
      getLogos(h.lastResult)[0]?.props.src === 'https://server-b.local/plugins/u-beta/logo.png',
      'server-b third-party card logo resolved against server-b'
    );

    // Open third-party gate modal for u-beta and trigger a 502 error banner on server-b
    (getCardSmallButtons(h.lastResult)[1].props.onClick as () => void)();
    h.flushIfDirty();
    await (getOptionsModal(h.lastResult).props.onConfirm as () => Promise<void>)();
    h.flushIfDirty();
    assert(
      getGateModal(h.lastResult).props.open === true &&
        (getGateModal(h.lastResult).props.entry as PluginStoreEntry | null)?.id === 'u-beta',
      'third-party gate modal opened for server-b plugin'
    );

    const errRefresh = ctx.triggerHeaderRefresh();
    serverBErrorGate.reject({ status: 502, details: { message: 'beta-registry-down' } });
    await settleAndFlush(h, errRefresh);
    assert(
      findElements(h.lastResult, (el) => el.props.className === 'errorBox').length === 1 &&
        collectRenderedStrings(h.lastResult).some((s) => s.includes('beta-registry-down')),
      'server-b 502 error banner visible before managementKey switch'
    );

    // 3. Switch managementKey on SAME apiBase while gate modal is open and errorBox is shown
    ctx.setAuth({ managementKey: secretKeyB });
    const firstRenderKeyB = h.renderOnly();
    assert(
      findElements(firstRenderKeyB, (el) => el.props.className === 'card').length === 0 &&
        getLogos(firstRenderKeyB).length === 0,
      'first render after managementKey switch MUST clear server-b cards and logos'
    );
    assert(
      findElements(firstRenderKeyB, (el) => el.props.className === 'errorBox').length === 0,
      'first render after managementKey switch MUST clear server-b error banner'
    );
    assert(
      findElements(firstRenderKeyB, (el) => el.props.className === 'skeletonCard').length === 6,
      'first render after managementKey switch shows 6 skeleton cards'
    );
    const gateOnKeyB = getGateModal(firstRenderKeyB);
    assert(
      gateOnKeyB.props.open === false &&
        gateOnKeyB.props.entry === null &&
        gateOnKeyB.props.installing === false,
      'first render after managementKey switch MUST close gate modal and null out gateEntry'
    );
    const gateHarnessKeyB = new ComponentHarness(() =>
      PluginInstallGateModal(gateOnKeyB.props as Parameters<typeof PluginInstallGateModal>[0])
    );
    assert(
      gateHarnessKeyB.renderOnly() === null,
      'PluginInstallGateModal renders null with cleared key-b props'
    );
    gateHarnessKeyB.unmount();
    assertNoSecrets(firstRenderKeyB, 'store key-b first render');

    // Flush effects, resolve key-b, and verify post-switch third-party install works under new scope
    h.flushEffects();
    assert(listQueue.calls() === 6, 'key-b store load started');
    keyBGate.resolve(keyBList);
    await settleAndFlush(h);

    (getCardSmallButtons(h.lastResult)[1].props.onClick as () => void)();
    h.flushIfDirty();
    await (getOptionsModal(h.lastResult).props.onConfirm as () => Promise<void>)();
    h.flushIfDirty();
    await (getGateModal(h.lastResult).props.onConfirm as () => Promise<void>)();
    await settleAndFlush(h);
    assert(
      findElements(h.lastResult, (el) => el.props.className === 'badgeSuccess').length === 1,
      'post-switch install updates store data under active key-b scope'
    );
    // Note: gate modal closed after install, but previously kept stale gateEntry until effect!
    // Switching apiBase to server-c MUST immediately pass entry === null on first render!
    ctx.setAuth({ apiBase: 'https://server-c.local' });
    const firstRenderOnC = h.renderOnly();
    const gateOnC = getGateModal(firstRenderOnC);
    assert(
      gateOnC.props.open === false && gateOnC.props.entry === null,
      'even previously-closed gate modal MUST null out gateEntry on server-c first render'
    );
    const gateHarnessOnC = new ComponentHarness(() =>
      PluginInstallGateModal(gateOnC.props as Parameters<typeof PluginInstallGateModal>[0])
    );
    assert(
      gateHarnessOnC.renderOnly() === null,
      'PluginInstallGateModal renders null on server-c first render with zero mixed GateLogo URLs'
    );
    gateHarnessOnC.unmount();
    assert(
      !collectRenderedStrings(firstRenderOnC).some((s) =>
        s.includes('server-c.local/plugins/u-key-b')
      ),
      'closed gate modal or stale cards must not combine u-key-b logo with server-c'
    );
    h.flushEffects();
    assert(listQueue.calls() === 9, 'server-c store load started');
    serverCGate.resolve(keyBList);
    await settleAndFlush(h);

    // 4. Disconnected logout / server clear clears cards & modals on first render with loading=false
    ctx.setAuth({ apiBase: '', managementKey: '', connectionStatus: 'disconnected' });
    const logoutFirst = h.renderOnly();
    assert(
      findElements(logoutFirst, (el) => el.props.className === 'card').length === 0 &&
        getLogos(logoutFirst).length === 0 &&
        findElements(logoutFirst, (el) => el.props.className === 'skeletonCard').length === 0 &&
        findElements(logoutFirst, (el) => el.props.className === 'errorBox').length === 1 &&
        getOptionsModal(logoutFirst).props.entry === null &&
        getGateModal(logoutFirst).props.entry === null,
      'logout / disconnected server switch clears store immediately with loading=false'
    );
    assertNoSecrets(logoutFirst, 'store logout first render');
    h.unmount();
  },
};
