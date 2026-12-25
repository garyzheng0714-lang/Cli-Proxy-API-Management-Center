import { pluginsApi, pluginStoreApi } from '@/services/api';
import type {
  PluginListEntry,
  PluginListResponse,
  PluginStoreEntry,
  PluginStoreResponse,
} from '@/types';
import {
  PLUGIN_STATE_INTERVAL_MS,
  PLUGIN_STATE_TIMEOUT_MS,
  createPollingScope,
  pollUntilState,
  type PollingScope,
  type StateWaitResult,
} from './pluginPollingCore';

export { createPollingScope, type PollingScope };
export type PluginStateWaitResult = StateWaitResult<PluginListResponse, PluginListEntry>;
export type PluginStoreStateWaitResult = StateWaitResult<PluginStoreResponse, PluginStoreEntry>;

export async function waitForPluginState(
  id: string,
  predicate: (plugin: PluginListEntry, response: PluginListResponse) => boolean,
  timeoutMs = PLUGIN_STATE_TIMEOUT_MS,
  intervalMs = PLUGIN_STATE_INTERVAL_MS,
  signal?: AbortSignal
): Promise<PluginStateWaitResult> {
  return pollUntilState({
    fetchList: () => pluginsApi.list(),
    findItem: (response) => response.plugins.find((item) => item.id === id) ?? null,
    predicate,
    timeoutMs,
    intervalMs,
    signal,
  });
}

export async function waitForPluginStoreState(
  id: string,
  sourceId: string,
  predicate: (plugin: PluginStoreEntry, response: PluginStoreResponse) => boolean,
  timeoutMs = PLUGIN_STATE_TIMEOUT_MS,
  intervalMs = PLUGIN_STATE_INTERVAL_MS,
  signal?: AbortSignal
): Promise<PluginStoreStateWaitResult> {
  return pollUntilState({
    fetchList: () => pluginStoreApi.list(),
    findItem: (response) =>
      response.plugins.find((item) => item.id === id && (!sourceId || item.sourceId === sourceId)) ??
      null,
    predicate,
    timeoutMs,
    intervalMs,
    signal,
  });
}
