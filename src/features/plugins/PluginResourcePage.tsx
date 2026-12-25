import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { EmptyState } from '@/components/ui/EmptyState';
import { useHeaderRefresh } from '@/hooks/useHeaderRefresh';
import { pluginsApi } from '@/services/api';
import { useAuthStore } from '@/stores';
import { getErrorMessage, isRecord } from '@/utils/helpers';
import type { PluginListResponse } from '@/types';
import { createPollingScope, type PollingScope } from './pluginPolling';
import {
  collectPluginResourceEntries,
  PLUGIN_RESOURCES_REFRESH_EVENT,
  resolvePluginAssetURL,
} from './pluginResources';
import styles from './PluginResourcePage.module.scss';

type ResourceErrorState =
  | { kind: 'unsupported' }
  | { kind: 'message'; message: string }
  | null;

interface ScopedResourceState {
  scopeToken: symbol;
  data: PluginListResponse | null;
  loading: boolean;
  error: ResourceErrorState;
}

interface InFlightResourceRequest {
  scopeToken: symbol;
  promise: Promise<PluginListResponse>;
}

const createScopeToken = (..._deps: unknown[]) => Symbol('plugin-resource-scope');

const hasStatus = (error: unknown, status: number) => isRecord(error) && error.status === status;

const safeDecodeURIComponent = (value = '') => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

const parseMenuIndex = (value = '') => {
  const index = Number.parseInt(value, 10);
  return Number.isInteger(index) && index >= 0 ? index : -1;
};

