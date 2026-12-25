import { describe, expect, it } from 'vitest';
import type { Approval, ApprovalSettlement } from '../../packages/api-approval/src/index.js';
import type { SessionPlace } from '../../packages/api-session-manager/src/index.js';
import {
  type ApprovalSchema,
  type ApprovalSettlementSchema,
  type BackgroundTask,
  type BackgroundTaskSchema,
  ErrorFrameSchema,
  InitializeParamsSchema,
  NotificationFrameSchema,
  RequestFrameSchema,
  ResultFrameSchema,
  SESSION_PROTOCOL_VERSION,
  type SessionItem,
  type SessionMethod,
  type SessionMethodParams,
  type SessionMethodResult,
  type SessionNotification,
  type SessionNotificationParams,
  type SessionSummary,
  type SettingLayer,
  type SettingRow,
  sessionMethods,
  sessionNotifications,
  type WorkspaceGroup,
} from '../../packages/api-session-protocol/src/index.js';
import type { SessionSettingsLayer, SessionSource } from '../../packages/api-session-settings/src/index.js';
import type { BackgroundTask as RegisteredTask } from '../../packages/api-tools/src/index.js';
import { defineTexts } from '../../packages/schema-i18n/src/index.js';

// ════════════════════════════════════════════════════════════
// 会话协议的 schema 往返：每种帧、每个方法的参数与结果、每种通知与条目，合法样例经 JSON 往返后原样通过，
// 非法样例被拒。样例表按方法与通知名列全，协议加了方法而样例没跟上时，类型检查与「样例齐全」一条都会失败。
// 服务端交出的文字字段是产出方形状，也收文字对象（发出前按连接的读者渲染成字符串）。
// ════════════════════════════════════════════════════════════

const t = defineTexts({ ns: 'test/session-protocol-schema', language: 'zh-CN', source: { hi: '你好' } as const });

const summary: SessionSummary = {
  id: 'onebot:10000:group:20001',
  title: '读书会',
  childCount: 1,
  kind: 'room',
  section: 'rooms',
  platform: 'onebot',
  instance: '@aalis/plugin-adapter-onebot:a',
  account: '10000',
  chat: { type: 'group', multiParty: true },
  place: { key: 'onebot:group:20001', kind: 'window', name: '读书会' },
  createdAt: 1,
  updatedAt: 2,
  lastReplyAt: 2,
  running: false,
  error: false,
  interrupted: false,
  unread: false,
  archived: false,
  background: 1,
};

/** 子会话：各级父会话、子树合计的 token、最近一轮与出错的原因 */
const child: SessionSummary = {
  ...summary,
  id: 'onebot:10000:group:20001/task-1',
  title: '查资料',
  parentId: 'onebot:10000:group:20001',
  childCount: 0,
  kind: 'task',
  error: true,
  background: 0,
  tokens: { input: 1200, output: 80 },
  lastTurn: { outcome: 'error', endedAt: 3 },
  reason: '模型调用失败',
  ancestors: [{ id: 'onebot:10000:group:20001', title: '读书会' }],
};

/** 转到后台的命令：结束后带退出码 */
const task: BackgroundTask = {
  id: 'bg_1',
  sessionId: 'session-1',
  kind: 'tool-call',
  label: 'exec',
  call: { tool: 'exec', turnId: 't1', callId: 'c1' },
  status: 'failed',
  startedAt: 1,
  endedAt: 9,
  lastLine: 'npm ERR! missing script',
  lastOutputAt: 8,
  exitCode: 1,
  display: { kind: 'command', command: 'npm run dev', cwd: 'workspace:/app' },
};

const approval: Approval = {
  id: 'ap-1',
  sessionId: 'session-1',
  turnId: 't1',
  callId: 'c1',
  approver: 'owner',
  reason: '<原因>',
  tool: 'file_edit',
  facts: { diff: { path: 'workspace:/a.txt', patch: '-旧\n+新' }, params: {} },
  options: ['approve', 'deny'],
  contentHash: 'f'.repeat(64),
  expiresAt: 300_000,
  state: 'pending',
};

/** 工作区的各组：默认工作区在前，没有登记的目录；项目工作区带登记的目录；两组都带主目录与附加目录 */
const workspaces: WorkspaceGroup[] = [
  { key: 'workspace:default', name: '默认工作区', sessions: 3, dirs: { home: '/zz/workspace', extra: ['/zz/notes'] } },
  { key: 'workspace:w1', name: 'proj', root: '/zz/proj', sessions: 0, dirs: { home: '/zz/proj', extra: [] } },
];

const ALL = ['owner', 'room', 'task'] as const;
/** 行上的字段原样带 session 声明；模型没设时带此刻实际在用的那一个 */
const settingRows: SessionMethodResult<'session/config/get'> = {
  items: [
    {
      plugin: '@aalis/plugin-agent',
      key: 'llm',
      field: {
        type: 'llm-ref',
        label: '模型',
        session: { appliesTo: ALL, prominence: 'composer', preference: 'llm', unset: '跟随服务偏好', minLevel: 1 },
      },
      prominence: 'composer',
      actual: { value: { provider: 'zz-llm', model: 'zz-chat' }, label: 'zz-chat' },
    },
    {
      plugin: '@aalis/plugin-persona',
      key: 'persona',
      field: {
        type: 'select',
        label: '人设',
        dynamicOptions: 'persona',
        allowCustom: true,
        default: 'default',
        session: { appliesTo: ALL, prominence: 'common', minLevel: 1 },
      },
      prominence: 'common',
      value: 'aalis',
      effective: 'aalis',
      source: 'session',
    },
    {
      plugin: '@aalis/plugin-tools',
      key: 'enabledToolGroups',
      field: {
        type: 'multiselect',
        label: '工具分组',
        default: [],
        session: { appliesTo: ALL, prominence: 'common' },
      },
      prominence: 'common',
      effective: ['*'],
      source: 'platform',
    },
  ],
};
const [modelRow, personaRow] = settingRows.items;
const { session: _declared, ...undeclaredField } = personaRow.field;

type Pair<T> = { valid: T; invalid: unknown };
type MethodSamples = {
  [M in SessionMethod]: { params: Pair<SessionMethodParams<M>>; result: Pair<SessionMethodResult<M>> };
};

