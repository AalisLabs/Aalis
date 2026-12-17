import type { Features, SessionNotificationParams } from '@aalis/api-session-protocol';
import { createContext, type ReactNode, useContext, useEffect, useState, useSyncExternalStore } from 'react';
import { tr } from './language';
import type { AdminClient } from './protocol/admin-client';
import { trackPresence } from './protocol/presence';
import type { SessionClient } from './protocol/session-client';
import type { ConnectionState } from './protocol/socket';

// 页面的两条连接：会话协议与管理面。整页只开一次，由入口创建后交给这里；在场上报跟着会话连接。
// 服务端关闭时管理连接先收到 server.closing、随后断开，重连上以后页面整页重新加载（前端可能换了新版本）；
// client.reload 表示活跃的前端换了，立即重新加载。
// 功能位取自握手与 features/changed。推给这条连接、还没结算的审批按 id
// 记着：服务端只把结算推给拿到过审批的连接，所以连接断开时清空，重连并重报在场后服务端会再推

export type Approval = SessionNotificationParams<'approval/requested'>['approval'];

/**
 * 应用的显示名：服务端写进入口页的 application-name（开发模式是入口文件里写的缺省值）；标签页标题与房间里她的回复用它
 */
export const appDisplayName = () =>
  (document.querySelector('meta[name="application-name"]') as HTMLMetaElement).content;

interface Connection {
  session: SessionClient;
  admin: AdminClient;
  /** 管理连接建立的次数，断线期间的通知不会补发。 */
  adminVersion: number;
  /** 服务端通知关闭或更新回执要求重启时，等管理连接重连后重新加载 */
  serverClosed: boolean;
  waitForRestart(): void;
  /** 改过要重启才生效的宿主配置：离开设置页也记着，重启之后页面重新加载 */
  restartNeeded: boolean;
  noteRestartNeeded(): void;
  /** 握手之前全是 false */
  features: Features;
  /** 握手完成过（之后断线重连也算） */
  ready: boolean;
  /** 推给这条连接、还没结算的审批 */
  approvals: ReadonlyMap<string, Approval>;
}

const NO_FEATURES: Features = {
  send: false,
  rewind: false,
  compress: false,
  settings: false,
  workspaces: false,
  changes: false,
};

const Context = createContext<Connection | undefined>(undefined);

export function useConnection(): Connection {
  const connection = useContext(Context);
  if (!connection) throw new Error(tr('connectionOutsideProvider'));
  return connection;
}

export function useAdminRefresh(
  event: 'plugins.changed' | 'attention.changed' | 'layout.changed',
  refresh: () => void,
) {
  const { admin } = useConnection();
  useEffect(() => admin.on(event, refresh), [admin, event, refresh]);
}

export const useSessionClient = () => useConnection().session;
export const useFeatures = () => useConnection().features;

/**
 * 会话服务不在时 /session 以这个关闭码断开，客户端照常重连，直到服务回来。用 4000–4999 段的应用关闭码：WebKit 把
 * 1012–1014 报成 1005，认不出来
 */
export const SERVICE_ABSENT = 4013;

export function useConnectionState(client: SessionClient | AdminClient): ConnectionState {
  return useSyncExternalStore(
    listener => client.onState(listener),
    () => client.state,
  );
}

/** 会话服务用不了：会话连接已停止，或服务不在 */
export function isSessionless(state: ConnectionState): boolean {
  return state.status === 'stopped' || (state.status === 'retrying' && state.code === SERVICE_ABSENT);
}

export function useSessionless(): boolean {
  return isSessionless(useConnectionState(useSessionClient()));
}

export function ConnectionProvider({
  session,
  admin,
  children,
}: {
  session: SessionClient;
  admin: AdminClient;
  children: ReactNode;
}) {
  const [adminVersion, setAdminVersion] = useState(0);
  const [serverClosed, setServerClosed] = useState(false);
  const [restartNeeded, setRestartNeeded] = useState(false);
  const [features, setFeatures] = useState<Features>();
  const [approvals, setApprovals] = useState<ReadonlyMap<string, Approval>>(() => new Map());

  useEffect(() => trackPresence(session), [session]);

  useEffect(() => {
    const offs = [
      session.onReady(init => setFeatures(init.features)),
      session.on('features/changed', ({ features: next }) => setFeatures(next)),
      session.on('approval/requested', ({ approval }) => setApprovals(map => new Map(map).set(approval.id, approval))),
      session.on('approval/settled', ({ approvalId }) =>
        setApprovals(map => {
          const next = new Map(map);
          next.delete(approvalId);
          return next;
        }),
      ),
      session.onState(state => {
        if (state.status !== 'open') setApprovals(new Map());
      }),
    ];
    return () => {
      for (const off of offs) off();
    };
  }, [session]);

  useEffect(() => {
    const offs = [
      admin.onOpen(() => setAdminVersion(n => n + 1)),
      admin.on('client.reload', () => location.reload()),
      admin.on('server.closing', () => setServerClosed(true)),
    ];
    return () => {
      for (const off of offs) off();
    };
  }, [admin]);

  useEffect(() => {
    if (!serverClosed) return;
    return admin.onOpen(() => location.reload());
  }, [admin, serverClosed]);

  return (
    <Context.Provider
      value={{
        session,
        admin,
        adminVersion,
        serverClosed,
        waitForRestart: () => setServerClosed(true),
        restartNeeded,
        noteRestartNeeded: () => setRestartNeeded(true),
        features: features ?? NO_FEATURES,
        ready: features !== undefined,
        approvals,
      }}
    >
      {children}
    </Context.Provider>
  );
}
