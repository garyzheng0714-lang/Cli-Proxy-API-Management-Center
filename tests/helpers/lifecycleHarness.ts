// Shared lightweight headless React hook runtime and real-dependency test env.
// Runs real Zustand stores, real pluginResources/pluginConfigDraft/useHeaderRefresh/
// pollingVisibility/API modules, and real react/jsx-runtime without adding DOM packages.

import { plugin } from 'bun';
import type {
  ConnectionStatus,
  PluginListEntry,
  PluginListResponse,
  PluginMenu,
  PluginStoreEntry,
  PluginStoreResponse,
} from '@/types';

type EffectRecord = {
  deps?: unknown[];
  create: () => void | (() => void);
  cleanup?: (() => void) | void;
};

interface HookSlot {
  value: unknown;
  deps?: unknown[];
  effect?: EffectRecord;
}

export interface VNode {
  type: unknown;
  props: Record<string, unknown>;
  key?: unknown;
}

export interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

interface FakeIntervalEntry {
  id: number;
  fn: () => void;
  ms: number;
  nextAt: number;
}

let activeHarness: ComponentHarness<unknown> | null = null;
const mountedHarnesses = new Set<ComponentHarness<unknown>>();

export class ComponentHarness<TResult = unknown> {
  private slots: HookSlot[] = [];
  private cursor = 0;
  private idCounter = 0;
  private pendingEffects: Array<{ record: EffectRecord }> = [];
  private rerenderRequested = false;
  private readonly renderFn: () => TResult;
  public lastResult: TResult | null = null;
  public renderCount = 0;
  public unmounted = false;
  public postUnmountStateWrites = 0;

  constructor(renderFn: () => TResult) {
    this.renderFn = renderFn;
    mountedHarnesses.add(this as ComponentHarness<unknown>);
  }

  private depsChanged(prev?: unknown[], next?: unknown[]): boolean {
    if (!prev || !next) return true;
    if (prev.length !== next.length) return true;
    for (let i = 0; i < prev.length; i += 1) {
      if (!Object.is(prev[i], next[i])) return true;
    }
    return false;
  }

  useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
    const idx = this.cursor++;
    if (idx >= this.slots.length) {
      const val = typeof initial === 'function' ? (initial as () => T)() : initial;
      this.slots.push({ value: val });
    }
    const setState = (next: T | ((prev: T) => T)) => {
      if (this.unmounted) {
        this.postUnmountStateWrites += 1;
        return;
      }
      const prev = this.slots[idx].value as T;
      const computed = typeof next === 'function' ? (next as (p: T) => T)(prev) : next;
      if (!Object.is(prev, computed)) {
        this.slots[idx].value = computed;
        this.rerenderRequested = true;
      }
    };
    return [this.slots[idx].value as T, setState];
  }

  useRef<T>(initial: T): { current: T } {
    const idx = this.cursor++;
    if (idx >= this.slots.length) {
      this.slots.push({ value: { current: initial } });
    }
    return this.slots[idx].value as { current: T };
  }

  useId(): string {
    const idx = this.cursor++;
    if (idx >= this.slots.length) {
      this.slots.push({ value: `:r${this.idCounter++}:` });
    }
    return this.slots[idx].value as string;
  }

  useMemo<T>(factory: () => T, deps?: unknown[]): T {
    const idx = this.cursor++;
    if (idx >= this.slots.length) {
      const value = factory();
      this.slots.push({ value, deps });
      return value;
    }
    const slot = this.slots[idx];
    if (this.depsChanged(slot.deps, deps)) {
      slot.value = factory();
      slot.deps = deps;
    }
    return slot.value as T;
  }

  useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]): T {
    return this.useMemo(() => fn, deps);
  }

  useEffect(create: () => void | (() => void), deps?: unknown[]): void {
    const idx = this.cursor++;
    if (idx >= this.slots.length) {
      const record: EffectRecord = { deps, create };
      this.slots.push({ value: null, effect: record });
      this.pendingEffects.push({ record });
      return;
    }
    const slot = this.slots[idx];
    const prev = slot.effect;
    if (!prev || this.depsChanged(prev.deps, deps)) {
      const record: EffectRecord = { deps, create, cleanup: prev?.cleanup };
      slot.effect = record;
      this.pendingEffects.push({ record });
    }
  }

  useSyncExternalStore<T>(
    subscribe: (onStoreChange: () => void) => () => void,
    getSnapshot: () => T
  ): T {
    const value = getSnapshot();
    const stateRef = this.useRef({ value, getSnapshot });
    stateRef.current.value = value;
    stateRef.current.getSnapshot = getSnapshot;
    this.useEffect(() => {
      return subscribe(() => {
        if (this.unmounted) return;
        const next = stateRef.current.getSnapshot();
        if (!Object.is(stateRef.current.value, next)) {
          stateRef.current.value = next;
          this.rerenderRequested = true;
        }
      });
    }, [subscribe]);
    return value;
  }

  /** Renders synchronously without running pending effects (for first-render assertions). */
  renderOnly(): TResult {
    activeHarness = this as ComponentHarness<unknown>;
    this.cursor = 0;
    this.pendingEffects = [];
    this.rerenderRequested = false;
    this.renderCount += 1;
    try {
      this.lastResult = this.renderFn();
    } finally {
      activeHarness = null;
    }
    return this.lastResult;
  }

  /** Runs pending effect cleanups/creators and re-renders if any state changed. */
  flushEffects(): TResult {
    const effects = this.pendingEffects;
    this.pendingEffects = [];
    for (const { record } of effects) {
      if (typeof record.cleanup === 'function') {
        record.cleanup();
      }
      record.cleanup = record.create();
    }
    if (this.rerenderRequested) {
      return this.render();
    }
    return this.lastResult as TResult;
  }

  render(): TResult {
    this.renderOnly();
    return this.flushEffects();
  }

  /** Simulates React StrictMode double-effect (cleanup all effects, then re-run preserving refs). */
  simulateStrictModeRemount(): TResult {
    for (const slot of this.slots) {
      if (typeof slot.effect?.cleanup === 'function') {
        slot.effect.cleanup();
        slot.effect.cleanup = undefined;
      }
    }
    for (const slot of this.slots) {
      if (slot.effect) {
        slot.effect.cleanup = slot.effect.create();
      }
    }
    if (this.rerenderRequested) {
      return this.render();
    }
    return this.lastResult as TResult;
  }

  flushIfDirty(): TResult {
    if (this.rerenderRequested) {
      return this.render();
    }
    return this.lastResult as TResult;
  }

  unmount(): void {
    if (this.unmounted) return;
    this.unmounted = true;
    mountedHarnesses.delete(this as ComponentHarness<unknown>);
    for (const slot of this.slots) {
      if (typeof slot.effect?.cleanup === 'function') {
        slot.effect.cleanup();
        slot.effect.cleanup = undefined;
      }
    }
  }
}

export function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`ASSERTION FAILED: ${message}`);
  }
}

export function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export async function flushMicrotasks(rounds = 14): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

export async function settleAndFlush<T>(
  harness: ComponentHarness<T>,
  pending?: Promise<unknown>
): Promise<T> {
  if (pending) {
    await pending;
  }
  await flushMicrotasks();
  return harness.flushIfDirty();
}

export function createStepQueue<TResult>(
  steps: Array<() => Promise<TResult>>,
  fallback?: () => Promise<TResult>
): { fn: () => Promise<TResult>; calls: () => number } {
  let count = 0;
  return {
    fn: () => {
      const idx = count;
      count += 1;
      const step = steps[idx] ?? fallback;
      if (!step) {
        throw new Error(`Unexpected call #${count} with no queued step`);
      }
      return step();
    },
    calls: () => count,
  };
}

// ---------- Tracked browser globals backed by native EventTarget ----------
class TrackedEventTarget extends EventTarget {
  private readonly counts = new Map<string, number>();