const methodSamples: MethodSamples = {
  initialize: {
    params: {
      valid: { protocolVersion: SESSION_PROTOCOL_VERSION, client: { name: 'webui', version: '0.1.0' } },
      invalid: { protocolVersion: 'v1', client: { name: 'webui', version: '0.1.0' } },
    },
    result: {
      valid: {
        protocolVersion: SESSION_PROTOCOL_VERSION,
        experimental: true,
        server: { name: '@aalis/plugin-session-server' },
        identity: { platform: 'webui', userId: 'console' },
        surface: 'webui',
        features: { send: true, rewind: false, compress: true, settings: true, workspaces: true, changes: false },
      },
      invalid: {
        protocolVersion: SESSION_PROTOCOL_VERSION,
        experimental: true,
        server: { name: '@aalis/plugin-session-server' },
        identity: { platform: 'webui', userId: 'console' },
        surface: 'webui',
        features: { send: true, rewind: false, compress: true, settings: true },
      },
    },
  },
  'sessions/list': {
    params: {
      valid: {
        section: 'rooms',
        instance: '@aalis/plugin-adapter-onebot:a',
        archived: true,
        query: '读书',
        from: 1_000,
        to: 2_000,
        cursor: '50',
        limit: 50,
      },
      // 一组房间按实例取，还没有实例的那组按平台取，两者不同时给
      invalid: { instance: '@aalis/plugin-adapter-onebot:a', platform: 'onebot' },
    },
    result: {
      valid: {
        sessions: [summary],
        nextCursor: '50',
        groups: [
          {
            platform: 'onebot',
            instance: '@aalis/plugin-adapter-onebot:a',
            label: 'OneBot 适配器（a）',
            rooms: 1,
            accounts: 1,
          },
          { platform: 'telegram', label: 'telegram', rooms: 2, accounts: 1 },
        ],
        workspaces,
        dates: [
          { span: 'today', from: 3_000 },
          { span: 'last30', from: 1_000, to: 2_000 },
          { span: 'month', month: 3, from: 500, to: 900 },
          { span: 'year', year: 2025, from: 0, to: 400, months: [{ month: 12, from: 300, to: 400 }] },
        ],
      },
      invalid: { sessions: [{ ...summary, running: 'yes' }], groups: [], workspaces },
    },
  },
  'sessions/watch': {
    params: { valid: {}, invalid: null },
    result: { valid: {}, invalid: null },
  },
  'session/create': {
    params: { valid: { name: '新会话', workspace: 'workspace:w1' }, invalid: { name: '' } },
    result: { valid: { session: { ...summary, id: 'session-2' } }, invalid: { session: { id: 'session-2' } } },
  },
  'workspace/add': {
    params: { valid: { path: '~/code/proj' }, invalid: { root: '/zz/proj' } },
    result: {
      valid: { workspace: workspaces[1] },
      invalid: { workspace: { ...workspaces[1], sessions: -1 } },
    },
  },
  'workspace/remove': {
    params: { valid: { key: 'workspace:w1' }, invalid: { id: 'w1' } },
    result: { valid: {}, invalid: null },
  },
  'dirs/list': {
    params: { valid: { path: '/zz' }, invalid: { path: 1 } },
    result: {
      valid: { path: '/zz', parent: '/', dirs: ['code', 'notes'] },
      // 只有子文件夹的名字
      invalid: { path: '/zz', dirs: [{ name: 'code' }] },
    },
  },
  'workspace/dirs/add': {
    params: { valid: { key: 'workspace:w1', path: '~/notes' }, invalid: { key: 'workspace:w1' } },
    result: { valid: {}, invalid: null },
  },
  'workspace/dirs/remove': {
    params: {
      valid: { key: 'workspace:default', path: '/zz/notes' },
      invalid: { sessionId: 'session-1', path: '/zz/notes' },
    },
    result: { valid: {}, invalid: null },
  },
  'session/rename': {
    params: { valid: { sessionId: 'session-1', title: '周报' }, invalid: { sessionId: 'session-1', title: '' } },
    result: { valid: {}, invalid: null },
  },
  'session/archive': {
    params: { valid: { sessionId: 'session-1' }, invalid: {} },
    result: { valid: {}, invalid: [] },
  },
  'session/unarchive': {
    params: { valid: { sessionId: 'session-1' }, invalid: { sessionId: 7 } },
    result: { valid: {}, invalid: null },
  },
  'session/delete': {
    params: { valid: { sessionId: 'session-1' }, invalid: { sessionId: 1 } },
    result: { valid: {}, invalid: 'ok' },
  },
  'session/batch': {
    params: {
      valid: { op: 'archive', ids: ['session-1', 'session-2'] },
      invalid: { op: 'rename', ids: ['session-1'] },
    },
    result: {
      valid: { failed: [{ sessionId: 'session-3', message: '会话不存在' }] },
      invalid: { failed: [{ sessionId: 'session-3' }] },
    },
  },
  'sessions/holdings': {
    params: { valid: { sessionIds: ['session-1', 'session-2'] }, invalid: { sessionIds: [] } },
    result: {
      valid: { children: 2, items: [{ label: '后台任务', count: 1 }] },
      invalid: { children: 0, items: [{ label: '后台任务', count: 0 }] },
    },
  },
  'session/config/get': {
    params: { valid: { sessionId: 'session-1' }, invalid: { id: 'session-1' } },
    result: {
      valid: settingRows,
      // 字段要带 session 声明；来源只取层名与 default
      invalid: { items: [{ ...personaRow, field: undeclaredField }] },
    },
  },
  'session/config/update': {
    params: {
      valid: { sessionId: 'session-1', plugin: '@aalis/plugin-persona', key: 'persona', value: null },
      // 一次写一项，不收整块的 patch；value 不能不给
      invalid: { sessionId: 'session-1', plugin: '@aalis/plugin-persona', key: 'persona' },
    },
    result: {
      valid: { ...settingRows, unsaved: '已在运行态生效，但未写入配置文件' },
      invalid: { items: [{ ...modelRow, source: 'defaults' }] },
    },
  },
  'session/config/layers': {
    params: { valid: {}, invalid: null },
    result: {
      valid: {
        layers: [
          { layer: { scope: 'global' } },
          { layer: { scope: 'platform', platform: 'onebot' } },
          { layer: { scope: 'platformType', platform: 'onebot', type: 'group' } },
          { layer: { scope: 'place', key: 'workspace:default' }, label: '默认工作区' },
        ],
        order: [
          { name: 'global', label: '全局（插件配置）' },
          { name: 'platform', label: '平台档' },
        ],
      },
      // 层带在 layer 里，层表随回包给出
      invalid: { layers: [{ scope: 'global' }], order: [] },
    },
  },
  'session/config/layer/get': {
    params: {
      valid: { layer: { scope: 'place', key: 'onebot:group:20001' } },
      invalid: { layer: { scope: 'place', key: '' } },
    },
    result: { valid: settingRows, invalid: { items: [{ ...modelRow, prominence: 'pinned' }] } },
  },
  'session/config/layer/update': {
    params: {
      valid: {
        layer: { scope: 'platformType', platform: 'onebot', type: 'private' },
        plugin: '@aalis/plugin-persona',
        key: 'persona',
        value: 'aalis',
      },
      // 没有单独的类型档：要对所有群生效按平台分别设在平台类型档
      invalid: {
        layer: { scope: 'type', type: 'group' },
        plugin: '@aalis/plugin-persona',
        key: 'persona',
        value: 'aalis',
      },
    },
    result: { valid: settingRows, invalid: { items: [{ ...modelRow, plugin: undefined }] } },
  },
  'session/config/overrides': {
    params: { valid: { plugin: '@aalis/plugin-agent' }, invalid: {} },
    result: {
      valid: {
        items: [
          {
            key: 'maxToolIterations',
            entries: [
              { target: { layer: { scope: 'platformType', platform: 'onebot', type: 'group' } }, value: 15 },
              { target: { sessionId: 'session-1', title: '会话' }, value: 40 },
              {
                target: { sessionId: 'task-1', title: '子会话', parent: { sessionId: 'session-1', title: '会话' } },
                value: 5,
              },
            ],
          },
        ],
      },
      invalid: { items: [{ key: 'maxToolIterations', entries: [{ target: { sessionId: 'task-1' }, value: 5 }] }] },
    },
  },
  'session/markSeen': {
    params: { valid: { sessionId: 'session-1' }, invalid: { sessionId: null } },
    result: { valid: {}, invalid: undefined },
  },
  'session/subscribe': {
    params: { valid: { sessionId: 'session-1' }, invalid: {} },
    result: {
      valid: {
        epoch: 'e1',
        seq: 3,
        session: summary,
        items: [
          {
            kind: 'agent-message',
            itemId: 'i1',
            turnId: 't1',
            at: 1,
            text: '正在写',
            attachments: [],
          },
        ],
        approvals: [approval],
        streaming: ['i1'],
        before: 'c1',
      },
      invalid: {
        epoch: 'e1',
        seq: 3,
        session: summary,
        items: [],
        approvals: [{ ...approval, state: 'waiting' }],
        streaming: [],
      },
    },
  },
  'session/unsubscribe': {
    params: { valid: { sessionId: 'session-1' }, invalid: { sessionId: ['session-1'] } },
    result: { valid: {}, invalid: 0 },
  },
  'session/history': {
    params: {
      valid: { sessionId: 'session-1', before: 'c1', limit: 20 },
      invalid: { sessionId: 'session-1', limit: -1 },
    },
    result: {
      valid: { items: [{ kind: 'reasoning', itemId: 'i2', at: 1, text: '想一想' }], before: 'c0' },
      invalid: { items: [{ kind: 'thought', itemId: 'i2', at: 1, text: '想一想' }] },
    },
  },
  'turn/send': {
    params: {
      valid: {
        sessionId: 'session-1',
        content: '',
        attachments: [{ data: 'data:image/png;base64,AAAA', name: 'a.png' }],
      },
      invalid: { sessionId: 'session-1', content: '' },
    },
    result: { valid: {}, invalid: null },
  },
  'turn/continue': {
    params: { valid: { sessionId: 'session-1' }, invalid: {} },
    result: { valid: {}, invalid: null },
  },
  'turn/resume': {
    params: { valid: { sessionId: 'session-1' }, invalid: {} },
    result: { valid: {}, invalid: null },
  },
  'turn/abort': {
    params: { valid: { sessionId: 'session-1', turnId: 't1' }, invalid: { turnId: 't1' } },
    result: { valid: {}, invalid: null },
  },
  'session/compress': {
    params: { valid: { sessionId: 'session-1' }, invalid: {} },
    result: { valid: {}, invalid: null },
  },
  'turn/rewind': {
    params: {
      valid: { sessionId: 'session-1', turnId: 't1', scope: 'chat' },
      invalid: { sessionId: 'session-1', turnId: 't1', scope: 'files' },
    },
    result: {
      valid: {
        ok: true,
        restored: ['/w/a.txt'],
        deleted: [],
        errors: [],
        conflicts: ['/w/b.txt'],
        deletedMessages: 2,
        prompt: '把配置改回去',
      },
      invalid: { ok: true, restored: [], deleted: [], errors: [], deletedMessages: 0 },
    },
  },
  'turn/rewind/preview': {
    params: { valid: { sessionId: 's1', turnId: 't1', scope: 'chat' }, invalid: { sessionId: 's1' } },
    result: {
      valid: { revision: 'r1', turnIds: ['t1'], messageCount: 2, fileCount: 0, complete: true },
      invalid: { revision: 'r1', turnIds: ['t1'], messageCount: -2, fileCount: 0, complete: true },
    },
  },
  'turn/rewind/undo': {
    params: { valid: { sessionId: 'session-1', turnId: 't1' }, invalid: { sessionId: 'session-1' } },
    result: {
      valid: {
        ok: false,
        restored: [],
        deleted: [],
        errors: [{ path: '', reason: '先撤销「改标题」那一轮的回滚' }],
        conflicts: [],
        blockedBy: { turnId: 't0', first: 'undo' },
        deletedMessages: 0,
      },
      invalid: { ok: true, restored: [], deleted: [], errors: [], conflicts: [] },
    },
  },
  'plan/clear': {
    params: { valid: { sessionId: 'session-1' }, invalid: {} },
    result: { valid: {}, invalid: null },
  },
  'commands/list': {
    params: { valid: { sessionId: 'session-1' }, invalid: {} },
    result: {
      valid: { prefix: '/', commands: [{ name: 'memory clear', summary: '清空当前会话记忆' }] },
      invalid: { prefix: '/', commands: [{ name: 'memory clear' }] },
    },
  },
  'changes/list': {
    params: { valid: { sessionId: 'session-1' }, invalid: {} },
    result: {
      valid: {
        files: [
          { path: '/w/a.txt', status: 'modified' },
          { path: '/w/b.txt', status: 'renamed', from: '/w/c.txt' },
        ],
      },
      invalid: { files: [{ path: '/w/a.txt', status: 'changed' }] },
    },
  },
  'changes/file': {
    params: { valid: { sessionId: 'session-1', path: '/w/a.txt' }, invalid: { sessionId: 'session-1' } },
    result: {
      valid: { kind: 'text', hunks: [{ oldStart: 1, newStart: 1, lines: [{ op: 'added', text: 'x' }] }] },
      invalid: { kind: 'unavailable' },
    },
  },
  'presence/update': {
    params: { valid: { active: true }, invalid: { active: 'yes' } },
    result: { valid: {}, invalid: null },
  },
  'approval/respond': {
    params: {
      valid: { approvalId: 'ap-1', decision: 'deny', contentHash: 'f'.repeat(64), note: '先别动这个文件' },
      invalid: { approvalId: 'ap-1', decision: 'always', contentHash: 'f'.repeat(64) },
    },
    result: { valid: {}, invalid: null },
  },
  'background/list': {
    params: { valid: {}, invalid: null },
    result: {
      valid: { tasks: [task, { ...task, id: 'bg_2', status: 'running', endedAt: undefined, reason: undefined }] },
      invalid: { tasks: [{ ...task, status: 'killed' }] },
    },
  },
  'background/watch': {
    params: { valid: {}, invalid: null },
    result: { valid: {}, invalid: null },
  },
  'background/output': {
    params: { valid: { taskId: 'bg_1', after: 120 }, invalid: { taskId: 'bg_1', after: -1 } },
    result: {
      valid: { text: 'ready on http://localhost:5173\n', end: 4096, truncated: true },
      invalid: { text: '', end: 1.5, truncated: false },
    },
  },
  'background/stop': {
    params: { valid: { taskId: 'bg_1' }, invalid: { id: 'bg_1' } },
    result: { valid: {}, invalid: null },
  },
  'background/stopAll': {
    params: { valid: { sessionId: 'session-1' }, invalid: { taskId: 'bg_1' } },
    result: { valid: {}, invalid: null },
  },
  'background/move': {
    params: { valid: { sessionId: 'session-1', itemId: 'c1' }, invalid: { sessionId: 'session-1', callId: 'c1' } },
    result: { valid: {}, invalid: null },
  },
};

