import { describe, test } from 'bun:test';
import { runLifecycleScenario } from './helpers/runLifecycleScenario';

describe('PluginResourcePage async lifecycle regression', () => {
  test('drops stale iframe on first render when apiBase switches and isolates late server responses', () => {
    runLifecycleScenario('resource-server-switch-first-render-and-isolation');
  });

  test('drops stale iframe on first render when managementKey switches without leaking credentials or widening permissions', () => {
    runLifecycleScenario('resource-management-key-switch-and-no-credential-leak');
  });

  test('ignores out-of-order resolves and late rejections across header and event refreshes', () => {
    runLifecycleScenario('resource-out-of-order-resolve-and-reject');
  });

  test('handles disconnect/reconnect cleanly and reuses in-flight requests without redundant loads', () => {
    runLifecycleScenario('resource-disconnect-reconnect-and-request-reuse');
  });

  test('cleans up listeners on unmount with zero post-unmount writes and handles resource boundaries', () => {
    runLifecycleScenario('resource-unmount-cleanup-and-boundaries');
  });
});
