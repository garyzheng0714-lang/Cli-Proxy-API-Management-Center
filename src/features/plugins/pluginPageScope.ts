import { useCallback, useMemo, useState } from 'react';
import type { ConnectionStatus } from '@/types';

interface ScopedStateEntry<T> {
  scopeToken: symbol;
  value: T;
}

export interface PluginPageScopeTokens {
  serverScopeToken: symbol;
  sessionScopeToken: symbol;
}

const createPluginScopeToken = (..._deps: unknown[]) => Symbol('plugin-page-scope');

/**
 * Builds opaque Symbol scope tokens so credentials never enter strings, state,
 * refs, DOM attributes, or polling scope metadata.
 *
 * - `serverScopeToken` changes only when `apiBase` or `managementKey` changes.
 * - `sessionScopeToken` also changes when `connectionStatus` changes.
 */
export function usePluginPageScopeTokens(
  connectionStatus: ConnectionStatus,
  apiBase: string,
  managementKey: string
): PluginPageScopeTokens {
  const serverScopeToken = useMemo(
    () => createPluginScopeToken(apiBase, managementKey),
    [apiBase, managementKey]
  );
  const sessionScopeToken = useMemo(
    () => createPluginScopeToken(connectionStatus, serverScopeToken),
    [connectionStatus, serverScopeToken]
  );
  return { serverScopeToken, sessionScopeToken };
}

/**
 * State tagged with a scope token so switching scopes immediately exposes
 * `initialValue` on the very first synchronous render (before effects run).
 * Callers passing non-primitive values (such as empty arrays) should pass a
 * module-level constant to keep `initialValue` referentially stable.
 */
export function useScopedState<T>(
  scopeToken: symbol,
  initialValue: T
): [T, (next: T | ((prev: T) => T)) => void] {
  const [state, setState] = useState<ScopedStateEntry<T>>(() => ({
    scopeToken,
    value: initialValue,
  }));

  const value = state.scopeToken === scopeToken ? state.value : initialValue;

  const setScopedValue = useCallback(
    (next: T | ((prev: T) => T)) => {
      setState((prev) => {
        const base = prev.scopeToken === scopeToken ? prev.value : initialValue;
        const computed = typeof next === 'function' ? (next as (prevValue: T) => T)(base) : next;
        if (prev.scopeToken === scopeToken && Object.is(prev.value, computed)) {
          return prev;
        }
        return { scopeToken, value: computed };
      });
    },
    [initialValue, scopeToken]
  );

  return [value, setScopedValue];
}