/** 每种条目一个合法样例 */
const items: SessionItem[] = [
  {
    kind: 'user-message',
    itemId: 'u1',
    turnId: 't1',
    entry: 'opened',
    at: 1,
    text: '帮我看看',
    attachments: [
      { kind: 'image', src: '/api/media?uri=data%3A%2Fa.png', description: '一只猫', descriptionReused: true },
      // 存档只记了文件名的上传：没有可下载的来源
      { kind: 'file', name: 'notes.txt' },
    ],
    speaker: { platform: 'onebot', userId: '30001', nickname: '小明', owner: false },
  },
  {
    kind: 'agent-message',
    itemId: 'a1',
    turnId: 't1',
    at: 2,
    text: '',
    attachments: [{ kind: 'file', src: 'h-opaque', name: 'report.pdf' }],
    model: { provider: '@aalis/plugin-llm-openai:main', model: 'gpt-4o' },
    undelivered: { reason: '静默' },
  },
  { kind: 'agent-message', itemId: 'a2', turnId: 't1', at: 2, text: '{"message":', attachments: [], pending: true },
  { kind: 'reasoning', itemId: 'r1', turnId: 't1', at: 3, text: '先读文件' },
  { kind: 'reasoning', itemId: 'r2', turnId: 't1', at: 3, text: '再想想', durationMs: 2500, tokens: 120 },
  {
    kind: 'tool-call',
    itemId: 'c1',
    turnId: 't1',
    at: 4,
    name: 'exec',
    args: { command: 'ls' },
    status: 'completed',
    output: 'a.txt\n',
    result: '{"exitCode":0}',
    durationMs: 12,
    display: { kind: 'command', command: 'ls', cwd: 'workspace:/', exitCode: 0 },
    approvalId: 'ap-1',
    settlement: {
      state: 'approved',
      source: 'answer',
      at: 5,
      by: { platform: 'onebot', userId: '30001', owner: false },
    },
  },
  {
    kind: 'tool-call',
    itemId: 'c2',
    turnId: 't1',
    at: 4,
    name: 'file_edit',
    args: { path: 'workspace:/a.txt', oldText: '旧', newText: '新' },
    status: 'denied',
    display: {
      kind: 'file-change',
      path: 'workspace:/a.txt',
      hunks: [
        {
          lines: [
            { op: 'removed', text: '旧' },
            { op: 'added', text: '新' },
          ],
        },
      ],
    },
    approvalId: 'ap-2',
    settlement: { state: 'expired', source: 'absent', at: 6 },
  },
  // 在前台跑、可以转到后台的调用
  {
    kind: 'tool-call',
    itemId: 'c8',
    turnId: 't1',
    at: 4,
    name: 'exec',
    args: { command: 'npm run dev' },
    status: 'running',
    canBackground: true,
  },
  // 改文件的调用结束后：差异带两侧的起始行号
  {
    kind: 'tool-call',
    itemId: 'c6',
    turnId: 't1',
    at: 4,
    name: 'file_edit',
    args: { path: 'workspace:/a.txt', oldText: '前\n旧', newText: '前\n新' },
    status: 'completed',
    result: '{"editedLines":{"start":3,"count":2}}',
    display: {
      kind: 'file-change',
      path: 'workspace:/a.txt',
      hunks: [
        {
          oldStart: 3,
          newStart: 3,
          lines: [
            { op: 'context', text: '前' },
            { op: 'removed', text: '旧' },
            { op: 'added', text: '新' },
          ],
        },
      ],
    },
  },
  // 模型还在生成参数：只有工具名
  { kind: 'tool-call', itemId: 'c3', turnId: 't1', at: 4, name: 'exec', args: {}, status: 'generating' },
  { kind: 'tool-call', itemId: 'c4', turnId: 't1', at: 4, name: 'exec', args: {}, status: 'queued', batch: 'b1' },
  // 回合停下时还没结束
  { kind: 'tool-call', itemId: 'c4', turnId: 't1', at: 4, name: 'exec', args: {}, status: 'aborted' },
  // 转到了后台：结果是转后台时回给模型的那段，状态看后台任务
  {
    kind: 'tool-call',
    itemId: 'c5',
    turnId: 't1',
    at: 4,
    name: 'exec',
    args: { command: 'npm run dev', runInBackground: true },
    status: 'completed',
    result: '{"taskId":"bg_1","status":"running"}',
    taskId: 'bg_1',
  },
  {
    kind: 'notice',
    itemId: 'n1',
    turnId: 't1',
    at: 5,
    topic: 'tool-limit',
    text: '工具调用达到上限',
    attachments: [],
    canContinue: true,
  },
  { kind: 'plan', itemId: 'p1', at: 6, entries: [{ id: 1, title: '读文件', status: 'in-progress' }] },
  {
    kind: 'usage',
    itemId: 'g1',
    turnId: 't1',
    at: 7,
    contextWindow: 128000,
    maxTokens: 8000,
    tokenBudget: 120000,
    used: 3000,
    usageRatio: 0.025,
    parts: [
      { label: '历史消息', tokens: 2900 },
      { label: '其余系统提示', tokens: 40, injectors: { '@aalis/plugin-skills/skills-discovery': 40 } },
    ],
    compressAt: 0.7,
  },
  { kind: 'turn', itemId: 'turn:t1', turnId: 't1', at: 8, source: 'scheduler', outcome: 'replied' },
  {
    kind: 'queue',
    itemId: 'queue',
    at: 9,
    entries: [{ speaker: { platform: 'webui', userId: 'console', owner: true }, text: '再看看', attachments: 1 }],
  },
  {
    kind: 'rewind',
    itemId: 'rewind',
    at: 10,
    turns: [
      { turnId: 't2', files: false, chat: true, undo: false },
      { turnId: 't1', files: true, chat: true, undo: true },
    ],
  },
];