  override addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions
  ): void {
    if (listener) {
      this.counts.set(type, (this.counts.get(type) ?? 0) + 1);
    }
    super.addEventListener(type, listener, options);
  }

  override removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions
  ): void {
    if (listener) {
      const next = Math.max(0, (this.counts.get(type) ?? 0) - 1);
      if (next === 0) {
        this.counts.delete(type);
      } else {
        this.counts.set(type, next);
      }
    }
    super.removeEventListener(type, listener, options);
  }

  listenerCount(type: string): number {
    return this.counts.get(type) ?? 0;
  }
}

let fakeNow = 1_700_000_000_000;
const realDateNow = Date.now;
const realSetInterval = globalThis.setInterval;
const realClearInterval = globalThis.clearInterval;
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
let nextIntervalId = 1;
const activeIntervals = new Map<number, FakeIntervalEntry>();
const activeTimeouts = new Set<ReturnType<typeof setTimeout>>();
let nextRafId = 1;
const activeRafs = new Map<number, () => void>();
let docHidden = false;
let routeParams: Record<string, string | undefined> = {};
let currentLocation = { pathname: '/', search: '', hash: '', state: null, key: 'default' };
let translator: (key: string, opts?: Record<string, unknown>) => string = (key) => key;
const storageMap = new Map<string, string>();
let runtimeInstalled = false;

const windowTarget = new TrackedEventTarget();
const documentTarget = new TrackedEventTarget();

const unhandledRejections: unknown[] = [];
process.on('unhandledRejection', (reason) => {
  unhandledRejections.push(reason);
});

export const runtimeEnv = {
  setRouteParams(params: Record<string, string | undefined>): void {
    routeParams = { ...params };
  },
  setLocation(pathname: string): void {
    currentLocation = { pathname, search: '', hash: '', state: null, key: pathname };
  },
  setTranslator(fn: (key: string, opts?: Record<string, unknown>) => string): void {
    translator = fn;
  },
  dispatchVisibility(nextHidden: boolean): void {
    docHidden = nextHidden;
    documentTarget.dispatchEvent(new Event('visibilitychange'));
  },
  dispatchWindowResize(): void {
    windowTarget.dispatchEvent(new Event('resize'));
  },
  advanceIntervals(ms: number): void {
    const target = fakeNow + ms;
    for (;;) {
      let earliest: FakeIntervalEntry | null = null;
      for (const entry of activeIntervals.values()) {
        if (
          entry.nextAt <= target &&
          (!earliest ||
            entry.nextAt < earliest.nextAt ||
            (entry.nextAt === earliest.nextAt && entry.id < earliest.id))
        ) {
          earliest = entry;
        }
      }
      if (!earliest) break;
      fakeNow = earliest.nextAt;
      earliest.nextAt = fakeNow + earliest.ms;
      earliest.fn();
    }
    fakeNow = target;
  },
  activeIntervalCount: () => activeIntervals.size,
  activeTimeoutCount: () => activeTimeouts.size,
  activeRafCount: () => activeRafs.size,
  windowListenerCount: (type: string) => windowTarget.listenerCount(type),
  documentListenerCount: (type: string) => documentTarget.listenerCount(type),
  resetTimersAndGlobals(): void {
    fakeNow = 1_700_000_000_000;
    docHidden = false;
    activeIntervals.clear();
    for (const id of [...activeTimeouts]) {
      realClearTimeout(id);
    }
    activeTimeouts.clear();
    activeRafs.clear();
    storageMap.clear();
    routeParams = {};
    currentLocation = { pathname: '/', search: '', hash: '', state: null, key: 'default' };
    translator = (key) => key;
    unhandledRejections.length = 0;
  },
  assertZeroUnhandledRejections(): void {
    assert(
      unhandledRejections.length === 0,
      `unexpected unhandled rejections: ${String(unhandledRejections[0])}`
    );
  },
  restoreProcessGlobals(): void {
    for (const id of [...activeTimeouts]) {
      realClearTimeout(id);
    }
    activeTimeouts.clear();
    Date.now = realDateNow;
    (globalThis as unknown as Record<string, unknown>).setInterval = realSetInterval;
    (globalThis as unknown as Record<string, unknown>).clearInterval = realClearInterval;
    (globalThis as unknown as Record<string, unknown>).setTimeout = realSetTimeout;
    (globalThis as unknown as Record<string, unknown>).clearTimeout = realClearTimeout;
  },
};

