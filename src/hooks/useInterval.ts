/**
 * 定时器 Hook
 */

import { useEffect, useRef } from 'react';
import { startVisibilityAwareInterval } from './pollingVisibility';

export interface UseIntervalOptions {
  pauseWhenHidden?: boolean;
  onResumeFromHidden?: () => void;
}

export function useInterval(
  callback: () => void,
  delay: number | null,
  options: UseIntervalOptions = {}
) {
  const { pauseWhenHidden = false, onResumeFromHidden } = options;
  const savedCallback = useRef<(() => void) | null>(null);
  const savedOnResume = useRef<(() => void) | undefined>(undefined);

  useEffect(() => {
    savedCallback.current = callback;
  }, [callback]);

  useEffect(() => {
    savedOnResume.current = onResumeFromHidden;
  }, [onResumeFromHidden]);

  useEffect(() => {
    if (delay === null || !Number.isFinite(delay) || delay <= 0) return;

    return startVisibilityAwareInterval({
      delayMs: delay,
      onTick: () => {
        savedCallback.current?.();
      },
      onResumeFromHidden: () => {
        savedOnResume.current?.();
      },
      pauseWhenHidden,
    });
  }, [delay, pauseWhenHidden]);
}