/** 每种条目一个非法样例：种类不认识、缺必填字段、取值越界 */
const invalidItems: unknown[] = [
  { kind: 'user-message', itemId: 'u1', at: 1, text: 'x', attachments: [] },
  { kind: 'agent-message', itemId: 'a1', at: 2, text: 'x', attachments: [{ kind: 'pdf', src: 'h' }] },
  { kind: 'agent-message', itemId: 'a2', at: 2, text: 'x', attachments: [], pending: false },
  { kind: 'reasoning', itemId: 'r1', at: 3 },
  { kind: 'reasoning', itemId: 'r2', at: 3, text: '想', durationMs: '2500' },
  { kind: 'reasoning', itemId: 'r3', at: 3, text: '想', tokens: '120' },
  { kind: 'tool-call', itemId: 'c1', at: 4, name: 'exec', args: {}, status: 'pending' },
  { kind: 'tool-call', itemId: 'c1', at: 4, name: 'exec', args: {}, status: 'running', canBackground: false },
  {
    kind: 'tool-call',
    itemId: 'c2',
    at: 4,
    name: 'exec',
    args: {},
    status: 'completed',
    display: { kind: 'diff', path: 'a' },
  },
  {
    kind: 'tool-call',
    itemId: 'c4',
    at: 4,
    name: 'exec',
    args: {},
    status: 'failed',
    display: { kind: 'command', command: 'ls', exitCode: '3' },
  },
  {
    kind: 'tool-call',
    itemId: 'c5',
    at: 4,
    name: 'file_edit',
    args: {},
    status: 'completed',
    display: { kind: 'file-change', path: 'a', hunks: [{ lines: [{ op: 'moved', text: 'x' }] }] },
  },
  {
    kind: 'tool-call',
    itemId: 'c6',
    at: 4,
    name: 'file_edit',
    args: {},
    status: 'completed',
    display: { kind: 'file-change', path: 'a' },
  },
  {
    kind: 'tool-call',
    itemId: 'c7',
    at: 4,
    name: 'file_edit',
    args: {},
    status: 'completed',
    display: { kind: 'file-change', path: 'a', hunks: [{ oldStart: 1.5, lines: [] }] },
  },
  {
    kind: 'tool-call',
    itemId: 'c3',
    at: 4,
    name: 'exec',
    args: {},
    status: 'denied',
    settlement: { state: 'pending', source: 'owner', at: 1 },
  },
  { kind: 'notice', itemId: 'n1', at: 5, text: 'x', attachments: [] },
  { kind: 'plan', itemId: 'p1', at: 6, entries: [{ id: 1, title: 'x', status: 'done' }] },
  { kind: 'usage', itemId: 'g1', at: 7, used: 1 },
  { kind: 'turn', itemId: 'turn:t1', at: 8, outcome: 'replied' },
  {
    kind: 'user-message',
    itemId: 'u2',
    at: 1,
    text: 'x',
    attachments: [],
    speaker: { platform: 'webui', owner: true },
    entry: 'inserted',
  },
  {
    kind: 'queue',
    itemId: 'queue',
    at: 9,
    entries: [{ speaker: { platform: 'webui', owner: true }, text: 'x', attachments: -1 }],
  },
  { kind: 'rewind', itemId: 'rewind', at: 10, turns: [{ turnId: 't1', files: true, chat: false }] },
  { kind: 'diff', itemId: 'd1', at: 9 },
];