export function installLifecycleRuntime(): void {
  if (runtimeInstalled) return;
  runtimeInstalled = true;

  Date.now = () => fakeNow;
  (globalThis as unknown as Record<string, unknown>).setInterval = (
    fn: () => void,
    ms = 0
  ): number => {
    const id = nextIntervalId++;
    const safeMs = Math.max(1, Number(ms) || 1);
    activeIntervals.set(id, { id, fn, ms: safeMs, nextAt: fakeNow + safeMs });
    return id;
  };
  (globalThis as unknown as Record<string, unknown>).clearInterval = (id?: number): void => {
    if (typeof id === 'number') {
      activeIntervals.delete(id);
    }
  };

  const trackedSetTimeout = (
    fn: (...args: unknown[]) => void,
    ms?: number,
    ...args: unknown[]
  ): ReturnType<typeof setTimeout> => {
    const id = realSetTimeout(
      (...cbArgs: unknown[]) => {
        activeTimeouts.delete(id);
        fn(...cbArgs);
      },
      ms,
      ...args
    );
    activeTimeouts.add(id);
    return id;
  };
  const trackedClearTimeout = (id?: ReturnType<typeof setTimeout>): void => {
    if (id !== undefined && id !== null) {
      activeTimeouts.delete(id);
      realClearTimeout(id);
    }
  };
  (globalThis as unknown as Record<string, unknown>).setTimeout = trackedSetTimeout;
  (globalThis as unknown as Record<string, unknown>).clearTimeout = trackedClearTimeout;

  Object.assign(windowTarget, {
    requestAnimationFrame: (cb: () => void): number => {
      const id = nextRafId++;
      activeRafs.set(id, cb);
      return id;
    },
    cancelAnimationFrame: (id: number): void => {
      activeRafs.delete(id);
    },
    getComputedStyle: () => ({ lineHeight: '20px' }),
    setTimeout: trackedSetTimeout,
    clearTimeout: trackedClearTimeout,
    innerHeight: 900,
    location: { origin: 'http://localhost', href: 'http://localhost/' },
  });

  Object.assign(documentTarget, {
    documentElement: {
      lang: 'en',
      style: {
        setProperty: () => {},
        removeProperty: () => {},
      },
      setAttribute: () => {},
      removeAttribute: () => {},
    },
  });

  Object.defineProperty(documentTarget, 'hidden', {
    configurable: true,
    get: () => docHidden,
  });

  const localStorageStub = {
    getItem: (key: string) => storageMap.get(key) ?? null,
    setItem: (key: string, value: string) => {
      storageMap.set(key, String(value));
    },
    removeItem: (key: string) => {
      storageMap.delete(key);
    },
    clear: () => {
      storageMap.clear();
    },
    key: (index: number) => Array.from(storageMap.keys())[index] ?? null,
    get length() {
      return storageMap.size;
    },
  };

  (globalThis as unknown as Record<string, unknown>).window = windowTarget;
  (globalThis as unknown as Record<string, unknown>).document = documentTarget;
  (globalThis as unknown as Record<string, unknown>).localStorage = localStorageStub;

  const jsx = (type: unknown, props: Record<string, unknown> | null, key?: unknown): VNode => ({
    type,
    props: props ?? {},
    key,
  });

  const createElement = (
    type: unknown,
    props: Record<string, unknown> | null,
    ...children: unknown[]
  ): VNode => {
    const nextProps: Record<string, unknown> = { ...(props ?? {}) };
    if (children.length === 1) {
      nextProps.children = children[0];
    } else if (children.length > 1) {
      nextProps.children = children;
    }
    return { type, props: nextProps, key: props?.key };
  };

  const reactHooks = {
    useState: (init: unknown) => activeHarness!.useState(init),
    useRef: (init: unknown) => activeHarness!.useRef(init),
    useId: () => activeHarness!.useId(),
    useMemo: (fn: () => unknown, deps?: unknown[]) => activeHarness!.useMemo(fn, deps),
    useCallback: (fn: (...args: never[]) => unknown, deps?: unknown[]) =>
      activeHarness!.useCallback(fn, deps),
    useEffect: (fn: () => void | (() => void), deps?: unknown[]) =>
      activeHarness!.useEffect(fn, deps),
    useLayoutEffect: (fn: () => void | (() => void), deps?: unknown[]) =>
      activeHarness!.useEffect(fn, deps),
    useSyncExternalStore: <T>(
      subscribe: (onStoreChange: () => void) => () => void,
      getSnapshot: () => T
    ) => activeHarness!.useSyncExternalStore(subscribe, getSnapshot),
    useDebugValue: () => {},
    useImperativeHandle: () => {},
    useDeferredValue: <T>(v: T) => v,
    useTransition: () => [false, (fn: () => void) => fn()],
    useReducer: (reducer: (s: unknown, a: unknown) => unknown, init: unknown) => {
      const [s, setS] = activeHarness!.useState(init);
      return [s, (action: unknown) => setS((prev: unknown) => reducer(prev, action))];
    },
    createElement,
    cloneElement: (el: VNode, props?: Record<string, unknown>) => ({
      ...el,
      props: { ...el.props, ...(props ?? {}) },
    }),
    Children: {
      toArray: (c: unknown) => (Array.isArray(c) ? c : c == null ? [] : [c]),
      map: (c: unknown, fn: (item: unknown, idx: number) => unknown) =>
        (Array.isArray(c) ? c : c == null ? [] : [c]).map(fn),
      forEach: (c: unknown, fn: (item: unknown, idx: number) => void) =>
        (Array.isArray(c) ? c : c == null ? [] : [c]).forEach(fn),
      count: (c: unknown) => (Array.isArray(c) ? c.length : c == null ? 0 : 1),
    },
    isValidElement: isVNode,
    memo: <T>(component: T) => component,
    forwardRef: <T>(render: T) => render,
    createContext: <T>(defaultValue: T) => ({
      _defaultValue: defaultValue,
      Provider: ({ children }: { children?: unknown }) => children,
    }),
    useContext: <T>(ctx: { _defaultValue: T }) => ctx._defaultValue,
    lazy: <T>(factory: () => Promise<{ default: T }>) => factory,
    Suspense: ({ children }: { children?: unknown }) => children,
    Fragment: Symbol.for('react.fragment'),
  };

  const stableI18n = { language: 'en' };
  const stableNavigate = () => {};
  const NavLink = (props: Record<string, unknown>) => props;
  const Link = (props: Record<string, unknown>) => props;
  const Navigate = (props: Record<string, unknown>) => props;

  const routerExports = {
    useNavigate: () => stableNavigate,
    useParams: () => routeParams,
    useLocation: () => currentLocation,
    useRoutes: () => null,
    useSearchParams: () => [new URLSearchParams(), () => {}],
    useBlocker: () => ({ state: 'unblocked', proceed: () => {}, reset: () => {} }),
    NavLink,
    Link,
    Navigate,
  };

  plugin({
    name: 'minimal-react-lifecycle-runtime',
    setup(build) {
      build.module('react', () => ({
        loader: 'object',
        exports: { ...reactHooks, default: reactHooks },
      }));
      for (const rt of ['react/jsx-runtime', 'react/jsx-dev-runtime']) {
        build.module(rt, () => ({
          loader: 'object',
          exports: { jsx, jsxs: jsx, jsxDEV: jsx, Fragment: reactHooks.Fragment },
        }));
      }
      build.module('react-i18next', () => ({
        loader: 'object',
        exports: {
          useTranslation: () => ({ t: translator, i18n: stableI18n }),
          initReactI18next: { type: '3rdParty', init: () => {} },
          Trans: ({ children }: { children?: unknown }) => children,
        },
      }));
      for (const routerMod of ['react-router-dom', 'react-router']) {
        build.module(routerMod, () => ({
          loader: 'object',
          exports: routerExports,
        }));
      }
      build.onLoad({ filter: /\.scss$/ }, () => ({
        loader: 'object',
        exports: { default: new Proxy({}, { get: (_, key) => String(key) }) },
      }));
    },
  });
}

