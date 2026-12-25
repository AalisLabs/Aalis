import type { SettingLayer } from '@aalis/api-session-protocol';
import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react';
import { useFeatures, useSessionClient } from '../connection';
import { ConnectionLostError, type SessionClient } from '../protocol/session-client';
import { useLatestRequest } from '../requests';
import type { Row } from './field';

// 会话设置的各行：一个会话适用的（会话的「设置」标签与输入框旁的快捷切换共用），会话之上的一层（设置的「会话默认」），或新会话页
// 上还没建的会话的。打开时取一次，设置或宿主配置文档变了（session/config/changed）、重连后重取。调用方给的 target 要是稳定的对象

const currentFailure = (current: () => boolean, error: unknown) => current() && !(error instanceof ConnectionLostError);

type SettingsTarget = { sessionId: string } | { layer: SettingLayer };

/**
 * 会话连接上的一次查询：打开时取一次，设置变了（session/config/changed）、重连后重取，more 另给重取的时机，retry 当即重取；
 * 新的一次作废还在路上的，断线时不报错、等重连后重取。request 与 more 要是稳定的函数，request 换了先清空再取；没有 request
 * 时不取
 */
export function useSessionQuery<T>(
  request: ((client: SessionClient) => Promise<T>) | undefined,
  more?: (load: () => void) => Array<() => void>,
): { value?: T; error?: Error; begin(): () => boolean; set(value: T): void; retry(): void } {
  const client = useSessionClient();
  const [state, setState] = useState<{ value?: T; error?: Error }>({});
  const latest = useLatestRequest();
  const reload = useRef<() => void>(() => {});
  /** 最近开始的重取或写入出自哪个 request：重取回来即清掉 */
  const awaiting = useRef<typeof request>(undefined);
  /** 开始一次重取或写入，交回的函数问它是不是最近开始的那一次 */
  const begin = useCallback(() => {
    awaiting.current = request;
    return latest();
  }, [request, latest]);

  useEffect(() => {
    setState({});
    reload.current = () => {};
    if (!request) return;
    const load = () => {
      const current = begin();
      request(client).then(
        value => {
          if (!current()) return;
          awaiting.current = undefined;
          setState({ value });
        },
        (error: Error) => currentFailure(current, error) && setState(state => ({ ...state, error })),
      );
    };
    reload.current = load;
    const offs = [client.onReady(load), client.on('session/config/changed', load), ...(more?.(load) ?? [])];
    return () => {
      begin();
      for (const off of offs) off();
    };
  }, [client, request, more, begin]);

  /** 写入的回包：重取还没回来就先用上它，重取已经回来的以重取为准；换了 request 的不用 */
  const set = useCallback(
    (value: T) => {
      if (awaiting.current === request) setState({ value });
    },
    [request],
  );
  const retry = useCallback(() => reload.current(), []);
  return { ...state, set, begin, retry };
}

/** target 没有时不取（会话设置服务不在）。会话的各行另带 platform：平台档按哪个平台取 */
export function useSettingRows(target: SettingsTarget | undefined) {
  const client = useSessionClient();
  const request = useMemo(
    () =>
      target &&
      ((session: SessionClient) =>
        'sessionId' in target
          ? session.request('session/config/get', target)
          : session.request('session/config/layer/get', target)),
    [target],
  );
  const { value: result, error, set, begin, retry } = useSessionQuery<{ items: Row[]; platform?: string }>(request);

  /** 改这个会话或这一层的一项：给值即写入，null 恢复继承（全局层恢复默认）；写不进去时抛错，没落盘时交回那一句 */
  const update = useCallback(
    async (row: Pick<Row, 'plugin' | 'key'>, value: unknown) => {
      if (!target) return undefined;
      const current = begin();
      const item = { plugin: row.plugin, key: row.key, value };
      try {
        const { unsaved, ...rows } =
          'sessionId' in target
            ? await client.request('session/config/update', { ...target, ...item })
            : await client.request('session/config/layer/update', { ...target, ...item });
        set(rows);
        return unsaved;
      } catch (error) {
        if (currentFailure(current, error)) retry();
        throw error;
      }
    },
    [client, target, set, begin, retry],
  );

  return { rows: result?.items, platform: result?.platform, error, update, retry };
}

/** 新会话页上改过的一项：label 是它的名字，写不进新会话时写出来；value 为 null 是恢复继承 */
export interface SettingEdit {
  plugin: string;
  key: string;
  label: string;
  value: unknown;
}

/** 一项的身份 */
export const editKey = (item: Pick<Row, 'plugin' | 'key'>) => `${item.plugin}/${item.key}`;

/**
 * 新会话页按工作区取会话将继承的设置（layer/get 带 newSession）。改动只在页面上，换了工作区就清掉，标为出自本会话；
 * 发第一条消息时由调用方把 edits 逐项写进新会话。撤下了的设置项随之去掉
 */
export function useNewSessionSettings(place: string | undefined, target: string | undefined) {
  const { settings } = useFeatures();
  const request = useMemo(
    () =>
      settings && place !== undefined
        ? (session: SessionClient) =>
            session.request('session/config/layer/get', { layer: { scope: 'place', key: place }, newSession: true })
        : undefined,
    [settings, place],
  );
  const { value: result, error, retry } = useSessionQuery(request);
  const edits = useMemo(() => new Map<string, SettingEdit>(), [target]);
  const [, redraw] = useReducer(n => n + 1, 0);
  useLayoutEffect(() => {
    if (!result) return;
    const keys = new Set(result.items.map(editKey));
    for (const key of edits.keys()) if (!keys.has(key)) edits.delete(key);
  }, [edits, result]);

  const update = async (row: Row, value: unknown) => {
    edits.set(editKey(row), { plugin: row.plugin, key: row.key, label: row.field.label, value });
    redraw();
    return undefined;
  };

  const rows = result?.items.map(row => {
    const edit = edits.get(editKey(row));
    return edit && edit.value !== null
      ? { ...row, value: edit.value, effective: edit.value, source: 'session' as const }
      : row;
  });
  return { rows, platform: result?.platform, error, update, retry, edits };
}
