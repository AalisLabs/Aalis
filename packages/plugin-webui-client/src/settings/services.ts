import { useReducer } from 'react';
import { useAdminRefresh } from '../connection';
import { tr } from '../language';
import { useHost } from '../plugins/list';
import { deleteJson, isRecord, postJson, useJson } from '../rest';
import { qualifyOptions } from './field';

// 服务列表（GET /api/services）：设置的「系统」与插件详情的服务偏好都读它。插件启停、每次管理连接建立后重取

interface ServiceView {
  name: string;
  /** 按全局的解析先后：第一个是全局选中的 */
  providers: Array<{ contextId: string; label: string }>;
  /** 全局偏好 */
  preferred: string | null;
}

function parseServices(body: unknown): ServiceView[] {
  if (!isRecord(body) || !isRecord(body.services)) throw new Error(tr('servicesMalformed'));
  return Object.entries(body.services).flatMap(([name, detail]) => {
    if (!isRecord(detail) || !Array.isArray(detail.providers)) return [];
    const providers = detail.providers.filter(isRecord).flatMap(provider => {
      if (typeof provider.contextId !== 'string') return [];
      const label = [provider.displayName, provider.label].find(text => typeof text === 'string' && text !== '');
      return [{ contextId: provider.contextId, label: (label as string | undefined) ?? provider.contextId }];
    });
    return [{ name, providers, preferred: typeof detail.preferred === 'string' ? detail.preferred : null }];
  });
}

export function serviceField({ name, providers }: ServiceView) {
  const options = providers.map(({ label, contextId }) => ({ label, value: contextId }));
  return { type: 'select' as const, label: name, options: qualifyOptions(options, 'value', option => option.value) };
}

export const savePreference = (path: string, contextId: unknown) =>
  contextId === null ? deleteJson(path) : postJson(path, { contextId });

export function useServices() {
  const [version, refetch] = useReducer((n: number) => n + 1, 0);
  const { value, error } = useJson('/api/services', parseServices, version);
  useAdminRefresh('plugins.changed', refetch);
  const source = useHost();
  const failure = error && {
    what: tr('serviceList'),
    error,
    retry: refetch,
    stale: value !== undefined,
    inline: true,
    source,
  };
  return { services: value, failure, refetch };
}
