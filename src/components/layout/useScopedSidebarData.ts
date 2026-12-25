import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPollingScope, type PollingScope } from '@/features/plugins/pluginPolling';

interface ScopedDataState<T> {
  scopeToken: symbol;
  value: T;
}

interface InFlightRequest<T> {
  scopeToken: symbol;
  promise: Promise<T>;
}

export interface UseScopedSidebarDataOptions<T> {
  enabled: boolean;
  serverScopeToken: symbol;
  emptyValue: T;
  refreshEventName?: string;
  fetcher: () => Promise<T>;
}

const createScopeToken = (..._deps: unknown[]) => Symbol('sidebar-data-scope');

export function useSidebarServerScopeToken(apiBase: string, managementKey: string): symbol {
  return useMemo(() => createScopeToken(apiBase, managementKey), [apiBase, managementKey]);
}

export function useScopedSidebarData<T>({
  enabled,
  serverScopeToken,
  emptyValue,
  refreshEventName,
  fetcher,
}: UseScopedSidebarDataOptions<T>): {
  data: T;
  refresh: () => Promise<void>;
} {
  const sessionScopeToken = useMemo(
    () => createScopeToken(enabled, serverScopeToken),
    [enabled, serverScopeToken]
  );

  const [state, setState] = useState<ScopedDataState<T>>(() => ({
    scopeToken: sessionScopeToken,
    value: emptyValue,
  }));

  const scopeRef = useRef<{ scope: PollingScope; sessionScopeToken: symbol } | null>(null);
  const requestSeqRef = useRef(0);
  const inFlightRef = useRef<InFlightRequest<T> | null>(null);

  useEffect(() => {
    const scope = createPollingScope();
    scopeRef.current = { scope, sessionScopeToken };
    if (inFlightRef.current && inFlightRef.current.scopeToken !== sessionScopeToken) {
      inFlightRef.current = null;
    }

    return () => {
      scope.abort();
      requestSeqRef.current += 1;
    };
  }, [sessionScopeToken]);

  const executeLoad = useCallback(
    async (options: { force?: boolean } = {}) => {
      const activeScope = scopeRef.current;
      if (
        !activeScope ||
        activeScope.scope.aborted ||
        activeScope.sessionScopeToken !== sessionScopeToken
      ) {
        return;
      }

      if (!enabled) {
        requestSeqRef.current += 1;
        setState((prev) =>
          prev.scopeToken === sessionScopeToken && Object.is(prev.value, emptyValue)
            ? prev
            : { scopeToken: sessionScopeToken, value: emptyValue }
        );
        return;
      }

      const { scope } = activeScope;
      const requestSeq = requestSeqRef.current + 1;
      requestSeqRef.current = requestSeq;
      const isCurrentLoad = () =>
        !scope.aborted &&
        scopeRef.current?.scope === scope &&
        requestSeqRef.current === requestSeq;

      try {
        let request: Promise<T>;
        if (!options.force && inFlightRef.current?.scopeToken === sessionScopeToken) {
          request = inFlightRef.current.promise;
        } else {
          const created = fetcher().finally(() => {
            if (inFlightRef.current?.promise === created) {
              inFlightRef.current = null;
            }
          });
          void created.catch(() => {});
          inFlightRef.current = { scopeToken: sessionScopeToken, promise: created };
          request = created;
        }

        const nextValue = await request;
        if (!isCurrentLoad()) return;
        setState({ scopeToken: sessionScopeToken, value: nextValue });
      } catch {
        if (!isCurrentLoad()) return;
        setState({ scopeToken: sessionScopeToken, value: emptyValue });
      }
    },
    [enabled, emptyValue, fetcher, sessionScopeToken]
  );

  const refresh = useCallback(() => executeLoad({ force: true }), [executeLoad]);

  useEffect(() => {
    void executeLoad();
  }, [executeLoad]);

  useEffect(() => {
    if (!enabled || !refreshEventName) return;

    const handleRefresh = () => {
      void refresh();
    };
    window.addEventListener(refreshEventName, handleRefresh);

    return () => {
      window.removeEventListener(refreshEventName, handleRefresh);
    };
  }, [enabled, refresh, refreshEventName]);

  const data = enabled && state.scopeToken === sessionScopeToken ? state.value : emptyValue;

  return { data, refresh };
}