// ---------- VNode query helpers ----------
export function isVNode(value: unknown): value is VNode {
  return typeof value === 'object' && value !== null && 'type' in value && 'props' in value;
}

export function getTypeName(node: VNode): string {
  if (typeof node.type === 'function') {
    return node.type.name;
  }
  return typeof node.type === 'string' ? node.type : '';
}

export function findElements(node: unknown, pred: (el: VNode) => boolean, out: VNode[] = []): VNode[] {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) findElements(item, pred, out);
    return out;
  }
  if (!isVNode(node)) return out;
  if (pred(node)) out.push(node);
  for (const field of ['children', 'footer', 'action'] as const) {
    if (node.props[field] !== undefined) {
      findElements(node.props[field], pred, out);
    }
  }
  return out;
}

export function collectRenderedStrings(node: unknown, out: string[] = []): string[] {
  if (typeof node === 'string') {
    out.push(node);
    return out;
  }
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) collectRenderedStrings(item, out);
    return out;
  }
  if (isVNode(node)) {
    if (typeof node.key === 'string') out.push(node.key);
    for (const val of Object.values(node.props)) {
      if (typeof val === 'function') continue;
      collectRenderedStrings(val, out);
    }
  }
  return out;
}

// ---------- Shared typed fixtures ----------
export function makePlugin(
  id: string,
  options: { enabled?: boolean; effectiveEnabled?: boolean; menus?: PluginMenu[] } | boolean = false
): PluginListEntry {
  const opts = typeof options === 'boolean' ? { enabled: options } : options;
  const enabled = opts.enabled ?? false;
  return {
    id,
    path: `/plugins/${id}`,
    enabled,
    effectiveEnabled: opts.effectiveEnabled ?? enabled,
    registered: enabled,
    configured: true,
    supportsOAuth: false,
    logo: '',
    menus: opts.menus ?? [],
    configFields: [],
    metadata: null,
  };
}

