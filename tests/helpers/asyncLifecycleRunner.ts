// Isolated subprocess runner for behavioral async lifecycle regression tests.
// Delegates to shared real-dependency harness and focused scenario modules.

import {
  installLifecycleRuntime,
  runWithCleanEnv,
  runtimeEnv,
  type ScenarioContext,
} from './lifecycleHarness';

installLifecycleRuntime();

type ScenarioMap = Record<string, (ctx: ScenarioContext) => Promise<void>>;

const scenarioLoaders: Array<{ prefix: string; load: () => Promise<ScenarioMap> }> = [
  {
    prefix: 'plugins-',
    load: async () => (await import('./scenarios/pluginsPageScenarios')).pluginsPageScenarios,
  },
  {
    prefix: 'store-',
    load: async () => (await import('./scenarios/pluginsPageScenarios')).pluginsPageScenarios,
  },
  {
    prefix: 'recent-',
    load: async () => (await import('./scenarios/recentRequestsScenarios')).recentRequestsScenarios,
  },
  {
    prefix: 'resource-',
    load: async () => (await import('./scenarios/pluginResourceScenarios')).pluginResourceScenarios,
  },
  {
    prefix: 'sidebar-',
    load: async () =>
      (await import('./scenarios/mainLayoutSidebarScenarios')).mainLayoutSidebarScenarios,
  },
];

const requested = process.argv[2] ?? '';
const matchedLoader = scenarioLoaders.find(({ prefix }) => requested.startsWith(prefix));
const scenarios: ScenarioMap = matchedLoader ? await matchedLoader.load() : {};

if (!requested || !Object.prototype.hasOwnProperty.call(scenarios, requested)) {
  const allLoaded = await Promise.all(
    Array.from(new Set(scenarioLoaders.map((entry) => entry.load))).map((load) => load())
  );
  const available = allLoaded.flatMap((group) => Object.keys(group));
  console.error(`Unknown scenario "${requested}". Available: ${available.join(', ')}`);
  process.exit(2);
}

try {
  await runWithCleanEnv(scenarios[requested]);
} finally {
  runtimeEnv.restoreProcessGlobals();
}
