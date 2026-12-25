import type {
  PluginDeleteResult,
  PluginListResponse,
  PluginStoreEntry,
  PluginStoreInstallResult,
  PluginStoreResponse,
} from '@/types';
import { PluginsPage } from '@/features/plugins/PluginsPage';
import { PluginStorePage } from '@/features/plugins/PluginStorePage';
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
};
