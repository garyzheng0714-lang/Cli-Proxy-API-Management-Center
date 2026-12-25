export interface VisibilityPollingDocument {
  readonly hidden: boolean;
  addEventListener(type: 'visibilitychange', listener: () => void): void;
  removeEventListener(type: 'visibilitychange', listener: () => void): void;
}

export interface VisibilityPollingTimers {
  setInterval: (callback: () => void, ms: number) => unknown;
  clearInterval: (id: unknown) => void;
}

const defaultTimers: VisibilityPollingTimers = {
  setInterval: (callback, ms) => globalThis.setInterval(callback, ms),
  clearInterval: (id) => globalThis.clearInterval(id as ReturnType<typeof setInterval>),
};

export function startVisibilityAwareInterval(options: {
  delayMs: number;
  onTick: () => void;
  onResumeFromHidden?: () => void;
  pauseWhenHidden?: boolean;
  doc?: VisibilityPollingDocument | null;
  timers?: VisibilityPollingTimers;
}): () => void {
  const {
    delayMs,
    onTick,
    onResumeFromHidden,
    pauseWhenHidden = true,
    doc = typeof document !== 'undefined' ? document : null,
    timers = defaultTimers,
  } = options;

  if (!Number.isFinite(delayMs) || delayMs <= 0) {
    return () => {};
  }

  const visibilityDoc =
    doc &&
    typeof doc.addEventListener === 'function' &&
    typeof doc.removeEventListener === 'function'
      ? doc
      : null;

  let disposed = false;
  let timerId: unknown = null;
  let wasHidden = false;

  const stopTimer = () => {
    if (timerId !== null) {
      timers.clearInterval(timerId);
      timerId = null;
    }
  };

  const startTimer = () => {
    if (disposed || timerId !== null) return;
    timerId = timers.setInterval(() => {
      if (disposed) return;
      if (pauseWhenHidden && visibilityDoc?.hidden) {
        stopTimer();
        wasHidden = true;
        return;
      }
      onTick();
    }, delayMs);
  };

  if (!pauseWhenHidden || !visibilityDoc) {
    startTimer();
    return () => {
      if (disposed) return;
      disposed = true;
      stopTimer();
    };
  }

  const syncVisibility = () => {
    if (disposed) return;
    if (visibilityDoc.hidden) {
      wasHidden = true;
      stopTimer();
      return;
    }
    const resumedFromHidden = wasHidden;
    wasHidden = false;
    startTimer();
    if (resumedFromHidden) {
      onResumeFromHidden?.();
    }
  };

  if (visibilityDoc.hidden) {
    wasHidden = true;
  } else {
    startTimer();
  }
  visibilityDoc.addEventListener('visibilitychange', syncVisibility);

  return () => {
    if (disposed) return;
    disposed = true;
    visibilityDoc.removeEventListener('visibilitychange', syncVisibility);
    stopTimer();
  };
}
