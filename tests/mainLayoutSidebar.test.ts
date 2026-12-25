import { describe, test } from 'bun:test';
import { runLifecycleScenario } from './helpers/runLifecycleScenario';

describe('MainLayout sidebar async lifecycle regression', () => {
  test('drops stale plugin menus and auth count on first render when apiBase switches and isolates late responses', () => {
    runLifecycleScenario('sidebar-server-switch-first-render-and-isolation');
  });

  test('drops stale sidebar data on first render when managementKey switches without leaking credentials', () => {
    runLifecycleScenario('sidebar-management-key-switch-and-no-credential-leak');
  });

  test('isolates disconnect, recovery, and supportsPlugin toggles cleanly', () => {
    runLifecycleScenario('sidebar-disconnect-recovery-and-plugin-support-toggle');
  });

  test('handles concurrent refreshes, StrictMode remounts, and keeps zero polling', () => {
    runLifecycleScenario('sidebar-concurrent-refresh-strictmode-and-no-polling');
  });

  test('cleans up listeners and timers on unmount with zero post-unmount writes', () => {
    runLifecycleScenario('sidebar-unmount-cleanup-and-zero-writes');
  });
});