type NotificationSamples = { [N in SessionNotification]: Pair<SessionNotificationParams<N>> };

const notificationSamples: NotificationSamples = {
  'sessions/changed': {
    valid: { upserts: [summary, child], removes: ['session-9'], groups: [], workspaces },
    invalid: {
      upserts: [{ ...child, ancestors: [{ id: 'onebot:10000:group:20001' }] }],
      removes: [],
      groups: [],
      workspaces,
    },
  },
  'background/changed': {
    valid: { upserts: [task], removes: ['bg_0'] },
    invalid: { upserts: [{ ...task, kind: 'remote' }], removes: [] },
  },
  'session/config/changed': { valid: {}, invalid: null },
  'item/started': {
    valid: { sessionId: 'session-1', epoch: 'e1', seq: 4, item: items[3] },
    invalid: { sessionId: 'session-1', epoch: 'e1', seq: 4 },
  },
  'item/delta': {
    valid: { sessionId: 'session-1', epoch: 'e1', seq: 5, itemId: 'c1', text: 'b.txt\n' },
    invalid: { sessionId: 'session-1', epoch: 'e1', seq: 5.5, itemId: 'c1', text: 'b' },
  },
  'item/completed': {
    valid: { sessionId: 'session-1', epoch: 'e1', seq: 6, item: items[1] },
    invalid: { sessionId: 'session-1', epoch: 1, seq: 6, item: items[1] },
  },
  'session/resync': {
    valid: { sessionId: 'session-1', epoch: 'e1', seq: 7 },
    invalid: { sessionId: 'session-1', epoch: 'e1' },
  },
  'approval/requested': {
    valid: { approval },
    invalid: { approval: { ...approval, options: ['approve', 'always'] } },
  },
  'approval/settled': {
    valid: { approvalId: 'ap-1', state: 'expired', source: 'absent', at: 9 },
    // 结算推送的状态只有四种结局，不会是 pending
    invalid: { approvalId: 'ap-1', state: 'pending', source: 'absent', at: 9 },
  },
  'features/changed': {
    valid: {
      features: { send: true, rewind: true, compress: false, settings: false, workspaces: false, changes: true },
    },
    invalid: { features: { send: true, rewind: true, compress: false, settings: false, workspaces: false } },
  },
};

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
/** 协议里的审批对象与 api-approval 的 Approval 是同一个形状（类型检查守） */
const approvalInSync: Same<ReturnType<(typeof ApprovalSchema)['parse']>, Approval> = true;
/** 结算推送与工具卡上的结算与 api-approval 的 ApprovalSettlement 对应：应答人写成说话人（带 owner），其余同形（类型检查守） */
type ProtocolSettlement = ReturnType<(typeof ApprovalSettlementSchema)['parse']>;
const settledInSync: Same<Omit<ProtocolSettlement, 'by'>, Omit<ApprovalSettlement, 'by'>> = true;
type ProtocolTask = ReturnType<(typeof BackgroundTaskSchema)['parse']>;
/** 后台任务的种类与状态取 api-tools 登记表的同一组值（类型检查守） */
const taskKindInSync: Same<ProtocolTask['kind'], RegisteredTask['kind']> = true;
const taskStatusInSync: Same<ProtocolTask['status'], RegisteredTask['status']> = true;
/**
 * 按层读写的层与 api-session-settings 的 SessionSettingsLayer 同形，行的来源与 SessionSource 同一组值，摘要里场所的类别与
 * SessionPlace 同一组值（类型检查守）
 */
