import { setImmediate } from 'node:timers';
import { expect, vi } from 'vitest';
import { type ApprovalSurface, approvals } from '../../packages/api-approval/src/index.js';
import { SESSION_PROTOCOL_VERSION, sessionProtocol } from '../../packages/api-session-protocol/src/index.js';
import { type Endpoint, runTerminal } from '../../packages/cli/src/client.js';
import type { ToolCallItem } from '../../packages/cli/src/fold.js';
import { type Language, SOURCE_LANGUAGE } from '../../packages/cli/src/language.js';
import { RequestFailed, type TimelineItem } from '../../packages/cli/src/session-view.js';
import { type App, definePlugin, optional } from '../../packages/core/src/index.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { fakeTerminal } from '../helpers/tty.js';
import { DETACHED_SURFACE } from './session-client.js';

// ════════════════════════════════════════════════════════════
// 终端客户端接在内存里的实例上：连接直接接到 app 的会话服务（sessionProtocol.connect），对端是 webui:console 与 webui 审批面，
// 同终端经 WebUI 服务连上时；或接在照会话协议回应的替身上。终端是假 TTY（收下写出的帧，按键由用例发）。不开网络端口、不碰真的
// 终端
// ════════════════════════════════════════════════════════════

/** 一帧的开头：光标归位 */
const FRAME_SPLIT = '\x1b[?25l\x1b[H';
export const ANSI_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[A-Za-z]`, 'g');

/** 等两拍：渲染排在 setImmediate 上 */
export const settle = (): Promise<void> => new Promise(resolve => setImmediate(() => setImmediate(resolve)));

/**
 * 登记 webui 审批面（WebUI 服务在实例里登记的那一个）；没有审批服务时用不接审批的面。在会话服务之后装
 */
async function webuiSurface(app: App): Promise<ApprovalSurface> {
  let surface = DETACHED_SURFACE;
  await app.plugins.register(
    definePlugin({
      name: '@test/webui-surface',
      uses: { approvals: optional(approvals) },
      apply: ({ approvals }) => {
        if (approvals.present) surface = approvals.use.registerSurface('webui');
      },
    }),
  );
  await pluginsSettled(app);
  return surface;
}

/**
 * 内存里的实例：每次 connect 接到 app 此刻的会话服务。language 给界面的语言（缺省原文，交回 undefined 是没取到）；
 * drop 从实例那边断开现有的连接
 */
function memoryInstance(
  app: App,
  surface: ApprovalSurface,
  language: () => Language | undefined = () => SOURCE_LANGUAGE,
): { endpoint: Endpoint; drop(): void } {
  const host = app.bind({ sessionProtocol });
  const open = new Set<() => void>();
  const endpoint: Endpoint = {
    address: 'http://127.0.0.1:3000/',
    async connect({ onFrame, onClose }) {
      let live = true;
      const close = () => {
        if (!live) return;
        live = false;
        open.delete(close);
        conn.close();
        onClose();
      };
      const conn = host.sessionProtocol.use.connect(
        { identity: { platform: 'webui', userId: 'console' }, surface, disconnect: close },
        frame => {
          if (live) onFrame(frame);
        },
      );
      open.add(close);
      return {
        send: frame => {
          if (live) void conn.receive(frame);
        },
        close,
      };
    },
    language: async () => language(),
  };
  return {
    endpoint,
    drop: () => {
      for (const close of [...open]) close();
    },
  };
}

/** 照会话协议回应一个方法的替身：抛 RequestFailed 时回它的错误码，抛别的回内部错误 */
export type Reply = (params: Record<string, unknown>) => unknown;

export function requestLog(handler: (method: string) => Reply) {
  type Request = { method: string; params: Record<string, unknown> };
  const requests: Request[] = [];
  return {
    requests,
    async respond(raw: string, send: (frame: Record<string, unknown>) => void, subscribed?: () => void) {
      const { id, method, params } = JSON.parse(raw) as Request & { id: number };
      requests.push({ method, params });
      try {
        send({ id, result: await handler(method)(params) });
      } catch (err) {
        const code = err instanceof RequestFailed ? err.reason : undefined;
        send({ id, error: { code: -32603, message: (err as Error).message, data: code && { code } } });
        return;
      }
      if (method === 'session/subscribe') subscribed?.();
    },
    called: (method: string) => requests.filter(r => r.method === method),
  };
}

/**
 * 照会话协议回应的替身实例，不起 app：replies 覆盖各方法的回应，缺省握手成功、没有后台任务、建的会话是 s1、订上时快照是空的、
 * 其余请求回空对象。requests 收下客户端发来的请求（按连接先后排在一起），push 向现有的连接推一帧，drop 从实例那边断开它们；
 * connects 是连上过几次，live 是现有几条连接
 */
export function scriptedInstance(
  replies: Record<string, Reply> = {},
  language: () => Language | undefined = () => SOURCE_LANGUAGE,
) {
  const handlers: Record<string, Reply> = {
    initialize: () => ({ protocolVersion: SESSION_PROTOCOL_VERSION }),
    'background/list': () => ({ tasks: [] }),
    'session/create': () => ({ session: { id: 's1' } }),
    'session/subscribe': () => ({ epoch: 'e1', seq: 0, items: [], approvals: [] }),
    ...replies,
  };
  const { requests, respond, called } = requestLog(method => handlers[method] ?? (() => ({})));
  const open = new Set<{ frame(frame: Record<string, unknown>): void; close(): void }>();
  let connects = 0;
  const endpoint: Endpoint = {
    address: 'http://127.0.0.1:3000/',
    async connect({ onFrame, onClose }) {
      connects++;
      let live = true;
      const conn = {
        frame: (frame: Record<string, unknown>) => {
          if (live) onFrame(JSON.stringify({ jsonrpc: '2.0', ...frame }));
        },
        close: () => {
          if (!live) return;
          live = false;
          open.delete(conn);
          onClose();
        },
      };
      open.add(conn);
      return {
        send: raw => {
          if (live) void respond(raw, conn.frame);
        },
        close: conn.close,
      };
    },
    language: async () => language(),
  };
  return {
    endpoint,
    requests,
    called,
    methods: () => requests.map(r => r.method).filter(method => method !== 'presence/update'),
    push: (method: string, params: unknown) => {
      for (const conn of open) conn.frame({ method, params });
    },
    drop: () => {
      for (const conn of [...open]) conn.close();
    },
    connects: () => connects,
    live: () => open.size,
  };
}

export const said = (itemId: string, text: string): TimelineItem => ({
  kind: 'agent-message',
  itemId,
  turnId: 't1',
  at: 0,
  text,
  attachments: [],
});

export const call = (fields: Partial<ToolCallItem> = {}): ToolCallItem => ({
  kind: 'tool-call',
  itemId: 'c1',
  turnId: 't1',
  at: 0,
  name: 'zz_tool',
  args: {},
  status: 'completed',
  ...fields,
});

export const TERMINAL_ENV = { PATH: '/zz/bin', ZZ_KEY: '<占位>' };

/**
 * 起终端客户端（假 TTY），等第一帧画出：find 交出要连的实例。用完 exit（Ctrl+C）
 */
export async function terminalOn(
  find: () => Promise<Endpoint>,
  { rows = 40, columns = 100, displayName = 'Aalis' } = {},
) {
  const tty = fakeTerminal(rows, columns);
  const exited = runTerminal({
    input: tty.input,
    output: tty.output,
    error() {},
    displayName,
    data: '/<数据目录>',
    env: TERMINAL_ENV,
    find,
  });
  await vi.waitFor(() => expect(tty.writes.join('')).toContain(FRAME_SPLIT));

  /** 最后一帧原样（带颜色码），按行 */
  const rawLines = () => {
    const all = tty.writes.join('');
    return all.slice(all.lastIndexOf(FRAME_SPLIT)).split('\n');
  };
  /** 最后一帧去掉控制序列，按行 */
  const lines = () => rawLines().map(line => line.replace(ANSI_RE, '').trimEnd());
  const frame = () => lines().join('\n');
  /** 按一个键 */
  const key = async (name: string, modifiers: { ctrl?: boolean } = {}) => {
    tty.input.emit('keypress', '', { name, ...modifiers });
    await settle();
  };
  /** 打一段字（不回车） */
  const type = async (text: string) => {
    for (const ch of text) tty.input.emit('keypress', ch, { name: ch, sequence: ch });
    await settle();
  };
  /** 打一行字再回车 */
  const say = async (text: string) => {
    await type(text);
    tty.input.emit('keypress', '\r', { name: 'return' });
    await settle();
  };
  const ctrl = (name: string) => key(name, { ctrl: true });
  /** 等帧里出现 text */
  const shown = (text: string) => vi.waitFor(() => expect(frame()).toContain(text));
  /** Ctrl+C 退出，交回退出码 */
  const exit = async () => {
    tty.input.emit('keypress', '', { name: 'c', ctrl: true });
    return exited;
  };
  return { tty, exited, rawLines, lines, frame, key, type, say, ctrl, shown, exit };
}

/**
 * 起终端客户端，接到内存里的实例上，等第一帧画出。在实例的插件都装好之后调；用完 exit（Ctrl+C）。surface 是终端接入的审批面
 */
export async function openTerminal(
  app: App,
  { rows, columns, language }: { rows?: number; columns?: number; language?: () => Language | undefined },
) {
  const surface = await webuiSurface(app);
  const instance = memoryInstance(app, surface, language);
  const term = await terminalOn(async () => instance.endpoint, { rows, columns });
  return { ...term, surface, instance };
}