export function makePluginList(
  plugins: PluginListEntry[],
  pluginsEnabled = true
): PluginListResponse {
  return {
    pluginsEnabled,
    pluginsDir: 'plugins',
    plugins,
  };
}

export function makeStoreEntry(
  id: string,
  options: { installed?: boolean; sourceId?: string; repository?: string } = {}
): PluginStoreEntry {
  const installed = options.installed ?? false;
  const sourceId = options.sourceId ?? 'official';
  const official = sourceId === 'official';
  return {
    id,
    storeId: `${sourceId}:${id}`,
    sourceId,
    sourceName: official ? 'official' : 'community',
    sourceUrl: '',
    name: id,
    description: '',
    author: 'test',
    license: 'MIT',
    repository: options.repository ?? (official ? `router-for-me/${id}` : `community/${id}`),
    homepage: '',
    logo: '',
    version: '1.0.0',
    installedVersion: installed ? '1.0.0' : '',
    path: installed ? `/plugins/${id}` : '',
    installed,
    configured: installed,
    enabled: installed,
    registered: installed,
    effectiveEnabled: installed,
    updateAvailable: false,
    authRequired: false,
    authConfigured: true,
    installType: 'binary',
    platforms: [],
    tags: [],
  };
}

export function makeStoreList(plugins: PluginStoreEntry[]): PluginStoreResponse {
  return {
    pluginsEnabled: true,
    pluginsDir: 'plugins',
    plugins,
    sourceErrors: [],
  };
}

// ---------- Real store & API setup/teardown wrapper ----------
export interface ScenarioContext {
  setAuth: (patch: {
    connectionStatus?: ConnectionStatus;
    apiBase?: string;
    managementKey?: string;
    supportsPlugin?: boolean;
  }) => void;
  setFetchConfig: (fn: (force?: boolean) => Promise<unknown>) => void;
  reconnectSameServer: (harness: ComponentHarness<unknown>) => Promise<void>;
  getNotifications: () => Array<{ message: string; type: string }>;
  getConfirmation: () => { onConfirm: () => void | Promise<void> } | null;
  getConfigCacheClears: () => number;
  getResourceRefreshEvents: () => number;
  apis: {
    pluginsApi: typeof import('@/services/api').pluginsApi;
    pluginStoreApi: typeof import('@/services/api').pluginStoreApi;
    apiKeyUsageApi: typeof import('@/services/api').apiKeyUsageApi;
    authFilesApi: typeof import('@/services/api').authFilesApi;
  };
  triggerHeaderRefresh: () => Promise<void>;
  notifyPluginResourcesChanged: () => void;
  notifyAuthFilesChanged: () => void;
}