const layerInSync: Same<SettingLayer, SessionSettingsLayer> = true;
const sourceInSync: Same<NonNullable<SettingRow['source']>, SessionSource> = true;
const placeKindInSync: Same<NonNullable<SessionSummary['place']>['kind'], SessionPlace['kind']> = true;

/** 经 JSON 往返后用 schema 解析：结果与原样例相等 */
function roundTrip(schema: { parse(value: unknown): unknown }, value: unknown): unknown {
  return schema.parse(JSON.parse(JSON.stringify(value)));
}

describe('会话协议 schema 往返', () => {
  it('审批对象与 Approval 同形，结算与 ApprovalSettlement 同形（类型检查守）', () => {
    expect(approvalInSync).toBe(true);
    expect(settledInSync).toBe(true);
  });

  it('后台任务的种类与状态与 api-tools 的登记同一组值（类型检查守）', () => {
    expect(taskKindInSync).toBe(true);
    expect(taskStatusInSync).toBe(true);
  });

  it('层与 SessionSettingsLayer 同形，来源与 SessionSource、场所的类别与 SessionPlace 同一组值（类型检查守）', () => {
    expect(layerInSync).toBe(true);
    expect(sourceInSync).toBe(true);
    expect(placeKindInSync).toBe(true);
  });

  it('摘要：不是空记录的会话带场所（键、类别、显示名），空记录没有；聊天窗口只带类型名与多方标记', () => {
    const schema = sessionMethods['session/create'].result;
    const { place: _, ...placeless } = summary;
    expect(roundTrip(schema, { session: placeless })).toEqual({ session: placeless });
    expect(schema.safeParse({ session: { ...summary, place: { ...summary.place, kind: 'room' } } }).success).toBe(
      false,
    );
    expect(schema.safeParse({ session: { ...summary, chat: { type: 'group' } } }).success).toBe(false);
    const { chat: __, ...local } = summary;
    const own = { ...local, place: { key: 'workspace:default', kind: 'workspace', name: '默认工作区' } };
    expect(roundTrip(schema, { session: own })).toEqual({ session: own });
  });

  it('摘要必带 interrupted（最近一轮被打断、现在没在跑）；被打断时 reason 是那一轮的原因', () => {
    const schema = sessionMethods['session/create'].result;
    const cut = {
      ...child,
      error: false,
      interrupted: true,
      lastTurn: { outcome: 'interrupted', endedAt: 3 },
      reason: '断网',
    };
    expect(roundTrip(schema, { session: cut })).toEqual({ session: cut });
    const { interrupted: _, ...unknown } = summary;
    expect(schema.safeParse({ session: unknown }).success).toBe(false);
  });

  it('session/create：workspace 建在那个工作区里，与 parentId 不同时给（子会话随根会话）', () => {
    const create = sessionMethods['session/create'].params;
    expect(create.safeParse({ workspace: 'workspace:w1' }).success).toBe(true);
    expect(create.safeParse({ parentId: 'session-1' }).success).toBe(true);
    expect(create.safeParse({ workspace: 'workspace:w1', parentId: 'session-1' }).success).toBe(false);
  });

  it('sessions/holdings：给会话（至少一个）或给工作区；结果的子会话数是非负整数，各类的个数是正整数', () => {
    const { params, result } = sessionMethods['sessions/holdings'];
    expect(params.safeParse({ workspace: 'workspace:w1' }).success).toBe(true);
    expect(params.safeParse({ sessionIds: ['session-1'] }).success).toBe(true);
    expect(params.safeParse({}).success).toBe(false);
    expect(result.safeParse({ children: 0, items: [] }).success).toBe(true);
    expect(result.safeParse({ children: -1, items: [] }).success).toBe(false);
    expect(result.safeParse({ children: 1.5, items: [] }).success).toBe(false);
    expect(result.safeParse({ children: 0, items: [{ label: '后台任务', count: 1.5 }] }).success).toBe(false);
  });

  it('列表的结果与 sessions/changed 都要带工作区的各组', () => {
    expect(sessionMethods['sessions/list'].result.safeParse({ sessions: [summary], groups: [] }).success).toBe(false);
    expect(sessionNotifications['sessions/changed'].safeParse({ upserts: [], removes: [], groups: [] }).success).toBe(
      false,
    );
  });

  it('工作区的一组：登记的目录可以没有（默认工作区），会话数是非负整数', () => {
    const { workspace: schema } = sessionMethods['workspace/add'].result.shape;
    expect(roundTrip(schema, workspaces[0])).toEqual(workspaces[0]);
    expect(schema.safeParse({ ...workspaces[1], sessions: 1.5 }).success).toBe(false);
    expect(schema.safeParse({ key: 'workspace:w1', root: '/zz/proj', sessions: 0 }).success).toBe(false);
  });

  it('工作区的一组的目录：主目录与附加目录的列表，没有附加目录时是空列表；不带目录的一组（触及服务不在）照常解析，残缺的被拒', () => {
    const { workspace: schema } = sessionMethods['workspace/add'].result.shape;
    const { dirs: _, ...bare } = workspaces[0];
    expect(roundTrip(schema, workspaces[1])).toEqual(workspaces[1]);
    expect(roundTrip(schema, bare)).toEqual(bare);
    expect(schema.safeParse({ ...bare, dirs: { home: '/zz' } }).success).toBe(false);
    expect(schema.safeParse({ ...bare, dirs: { home: '/zz', extra: [1] } }).success).toBe(false);
  });

  it('已归档的日期组：今天没有 to，别的组有；年里的月不带 span；认不出的组、超出 1 到 12 的月、缺 to 的近 7 天被拒', () => {
    const { dates } = sessionMethods['sessions/list'].result.shape;
    expect(dates.safeParse([{ span: 'today', from: 1 }]).success).toBe(true);
    expect(dates.safeParse([{ span: 'week', from: 1, to: 2 }]).success).toBe(false);
    expect(dates.safeParse([{ span: 'month', month: 13, from: 1, to: 2 }]).success).toBe(false);
    expect(dates.safeParse([{ span: 'last7', from: 1 }]).success).toBe(false);
    expect(
      dates.safeParse([{ span: 'year', year: 2025, from: 1, to: 2, months: [{ month: 0, from: 1, to: 2 }] }]).success,
    ).toBe(false);
  });

  it('session/config/layer/get 的 newSession 只用于场所', () => {
    const get = sessionMethods['session/config/layer/get'].params;
    const home = { scope: 'place', key: 'workspace:default' };
    expect(get.parse({ layer: home, newSession: true })).toEqual({ layer: home, newSession: true });
    expect(get.safeParse({ layer: { scope: 'global' }, newSession: false }).success).toBe(true);
    expect(get.safeParse({ layer: { scope: 'global' }, newSession: true }).success).toBe(false);
    expect(get.safeParse({ layer: home, newSession: 'yes' }).success).toBe(false);
  });

  it('sessions/list 的 background 只取 true，不与 archived 同给', () => {
    const list = sessionMethods['sessions/list'].params;
    expect(list.safeParse({ background: true, section: 'owner' }).success).toBe(true);
    expect(list.safeParse({ background: false }).success).toBe(false);
    expect(list.safeParse({ background: true, archived: true }).success).toBe(false);
    expect(list.safeParse({ background: true, archived: false }).success).toBe(false);
  });

  it('不合格时的原因是协议写的那句：互斥的参数同给、文字与附件都空、写设置没给 value、设置项的字段不合格式', () => {
    const reasons = (
      schema: { safeParse(value: unknown): { error?: { issues: { message: string }[] } } },
      value: unknown,
    ) => schema.safeParse(value).error?.issues.map(issue => issue.message);
    const list = sessionMethods['sessions/list'].params;
    expect(reasons(list, { instance: 'i', platform: 'p' })).toEqual(['instance 与 platform 不同时给']);
    expect(reasons(list, { background: true, archived: true })).toEqual(['background 与 archived 不同时给']);
    expect(reasons(sessionMethods['session/create'].params, { parentId: 's', workspace: 'w' })).toEqual([
      'parentId 与 workspace 不同时给',
    ]);
    expect(
      reasons(sessionMethods['session/config/layer/get'].params, { layer: { scope: 'global' }, newSession: true }),
    ).toEqual(['newSession 只用于场所']);
    expect(reasons(sessionMethods['turn/send'].params, { sessionId: 's', content: ' ' })).toEqual([
      '文字与附件不能都为空',
    ]);
    expect(reasons(sessionMethods['session/config/update'].params, { sessionId: 's', plugin: 'p', key: 'k' })).toEqual([
      '要给出 value，null 即恢复',
    ]);
    const row = { plugin: 'p', key: 'k', field: { type: 'string' }, prominence: 'common' };
    expect(reasons(sessionMethods['session/config/layer/get'].result, { items: [row] })).toEqual([
      '期望带 session 声明的 schema-config 字段（带 type 与 label）',
    ]);
  });

  it('服务端交出的文字字段收文字对象：会话摘要、分组、设置项、层表、条目、批量与回滚的原因、后台任务', () => {
    const text = t('hi');
    const titled = {
      ...child,
      title: text,
      place: { ...child.place, name: text },
      reason: text,
      ancestors: [{ id: 'session-1', title: text }],
    };
    const item = (value: SessionItem) => ({ sessionId: 'session-1', epoch: 'e1', seq: 1, item: value });
    const samples: Array<[{ parse(value: unknown): unknown }, unknown]> = [
      [
        sessionNotifications['sessions/changed'],
        {
          upserts: [titled],
          removes: [],
          groups: [{ platform: 'onebot', label: text, rooms: 1, accounts: 1 }],
          workspaces: [{ key: 'workspace:default', name: text, sessions: 0 }],
        },
      ],
      [
        sessionMethods['session/config/update'].result,
        {
          items: [
            {
              ...modelRow,
              field: { ...modelRow.field, label: text, session: { ...modelRow.field.session, unset: text } },
              actual: { value: 'm', label: text },
            },
          ],
          unsaved: text,
        },
      ],
      [
        sessionMethods['session/config/layers'].result,
        {
          layers: [{ layer: { scope: 'place', key: 'onebot:group:20001' }, label: text }],
          order: [{ name: 'global', label: text }],
        },
      ],
      [
        sessionMethods['session/config/overrides'].result,
        { items: [{ key: 'k', entries: [{ target: { sessionId: 's', title: text }, value: 1 }] }] },
      ],
      [
        sessionNotifications['item/completed'],
        item({ kind: 'agent-message', itemId: 'a', at: 1, text: 'x', attachments: [], undelivered: { reason: text } }),
      ],
      [
        sessionNotifications['item/completed'],
        item({ kind: 'notice', itemId: 'n', at: 1, topic: 'compress', text, attachments: [] }),
      ],
      [
        sessionNotifications['item/completed'],
        item({
          ...(items.find(each => each.kind === 'usage') as Extract<SessionItem, { kind: 'usage' }>),
          parts: [{ label: text, tokens: 1 }],
        }),
      ],
      [sessionMethods['session/batch'].result, { failed: [{ sessionId: 'session-3', message: text }] }],
      [sessionMethods['sessions/holdings'].result, { children: 0, items: [{ label: text, count: 1 }] }],
      [
        sessionMethods['turn/rewind'].result,
        {
          ok: false,
          restored: [],
          deleted: [],
          errors: [{ path: '/w/a.txt', reason: text }],
          conflicts: [],
          deletedMessages: 0,
        },
      ],
      [sessionMethods['background/list'].result, { tasks: [{ ...task, reason: text }] }],
    ];
    for (const [schema, value] of samples) expect(roundTrip(schema, value)).toEqual(value);
  });

  it('样例表覆盖全部方法与通知', () => {
    expect(Object.keys(methodSamples).sort()).toEqual(Object.keys(sessionMethods).sort());
    expect(Object.keys(notificationSamples).sort()).toEqual(Object.keys(sessionNotifications).sort());
  });

  it('JSON-RPC 帧：请求、结果、错误、通知的合法样例往返一致，残缺的被拒', () => {
    const request = { jsonrpc: '2.0', id: 1, method: 'sessions/list', params: { section: 'owner' } };
    const bare = { jsonrpc: '2.0', id: 'a', method: 'sessions/watch' };
    const result = { jsonrpc: '2.0', id: 1, result: { sessions: [], groups: [] } };
    const error = {
      jsonrpc: '2.0',
      id: 1,
      error: { code: -32000, message: '会话不存在', data: { code: 'not-found' } },
    };
    const parseError = { jsonrpc: '2.0', id: null, error: { code: -32700, message: '不是 JSON' } };
    const notification = {
      jsonrpc: '2.0',
      method: 'sessions/changed',
      params: { upserts: [], removes: [], groups: [] },
    };

    expect(roundTrip(RequestFrameSchema, request)).toEqual(request);
    expect(roundTrip(RequestFrameSchema, bare)).toEqual(bare);
    expect(roundTrip(ResultFrameSchema, result)).toEqual(result);
    expect(roundTrip(ErrorFrameSchema, error)).toEqual(error);
    expect(roundTrip(ErrorFrameSchema, parseError)).toEqual(parseError);
    expect(roundTrip(NotificationFrameSchema, notification)).toEqual(notification);

    expect(RequestFrameSchema.safeParse({ ...request, jsonrpc: '1.0' }).success).toBe(false);
    expect(RequestFrameSchema.safeParse({ jsonrpc: '2.0', method: 'sessions/list' }).success).toBe(false);
    expect(RequestFrameSchema.safeParse({ ...request, params: ['owner'] }).success).toBe(false);
    expect(ResultFrameSchema.safeParse({ jsonrpc: '2.0', id: 1 }).success).toBe(false);
    expect(ErrorFrameSchema.safeParse({ ...error, error: { ...error.error, data: { code: 'gone' } } }).success).toBe(
      false,
    );
    expect(NotificationFrameSchema.safeParse({ jsonrpc: '2.0', params: {} }).success).toBe(false);
  });

  it('协议号没到 1.0 写成 0.x 三段；握手参数收两段与三段的写法，0.20 报的 1.0 能走到带原因的拒绝', () => {
    expect(SESSION_PROTOCOL_VERSION).toMatch(/^0\.\d+\.\d+$/);
    const params = (protocolVersion: string) => ({ protocolVersion, client: { name: 'webui', version: '0.1.0' } });
    expect(InitializeParamsSchema.safeParse(params('1.0')).success).toBe(true);
    expect(InitializeParamsSchema.safeParse(params('0.2.0')).success).toBe(true);
    expect(InitializeParamsSchema.safeParse(params('1')).success).toBe(false);
    expect(InitializeParamsSchema.safeParse(params('0.2.0.1')).success).toBe(false);
  });

  it.each(Object.keys(methodSamples) as SessionMethod[])('%s：参数与结果往返一致，非法样例被拒', method => {
    const { params, result } = methodSamples[method];
    const schema = sessionMethods[method];
    expect(roundTrip(schema.params, params.valid)).toEqual(params.valid);
    expect(schema.params.safeParse(params.invalid).success).toBe(false);
    expect(roundTrip(schema.result, result.valid)).toEqual(result.valid);
    expect(schema.result.safeParse(result.invalid).success).toBe(false);
  });

  it('changes/file 的结果是文本差异、二进制或看不了（带原因）三种之一', () => {
    const schema = sessionMethods['changes/file'].result;
    for (const valid of [
      { kind: 'text', hunks: [] },
      { kind: 'binary' },
      { kind: 'unavailable', reason: '差异太大' },
    ]) {
      expect(roundTrip(schema, valid)).toEqual(valid);
    }
    expect(schema.safeParse({ kind: 'image' }).success).toBe(false);
  });

  it.each(Object.keys(notificationSamples) as SessionNotification[])('%s：参数往返一致，非法样例被拒', name => {
    const { valid, invalid } = notificationSamples[name];
    expect(roundTrip(sessionNotifications[name], valid)).toEqual(valid);
    expect(sessionNotifications[name].safeParse(invalid).success).toBe(false);
  });

  it('条目：每一种都往返一致，缺字段、取值越界与不认识的种类被拒', () => {
    const schema = sessionNotifications['item/completed'];
    for (const item of items) {
      const params = { sessionId: 'session-1', epoch: 'e1', seq: 1, item };
      expect(roundTrip(schema, params)).toEqual(params);
    }
    expect(new Set(items.map(item => item.kind))).toEqual(
      new Set([
        'user-message',
        'agent-message',
        'reasoning',
        'tool-call',
        'notice',
        'plan',
        'usage',
        'turn',
        'queue',
        'rewind',
      ]),
    );
    for (const item of invalidItems) {
      expect(
        schema.safeParse({ sessionId: 'session-1', epoch: 'e1', seq: 1, item }).success,
        JSON.stringify(item),
      ).toBe(false);
    }
  });

  it('只有附件、没有文字的消息合法；文字与附件都没有的被拒', () => {
    const send = sessionMethods['turn/send'].params;
    expect(send.safeParse({ sessionId: 's', content: '你好' }).success).toBe(true);
    expect(
      send.safeParse({ sessionId: 's', content: '', attachments: [{ kind: 'file', data: 'data:;base64,AA' }] }).success,
    ).toBe(true);
    expect(send.safeParse({ sessionId: 's', content: '', attachments: [] }).success).toBe(false);
    expect(send.safeParse({ sessionId: 's', content: ' \n ' }).success, '只有空白算没写文字').toBe(false);
  });
});
