import type { SettingLayer } from '@aalis/api-session-protocol';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useFeatures, useSessionClient } from '../connection';
import { ConnectionLostError, type SessionClient } from '../protocol/session-client';
import type { Row } from './field';

// 会话设置的各行：一个会话适用的（会话的「设置」标签与输入框旁的快捷切换共用），会话之上的一层（设置的「会话默认」），或新会话页
// 上还没建的会话的。打开时取一次，设置或宿主配置文档变了（session/config/changed）、重连后重取。调用方给的 target 要是稳定的对象

type SettingsTarget = { sessionId: string } | { layer: SettingLayer };

/**
 * 会话连接上的一次查询：打开时取一次，设置变了（session/config/changed）、重连后重取，more 另给重取的时机，retry 当即重取；
 * 新的一次作废还在路上的，断线时不报错、等重连后重取。request 与 more 要是稳定的函数，request 换了先清空再取；没有 request
 * 时不取
 */
export function useSessionQuery<T>(
  request: ((client: SessionClient) => Promise<T>) | undefined,
  more?: (load: () => void) => Array<() => void>,
): { value?: T; error?: Error; set(value: T): void; retry(): void } {
  const client = useSessionClient();
  const [state, setState] = useState<{ value?: T; error?: Error }>({});
  const reload = useRef<() => void>(() => {});

  useEffect(() => {
    let latest = 0;
    let disposed = false;
    setState({});
    reload.current = () => {};
    if (!request) return;
    const load = () => {
      const mine = ++latest;
      const stale = () => disposed || mine !== latest;
      request(client).then(
        value => {
          if (!stale()) setState({ value });
        },
        (error: Error) => {
          if (!stale() && !(error instanceof ConnectionLostError)) setState(current => ({ ...current, error }));
        },
      );
    };
    reload.current = load;
    const offs = [client.onReady(load), client.on('session/config/changed', load), ...(more?.(load) ?? [])];
    // 握手已经完成（查询在握手之后才有，如功能位定下之后）：当即取，不等下一次 onReady
    if (client.ready) load();
    return () => {
      disposed = true;
      for (const off of offs) off();
    };
  }, [client, request, more]);

  const set = useCallback((value: T) => setState({ value }), []);
  const retry = useCallback(() => reload.current(), []);
  return { ...state, set, retry };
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
  const { value: result, error, set, retry } = useSessionQuery<{ items: Row[]; platform?: string }>(request);

  /** 改这个会话或这一层的一项：给值即写入，null 恢复继承（全局层恢复默认）；写不进去时抛错，没落盘时交回那一句 */
  const update = useCallback(
    async (row: Pick<Row, 'plugin' | 'key'>, value: unknown) => {
      if (!target) return undefined;
      const item = { plugin: row.plugin, key: row.key, value };
      const { unsaved, ...rows } =
        'sessionId' in target
          ? await client.request('session/config/update', { ...target, ...item })
          : await client.request('session/config/layer/update', { ...target, ...item });
      set(rows);
      return unsaved;
    },
    [client, target, set],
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

const NO_EDITS: ReadonlyMap<string, SettingEdit> = new Map();

/**
 * 新会话页的各行：会话还没建，取这条连接在工作区 place 里新建的会话会有的各行（layer/get 带 newSession）。改动只记在页面上，
 * 叠在取到的行上显示（出自本会话这一层），恢复继承即去掉；换了工作区就清掉。发第一条消息时由调用方把 edits 写进新会话
 */
export function useNewSessionSettings(place: string | undefined) {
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
  const [edits, setEdits] = useState({ place, values: NO_EDITS });
  // 换了工作区：渲染途中改状态，这一遍的结果丢掉、按清掉的重渲染
  if (edits.place !== place) setEdits({ place, values: NO_EDITS });

  const update = useCallback(async (row: Row, value: unknown) => {
    setEdits(current => {
      const next = new Map(current.values);
      if (value === null) next.delete(editKey(row));
      else next.set(editKey(row), { plugin: row.plugin, key: row.key, label: row.field.label, value });
      return { ...current, values: next };
    });
    return undefined;
  }, []);

  const rows = result?.items.map(row => {
    const edit = edits.values.get(editKey(row));
    return edit ? { ...row, value: edit.value, effective: edit.value, source: 'session' as const } : row;
  });
  return { rows, platform: result?.platform, error, update, retry, edits: [...edits.values.values()] };
}