export async function runWithCleanEnv(
  run: (ctx: ScenarioContext) => Promise<void>
): Promise<void> {
  const { useAuthStore, useConfigStore, useNotificationStore } = await import('@/stores');
  const { pluginsApi, pluginStoreApi, apiKeyUsageApi, authFilesApi } = await import(
    '@/services/api'
  );
  const { triggerHeaderRefresh } = await import('@/hooks/useHeaderRefresh');
  const { notifyPluginResourcesChanged, PLUGIN_RESOURCES_REFRESH_EVENT } = await import(
    '@/features/plugins/pluginResources'
  );
  const { notifyAuthFilesChanged } = await import('@/features/authFiles/authFilesEvents');

  const origPlugins = { ...pluginsApi };
  const origStore = { ...pluginStoreApi };
  const origUsage = { ...apiKeyUsageApi };
  const origAuthFiles = { ...authFilesApi };
  const origClearCache = useConfigStore.getState().clearCache;
  const origFetchConfig = useConfigStore.getState().fetchConfig;

  runtimeEnv.resetTimersAndGlobals();

  let configCacheClears = 0;
  let resourceRefreshEvents = 0;
  const countResourceEvent = () => {
    resourceRefreshEvents += 1;
  };
  windowTarget.addEventListener(PLUGIN_RESOURCES_REFRESH_EVENT, countResourceEvent);

  useAuthStore.setState({
    isAuthenticated: true,
    connectionStatus: 'connected',
    apiBase: 'https://server-a.local',
    managementKey: 'key-a',
    supportsPlugin: true,
  });
  useNotificationStore.setState({
    notifications: [],
    confirmation: { isOpen: false, isLoading: false, options: null },
  });
  useConfigStore.setState({
    config: null,
    clearCache: (section) => {
      configCacheClears += 1;
      origClearCache(section);
    },
  });

  const ctx: ScenarioContext = {
    setAuth: (patch) => {
      useAuthStore.setState(patch);
    },
    setFetchConfig: (fn) => {
      useConfigStore.setState({
        fetchConfig: fn as typeof origFetchConfig,
      });
    },
    reconnectSameServer: async (harness) => {
      useAuthStore.setState({ connectionStatus: 'connecting' });
      harness.render();
      useAuthStore.setState({ connectionStatus: 'connected' });
      harness.render();
      await settleAndFlush(harness);
    },
    getNotifications: () =>
      useNotificationStore.getState().notifications.map((n) => ({
        message: n.message,
        type: n.type,
      })),
    getConfirmation: () => useNotificationStore.getState().confirmation.options,
    getConfigCacheClears: () => configCacheClears,
    getResourceRefreshEvents: () => resourceRefreshEvents,
    apis: { pluginsApi, pluginStoreApi, apiKeyUsageApi, authFilesApi },
    triggerHeaderRefresh,
    notifyPluginResourcesChanged,
    notifyAuthFilesChanged,
  };

  try {
    await run(ctx);
    await flushMicrotasks();
    runtimeEnv.assertZeroUnhandledRejections();
  } finally {
    for (const harness of [...mountedHarnesses]) {
      try {
        harness.unmount();
      } catch {
        // Ensure remaining harnesses, timers, and global overrides always clean up.
      }
    }
    mountedHarnesses.clear();
    runtimeEnv.resetTimersAndGlobals();
    windowTarget.removeEventListener(PLUGIN_RESOURCES_REFRESH_EVENT, countResourceEvent);
    Object.assign(pluginsApi, origPlugins);
    Object.assign(pluginStoreApi, origStore);
    Object.assign(apiKeyUsageApi, origUsage);
    Object.assign(authFilesApi, origAuthFiles);
    useConfigStore.setState({ clearCache: origClearCache, fetchConfig: origFetchConfig });
  }
}
