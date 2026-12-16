import type { ErrorResponse } from '@aalis/api-webui';
import type { Localized } from '@aalis/schema-i18n';
import { useEffect, useMemo, useState } from 'react';
import { useConnection } from './connection';
import { tr } from './language';

// 管理面 REST：同源、带登录 cookie，回应按 JSON 解析。非 2xx 抛 RestError，带状态码，错误文字取服务端给的 error，
// 正文不是 JSON 时（入站核对回的 421、403 是纯文本）取正文；输入没过校验时带上逐项的问题；连不上时抛 fetch 自己的错误。
// 回应的形状由调用方校验

type Issue = Localized<NonNullable<ErrorResponse['issues']>[number]>;

export class RestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** 输入没过校验时逐项列出，path 是字段名 */
    readonly issues: readonly Issue[] = [],
  ) {
    super(message);
  }
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** 逐项的问题（校验没过的、配置里已有的不合法值）：不是数组时没有，缺路径或说明的项丢掉 */
export const issuesOf = (value: unknown): Issue[] =>
  Array.isArray(value)
    ? value.filter(
        (issue): issue is Issue =>
          isRecord(issue) && typeof issue.path === 'string' && typeof issue.message === 'string',
      )
    : [];

export const pageBase = (page: { instance: string; key: string }) =>
  `/api/pages/${encodeURIComponent(page.instance)}/${encodeURIComponent(page.key)}`;

export const messageOf = (reply: unknown) =>
  isRecord(reply) && typeof reply.message === 'string' ? reply.message : undefined;

export const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter(item => typeof item === 'string') : [];

async function request(path: string, init: RequestInit): Promise<unknown> {
  const response = await fetch(path, { ...init, headers: { Accept: 'application/json', ...init.headers } });
  const text = await response.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    if (response.ok) throw new RestError(tr('restInvalidJson', { path }), response.status);
  }
  if (!response.ok) {
    const error = isRecord(body) ? body : {};
    // 不是 JSON 的正文（如整页的错误页）只取前 200 个字符
    const plain = body === undefined ? text.trim().slice(0, 200) : '';
    throw new RestError(
      typeof error.error === 'string' ? error.error : plain || tr('restStatus', { path, status: response.status }),
      response.status,
      issuesOf(error.issues),
    );
  }
  return body;
}

export const getJson = (path: string, signal: AbortSignal) => request(path, { signal });

const send = (method: string) => (path: string, body: unknown) =>
  request(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

export const postJson = send('POST');
export const putJson = send('PUT');
export const deleteJson = (path: string) => request(path, { method: 'DELETE' });

/**
 * 在组件里取 path：parse 校验形状（模块级的函数，不随渲染变），管理连接建立或 version 变了重取，旧的请求作废。重取时与重取失败时都留着
 * 上一次的结果（失败另给 error），换了 path 时上一次的不算；path 为 undefined 时不取
 */
export function useJson<T>(
  path: string | undefined,
  parse: (body: unknown) => T,
  version: unknown,
): { value?: T; error?: Error; pending: boolean } {
  const { adminVersion } = useConnection();
  const query = useMemo(() => ({ path, parse }), [path, parse, version, adminVersion]);
  const [state, setState] = useState<{ query: typeof query; value?: T; error?: Error }>();
  useEffect(() => {
    if (query.path === undefined) return;
    const controller = new AbortController();
    getJson(query.path, controller.signal)
      .then(query.parse)
      .then(
        value => {
          if (!controller.signal.aborted) setState({ query, value });
        },
        (error: Error) => {
          if (!controller.signal.aborted)
            setState(old => ({ query, value: old && old.query.path === query.path ? old.value : undefined, error }));
        },
      );
    return () => controller.abort();
  }, [query]);
  if (!state || state.query.path !== path) return { pending: path !== undefined };
  return { value: state.value, error: state.error, pending: state.query !== query };
}
