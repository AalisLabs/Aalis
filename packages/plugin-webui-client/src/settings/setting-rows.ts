import type { SettingLayer } from '@aalis/api-session-protocol';
import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react';
import { useConnectionState, useFeatures, useSessionClient } from '../connection';
import { tr } from '../language';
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

/** 新会话页上改过的一项：label 是它的名字，写不进新会话时写出来 */
export interface SettingEdit {
  plugin: string;
  key: string;
  label: string;
  value: unknown;
}

/** 一项的身份 */
export const editKey = (item: Pick<Row, 'plugin' | 'key'>) => `${item.plugin}/${item.key}`;

/**
 * 新会话页按工作区取会话将继承的设置（layer/get 带 newSession）。每次打开工作区都有一份独立草稿，改动只在页面上
 * 标为出自本会话，恢复继承即去掉。创建会话的回执到达后，调用方把发起请求时的那份草稿写进新会话。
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
  // 默认工作区的键可能晚于创建请求到达，同一目标始终编辑这份草稿。
  const draft = useMemo(() => ({ edits: new Map<string, SettingEdit>(), keys: new Set<string>() }), [target]);
  // 重发复用已写过设置的会话时，必须等本工作区的行到达，才能区分恢复继承与字段已撤下。
  const waiting = useRef<(error?: Error) => void>(undefined);
  const { status } = useConnectionState(useSessionClient());
  useLayoutEffect(() => () => waiting.current?.(new Error(tr('newSettingsUnavailable'))), [request]);
  const waitForRows = async () => {
    if (!request) throw new Error(tr('newSettingsUnavailable'));
    if (error) throw error;
    await new Promise<void>((resolve, reject) => {
      waiting.current = problem => {
        waiting.current = undefined;
        if (problem) reject(problem);
        else resolve();
      };
    });
  };
  const [, redraw] = useReducer(n => n + 1, 0);
  useLayoutEffect(() => {
    draft.keys.clear();
    for (const row of result?.items ?? []) draft.keys.add(editKey(row));
  }, [draft, result]);
  useLayoutEffect(() => {
    for (const key of draft.edits.keys()) if (!draft.keys.has(key)) draft.edits.delete(key);
    if (status !== 'open') waiting.current?.(new ConnectionLostError());
    else if (result || error) waiting.current?.(error);
  }, [draft, result, error, status]);

  const update = async (row: Row, value: unknown) => {
    if (value === null) draft.edits.delete(editKey(row));
    else draft.edits.set(editKey(row), { plugin: row.plugin, key: row.key, label: row.field.label, value });
    redraw();
    return undefined;
  };

  const rows = result?.items.map(row => {
    const edit = draft.edits.get(editKey(row));
    return edit ? { ...row, value: edit.value, effective: edit.value, source: 'session' as const } : row;
  });
  return { rows, platform: result?.platform, error, update, retry, draft, waitForRows };
}