export function PluginResourcePage() {
  const { t } = useTranslation();
  const params = useParams<{ pluginId: string; menuIndex: string }>();
  const connectionStatus = useAuthStore((state) => state.connectionStatus);
  const apiBase = useAuthStore((state) => state.apiBase);
  const managementKey = useAuthStore((state) => state.managementKey);

  const connected = connectionStatus === 'connected';
  const serverScopeToken = useMemo(
    () => createScopeToken(apiBase, managementKey),
    [apiBase, managementKey]
  );
  const sessionScopeToken = useMemo(
    () => createScopeToken(connected, serverScopeToken),
    [connected, serverScopeToken]
  );

  const [resourceState, setResourceState] = useState<ScopedResourceState>(() => ({
    scopeToken: sessionScopeToken,
    data: null,
    loading: connected,
    error: null,
  }));

  const scopeRef = useRef<{ scope: PollingScope; sessionScopeToken: symbol } | null>(null);
  const requestSeqRef = useRef(0);
  const inFlightRef = useRef<InFlightResourceRequest | null>(null);

  const pluginID = useMemo(() => safeDecodeURIComponent(params.pluginId), [params.pluginId]);
  const menuIndex = useMemo(() => parseMenuIndex(params.menuIndex), [params.menuIndex]);

  useEffect(() => {
    const scope = createPollingScope();
    scopeRef.current = { scope, sessionScopeToken };
    if (inFlightRef.current && inFlightRef.current.scopeToken !== serverScopeToken) {
      inFlightRef.current = null;
    }

    return () => {
      scope.abort();
      requestSeqRef.current += 1;
    };
  }, [serverScopeToken, sessionScopeToken]);

  const loadResource = useCallback(
    async (options: { force?: boolean } = {}) => {
      if (!connected) {
        requestSeqRef.current += 1;
        setResourceState((prev) =>
          prev.scopeToken === sessionScopeToken &&
          prev.data === null &&
          !prev.loading &&
          prev.error === null
            ? prev
            : {
                scopeToken: sessionScopeToken,
                data: null,
                loading: false,
                error: null,
              }
        );
        return;
      }

      const activeScope = scopeRef.current;
      if (
        !activeScope ||
        activeScope.scope.aborted ||
        activeScope.sessionScopeToken !== sessionScopeToken
      ) {
        return;
      }
      const { scope } = activeScope;

      const requestSeq = requestSeqRef.current + 1;
      requestSeqRef.current = requestSeq;
      const isCurrentLoad = () =>
        !scope.aborted &&
        scopeRef.current?.scope === scope &&
        requestSeqRef.current === requestSeq;

      setResourceState((prev) => ({
        scopeToken: sessionScopeToken,
        data: prev.scopeToken === sessionScopeToken ? prev.data : null,
        loading: true,
        error: null,
      }));

      try {
        let request: Promise<PluginListResponse>;
        if (!options.force && inFlightRef.current?.scopeToken === serverScopeToken) {
          request = inFlightRef.current.promise;
        } else {
          const created = pluginsApi.list().finally(() => {
            if (inFlightRef.current?.promise === created) {
              inFlightRef.current = null;
            }
          });
          void created.catch(() => {});
          inFlightRef.current = { scopeToken: serverScopeToken, promise: created };
          request = created;
        }

        const plugins = await request;
        if (!isCurrentLoad()) return;
        setResourceState({
          scopeToken: sessionScopeToken,
          data: plugins,
          loading: false,
          error: null,
        });
      } catch (err: unknown) {
        if (!isCurrentLoad()) return;
        setResourceState({
          scopeToken: sessionScopeToken,
          data: null,
          loading: false,
          error: hasStatus(err, 404)
            ? { kind: 'unsupported' }
            : { kind: 'message', message: getErrorMessage(err, '') },
        });
      }
    },
    [connected, serverScopeToken, sessionScopeToken]
  );

  const refreshResource = useCallback(() => loadResource({ force: true }), [loadResource]);

  useHeaderRefresh(refreshResource, connected);

  useEffect(() => {
    void loadResource();
  }, [loadResource]);

  useEffect(() => {
    if (!connected) return;
    const handleRefresh = () => {
      void refreshResource();
    };
    window.addEventListener(PLUGIN_RESOURCES_REFRESH_EVENT, handleRefresh);

    return () => {
      window.removeEventListener(PLUGIN_RESOURCES_REFRESH_EVENT, handleRefresh);
    };
  }, [connected, refreshResource]);

  const isCurrentScopeState = connected && resourceState.scopeToken === sessionScopeToken;
  const activeData = isCurrentScopeState ? resourceState.data : null;
  const loading = connected ? (isCurrentScopeState ? resourceState.loading : true) : false;
  const error = !connected
    ? t('notification.connection_required')
    : !isCurrentScopeState || !resourceState.error
      ? ''
      : resourceState.error.kind === 'unsupported'
        ? t('plugin_management.unsupported_backend')
        : resourceState.error.message || t('plugin_resource.load_failed');

  const resource = useMemo(() => {
    const entries = collectPluginResourceEntries(activeData?.plugins ?? []);
    return entries.find((entry) => entry.pluginID === pluginID && entry.menuIndex === menuIndex);
  }, [activeData?.plugins, menuIndex, pluginID]);

  const iframeSrc = resource ? resolvePluginAssetURL(resource.menu.path, apiBase) : '';

  return (
    <div className={styles.page}>
      {loading ? (
        <div className={styles.stateShell}>
          <div className={styles.statusPanel}>{t('common.loading')}</div>
        </div>
      ) : error ? (
        <div className={styles.stateShell}>
          <EmptyState title={t('plugin_resource.unavailable')} description={error} />
        </div>
      ) : !resource ? (
        <div className={styles.stateShell}>
          <EmptyState
            title={t('plugin_resource.not_found')}
            description={t('plugin_resource.not_found_desc')}
          />
        </div>
      ) : !iframeSrc ? (
        <div className={styles.stateShell}>
          <EmptyState
            title={t('plugin_resource.empty_src')}
            description={t('plugin_resource.empty_src_desc')}
          />
        </div>
      ) : (
        <iframe
          className={styles.frame}
          src={iframeSrc}
          title={resource.label}
          referrerPolicy="no-referrer"
          allow="clipboard-read; clipboard-write"
        />
      )}
    </div>
  );
}
