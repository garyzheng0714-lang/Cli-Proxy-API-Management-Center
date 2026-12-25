import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  startVisibilityAwareInterval,
  type VisibilityPollingDocument,
  type VisibilityPollingTimers,
} from '@/hooks/pollingVisibility';
import { createLogRequestQueue } from '@/pages/hooks/logRequests';
import { runLifecycleScenario } from './helpers/runLifecycleScenario';

interface IntervalEntry {
  id: number;
  fn: () => void;
  intervalMs: number;
  nextAt: number;
}

function createFakeIntervalClock(startAt = 0) {
  let now = startAt;
  let nextId = 0; // Start at 0 to verify falsy timer IDs are tracked and cleared.
  const intervals = new Map<number, IntervalEntry>();
  let createdCount = 0;
  let clearedCount = 0;

  const timers: VisibilityPollingTimers = {
    setInterval: (callback, ms) => {
      const id = nextId++;
      const intervalMs = Math.max(1, ms);
      createdCount += 1;
      intervals.set(id, { id, fn: callback, intervalMs, nextAt: now + intervalMs });
      return id;
    },
    clearInterval: (id) => {
      if (intervals.delete(id as number)) {
        clearedCount += 1;
      }
    },
  };

  function advance(ms: number) {
    const target = now + ms;
    for (;;) {
      let earliest: IntervalEntry | null = null;
      for (const entry of intervals.values()) {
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
      now = earliest.nextAt;
      earliest.nextAt = now + earliest.intervalMs;
      earliest.fn();
    }
    now = target;
  }

  function fireAllRaw() {
    for (const entry of [...intervals.values()]) {
      entry.fn();
    }
  }

  return {
    timers,
    activeCount: () => intervals.size,
    createdCount: () => createdCount,
    clearedCount: () => clearedCount,
    advance,
    fireAllRaw,
  };
}

function createFakeDocument(initialHidden = false) {
  let hidden = initialHidden;
  const listeners = new Set<() => void>();

  const doc: VisibilityPollingDocument = {
    get hidden() {
      return hidden;
    },
    addEventListener(type, listener) {
      if (type === 'visibilitychange') {
        listeners.add(listener);
      }
    },
    removeEventListener(type, listener) {
      if (type === 'visibilitychange') {
        listeners.delete(listener);
      }
    },
  };

  return {
    doc,
    listenerCount: () => listeners.size,
    setHiddenRaw(next: boolean) {
      hidden = next;
    },
    dispatchVisibility(next: boolean) {
      hidden = next;
      for (const listener of [...listeners]) {
        listener();
      }
    },
  };
}

describe('startVisibilityAwareInterval', () => {
  test('pauses 8s polling while hidden for 10 min and resumes with one catch-up tick', () => {
    const clock = createFakeIntervalClock();
    const fakeDoc = createFakeDocument(false);
    let ticks = 0;
    let resumes = 0;

    const dispose = startVisibilityAwareInterval({
      delayMs: 8000,
      onTick: () => {
        ticks += 1;
      },
      onResumeFromHidden: () => {
        resumes += 1;
      },
      pauseWhenHidden: true,
      doc: fakeDoc.doc,
      timers: clock.timers,
    });

    clock.advance(16_000);
    expect(ticks).toBe(2);

    fakeDoc.dispatchVisibility(true);
    expect(clock.activeCount()).toBe(0);
    clock.advance(600_000);
    expect(ticks).toBe(2);
    expect(resumes).toBe(0);

    fakeDoc.dispatchVisibility(false);
    expect(resumes).toBe(1);
    expect(clock.activeCount()).toBe(1);
    clock.advance(8000);
    expect(ticks).toBe(3);

    dispose();
    dispose(); // idempotent cleanup
    expect(clock.activeCount()).toBe(0);
    expect(fakeDoc.listenerCount()).toBe(0);
    clock.advance(60_000);
    expect(ticks).toBe(3);
  });

  test('mounted in an already-hidden tab creates zero timers over 1 hour and catches up on show', () => {
    const clock = createFakeIntervalClock();
    const fakeDoc = createFakeDocument(true);
    let ticks = 0;
    let resumes = 0;

    const dispose = startVisibilityAwareInterval({
      delayMs: 240_000,
      onTick: () => {
        ticks += 1;
      },
      onResumeFromHidden: () => {
        resumes += 1;
      },
      pauseWhenHidden: true,
      doc: fakeDoc.doc,
      timers: clock.timers,
    });

    expect(clock.activeCount()).toBe(0);
    clock.advance(3_600_000);
    expect(ticks).toBe(0);
    expect(resumes).toBe(0);

    fakeDoc.dispatchVisibility(false);
    expect(resumes).toBe(1);
    expect(clock.activeCount()).toBe(1);
    clock.advance(240_000);
    expect(ticks).toBe(1);

    dispose();
    expect(clock.activeCount()).toBe(0);
    expect(fakeDoc.listenerCount()).toBe(0);
  });

  test('counterexample: pauseWhenHidden=false preserves legacy interval without visibility listeners', () => {
    const clock = createFakeIntervalClock();
    const fakeDoc = createFakeDocument(true);
    let ticks = 0;

    const dispose = startVisibilityAwareInterval({
      delayMs: 1000,
      onTick: () => {
        ticks += 1;
      },
      pauseWhenHidden: false,
      doc: fakeDoc.doc,
      timers: clock.timers,
    });

    expect(fakeDoc.listenerCount()).toBe(0);
    clock.advance(3000);
    expect(ticks).toBe(3);
    dispose();
    expect(clock.activeCount()).toBe(0);
  });

  test('ignores duplicate visibility events, stale hidden ticks, and rapid flapping without leaking timers', () => {
    const clock = createFakeIntervalClock();
    const fakeDoc = createFakeDocument(false);
    let ticks = 0;
    let resumes = 0;

    const dispose = startVisibilityAwareInterval({
      delayMs: 5000,
      onTick: () => {
        ticks += 1;
      },
      onResumeFromHidden: () => {
        resumes += 1;
      },
      pauseWhenHidden: true,
      doc: fakeDoc.doc,
      timers: clock.timers,
    });

    // Redundant visible event while already visible must not double-start or trigger resume.
    fakeDoc.dispatchVisibility(false);
    expect(clock.activeCount()).toBe(1);
    expect(resumes).toBe(0);

    // Stale queued tick arriving after document already flipped hidden must self-stop without ticking.
    fakeDoc.setHiddenRaw(true);
    clock.fireAllRaw();
    expect(ticks).toBe(0);
    expect(clock.activeCount()).toBe(0);

    // Returning to visible after that hidden tick catches up once and restarts cleanly.
    fakeDoc.dispatchVisibility(false);
    expect(resumes).toBe(1);
    expect(clock.activeCount()).toBe(1);

    // Rapid flapping leaves at most one active timer.
    for (let i = 0; i < 5; i += 1) {
      fakeDoc.dispatchVisibility(true);
      expect(clock.activeCount()).toBe(0);
      fakeDoc.dispatchVisibility(false);
      expect(clock.activeCount()).toBe(1);
    }
    expect(resumes).toBe(6);

    dispose();
    expect(clock.activeCount()).toBe(0);
    expect(fakeDoc.listenerCount()).toBe(0);
  });

  test('handles re-entrant dispose inside onTick and onResumeFromHidden cleanly', () => {
    const clock = createFakeIntervalClock();
    const fakeDoc = createFakeDocument(false);
    let ticks = 0;

    let disposeTick: () => void = () => {};
    disposeTick = startVisibilityAwareInterval({
      delayMs: 1000,
      onTick: () => {
        ticks += 1;
        disposeTick();
      },
      pauseWhenHidden: true,
      doc: fakeDoc.doc,
      timers: clock.timers,
    });

    clock.advance(5000);
    expect(ticks).toBe(1);
    expect(clock.activeCount()).toBe(0);
    expect(fakeDoc.listenerCount()).toBe(0);

    const hiddenDoc = createFakeDocument(true);
    let resumes = 0;
    let disposeResume: () => void = () => {};
    disposeResume = startVisibilityAwareInterval({
      delayMs: 1000,
      onTick: () => {
        ticks += 1;
      },
      onResumeFromHidden: () => {
        resumes += 1;
        disposeResume();
      },
      pauseWhenHidden: true,
      doc: hiddenDoc.doc,
      timers: clock.timers,
    });

    hiddenDoc.dispatchVisibility(false);
    expect(resumes).toBe(1);
    expect(clock.activeCount()).toBe(0);
    expect(hiddenDoc.listenerCount()).toBe(0);
  });

  test.each([0, -100, Number.NaN, Number.POSITIVE_INFINITY])(
    'ignores non-positive or non-finite delayMs (%s) with zero timers and listeners',
    (invalidDelay) => {
      const clock = createFakeIntervalClock();
      const fakeDoc = createFakeDocument(false);
      let ticks = 0;

      const dispose = startVisibilityAwareInterval({
        delayMs: invalidDelay,
        onTick: () => {
          ticks += 1;
        },
        pauseWhenHidden: true,
        doc: fakeDoc.doc,
        timers: clock.timers,
      });

      expect(clock.activeCount()).toBe(0);
      expect(clock.createdCount()).toBe(0);
      expect(fakeDoc.listenerCount()).toBe(0);
      clock.advance(10_000);
      expect(ticks).toBe(0);
      dispose();
    }
  );

  test('falls back safely when doc is null or lacks event listener methods', () => {
    const clock = createFakeIntervalClock();
    let ticks = 0;

    const disposeNullDoc = startVisibilityAwareInterval({
      delayMs: 1000,
      onTick: () => {
        ticks += 1;
      },
      pauseWhenHidden: true,
      doc: null,
      timers: clock.timers,
    });
    clock.advance(2000);
    expect(ticks).toBe(2);
    disposeNullDoc();
    expect(clock.activeCount()).toBe(0);

    const partialDoc = { hidden: false } as unknown as VisibilityPollingDocument;
    const disposePartialDoc = startVisibilityAwareInterval({
      delayMs: 1000,
      onTick: () => {
        ticks += 1;
      },
      pauseWhenHidden: true,
      doc: partialDoc,
      timers: clock.timers,
    });
    clock.advance(1000);
    expect(ticks).toBe(3);
    disposePartialDoc();
    expect(clock.activeCount()).toBe(0);
  });

  test('integrates with LogsPage request queue to drop overlapping ticks/resumes and invalidate on exit', () => {
    const clock = createFakeIntervalClock();
    const fakeDoc = createFakeDocument(false);
    const queue = createLogRequestQueue();
    let startedReads = 0;
    let activeRequest: number | null = null;

    const pollLogs = () => {
      const req = queue.startRead(true);
      if (req === null) return;
      startedReads += 1;
      activeRequest = req;
    };

    const dispose = startVisibilityAwareInterval({
      delayMs: 8000,
      onTick: pollLogs,
      onResumeFromHidden: pollLogs,
      pauseWhenHidden: true,
      doc: fakeDoc.doc,
      timers: clock.timers,
    });

    // First tick starts a slow in-flight request.
    clock.advance(8000);
    expect(startedReads).toBe(1);
    expect(activeRequest).not.toBeNull();

    // Overlapping tick and hidden->visible resume while slow request is still in flight are dropped.
    clock.advance(8000);
    fakeDoc.dispatchVisibility(true);
    fakeDoc.dispatchVisibility(false);
    expect(startedReads).toBe(1);

    // Once the in-flight request completes, the next visible tick proceeds normally.
    queue.finish(activeRequest!);
    activeRequest = null;
    clock.advance(8000);
    expect(startedReads).toBe(2);

    // Unmount disposes the interval and invalidates the in-flight request.
    dispose();
    queue.invalidate();
    expect(queue.isCurrent(activeRequest!)).toBe(false);
    expect(clock.activeCount()).toBe(0);
    expect(fakeDoc.listenerCount()).toBe(0);
  });
});

describe('visibility polling wiring and caller compatibility', () => {
  const useIntervalSource = readFileSync(
    new URL('../src/hooks/useInterval.ts', import.meta.url),
    'utf8'
  );
  const logsPageSource = readFileSync(
    new URL('../src/pages/LogsPage.tsx', import.meta.url),
    'utf8'
  );
  const recentRequestsSource = readFileSync(
    new URL('../src/components/providers/hooks/useProviderRecentRequests.ts', import.meta.url),
    'utf8'
  );
  const authFilesPageSource = readFileSync(
    new URL('../src/features/authFiles/AuthFilesPage.tsx', import.meta.url),
    'utf8'
  );
  const dashboardOverviewSource = readFileSync(
    new URL('../src/features/dashboard/hooks/useDashboardOverview.ts', import.meta.url),
    'utf8'
  );
  const providersWorkbenchSource = readFileSync(
    new URL('../src/features/providers/ProvidersWorkbenchPage.tsx', import.meta.url),
    'utf8'
  );

  test('useInterval defaults pauseWhenHidden to false and guards invalid delays', () => {
    expect(useIntervalSource).toContain('pauseWhenHidden = false');
    expect(useIntervalSource).toContain('!Number.isFinite(delay) || delay <= 0');
    expect(useIntervalSource).toContain('startVisibilityAwareInterval');
  });

  test('LogsPage pauses 8s polling when hidden and resets interval on connection switch', () => {
    expect(logsPageSource).toContain('startVisibilityAwareInterval');
    expect(logsPageSource).toContain('delayMs: 8000');
    expect(logsPageSource).toContain('pauseWhenHidden: true');
    expect(logsPageSource).toContain('onResumeFromHidden');
    expect(logsPageSource).toContain(
      '[autoRefresh, connectionStatus, showFileLoggingRequired, apiBase, managementKey]'
    );
  });

  test('useProviderRecentRequests pauses when hidden and guards post-unmount or stale-scope state writes', () => {
    expect(recentRequestsSource).toContain('pauseWhenHidden: true');
    expect(recentRequestsSource).toContain('onResumeFromHidden');
    expect(recentRequestsSource).toContain('export const createProviderRecentRequestsCacheController');
    expect(recentRequestsSource).toContain('isCurrentScope');
    expect(recentRequestsSource).toContain('activeRef.current = false');
  });

  test('existing callers remain compatible with useInterval and useProviderRecentRequests', () => {
    // AuthFilesPage keeps 2-arg useInterval compatibility (pauseWhenHidden defaults to false).
    expect(authFilesPageSource).toContain('useInterval(');
    expect(authFilesPageSource).toContain('isCurrentLayer ? 240_000 : null');
    // Dashboard and ProvidersWorkbench keep existing useProviderRecentRequests contract.
    expect(dashboardOverviewSource).toContain('useProviderRecentRequests({');
    expect(providersWorkbenchSource).toContain('useProviderRecentRequests({');
  });
});

describe('useProviderRecentRequests async lifecycle regression', () => {
  test('clears isLoading on reconnect when the in-flight request settled while disabled', () => {
    runLifecycleScenario('recent-reconnect-settled-while-disabled');
  });

  test('rejoins an in-flight request across disconnect and reconnect for both cold and warm caches', () => {
    runLifecycleScenario('recent-reconnect-still-inflight');
  });

  test('recovers cleanly from rejections while disabled or active and isolates out-of-order server switches', () => {
    runLifecycleScenario('recent-rejection-and-out-of-order-scopes');
  });

  test('pauses polling while hidden, catches up on stale resume, and cleans up on unmount', () => {
    runLifecycleScenario('recent-visibility-hidden-and-unmount');
  });
});
