import { rmSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authority } from '../../packages/api-authority/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { type SessionItem, sessionProtocol } from '../../packages/api-session-protocol/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { App, type Logger, provide } from '../../packages/core/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import sessionServerPlugin from '../../packages/plugin-session-server/src/index.js';
import { type Message, WellKnownMetadataKeys } from '../../packages/schema-message/src/index.js';
import { provideHome } from '../fixtures/host-paths.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-files.js';
import { client } from '../fixtures/session-client.js';

// ════════════════════════════════════════════════════════════
// 坏数据只坏它自己：会话表与存档里写进形状不对的记录（存储里的旧数据、手改或别的插件写坏的），会话列表、快照与历史照常给出，
// 坏的那条以外的都在。测试客户端按协议的 schema 收结果，坏数据漏到协议里也算失败
// ════════════════════════════════════════════════════════════

const apps: App[] = [];
const homes: string[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

const warnings: string[] = [];
const logger: Logger = {
  debug() {},
  info() {},
  warn: (...args: unknown[]) => void warnings.push(args.map(String).join(' ')),
  error() {},
  child: () => logger,
};

/** 先把会话表、场所记录与存档写进内存记忆，再装会话管理与会话服务：会话管理装上时读会话表与场所记录 */
async function setup(
  records: Record<string, unknown>,
  archive: Record<string, unknown[]> = {},
  places: Record<string, unknown> = {},
) {
  const app = new App({ logger });
  apps.push(app);
  const home = provideHome(app, homes);
  await registerHubs(app);
  await app.plugins.register(memoryInMemoryPlugin);
  const host = app.bind({ provide, events, memory, sessionManager, sessionProtocol });
  host.provide.use(storage, memoryStorage(new Map(), home));
  host.provide.use(authority, { isOwner: (p: string, u?: string) => p === 'webui' && u === 'console' } as never);
  const mem = host.memory.use;
  for (const [key, data] of Object.entries(records)) await mem.saveMetadata('sessions', key, data as never);
  for (const [key, data] of Object.entries(places)) await mem.saveMetadata('places', key, data as never);
  for (const [sessionId, messages] of Object.entries(archive)) {
    for (const message of messages) await mem.saveMessage(sessionId, message as Message);
  }
  await app.plugins.register(sessionManagerPlugin, {});
  await app.plugins.register(sessionServerPlugin, {});
  const c = client(host.sessionProtocol.use);
  await c.init();
  return { c, mem, events: host.events, sm: host.sessionManager.use };
}

const record = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: id,
  children: [],
  status: 'completed',
  createdAt: 1,
  updatedAt: 2,
  ...extra,
});

const owner = { [WellKnownMetadataKeys.Platform]: 'webui', [WellKnownMetadataKeys.UserId]: 'console' };
const ask = (content: string, timestamp: number): Message => ({ role: 'user', content, timestamp, metadata: owner });
const toolCall = (callId: string, name: string) => ({ id: callId, function: { name, arguments: '{}' } });

/** 条目压成便于比对的样子 */
function brief(item: SessionItem): string {
  if (item.kind === 'user-message' || item.kind === 'agent-message') return `${item.kind}:${item.text}`;
  if (item.kind === 'tool-call') return `tool-call:${item.name}:${item.status}`;
  return item.kind;
}

describe('坏数据只坏它自己', () => {
  beforeEach(() => {
    warnings.length = 0;
  });

  it('会话表里必填字段不对的记录不载入、记告警、移到 sessions-rejected；可选字段类型不对的去掉这个字段照常载入；会话列表照常给出，好的会话都在', async () => {
    const rejected = {
      'webui:children': record('webui:children', { children: null }),
      'webui:created': record('webui:created', { createdAt: '1' }),
      'webui:times': record('webui:times', { updatedAt: '昨天' }),
      'webui:status': record('webui:status', { status: 'weird' }),
      'webui:key': record('webui:other'),
    };
    const { c, mem } = await setup({
      'webui:good': record('webui:good', { title: '好的' }),
      // 存储把没有的可选字段存成 null（MongoDB 就是这样）：照常载入，当作没有
      'webui:nulls': record('webui:nulls', {
        title: null,
        parentId: null,
        metadata: null,
        inputContext: null,
        originInstance: null,
        lastReplyAt: null,
        lastTurn: null,
        tokens: null,
        historyClearedAt: null,
      }),
      'webui:orphan': record('webui:orphan', { parentId: 'webui:missing', children: ['webui:nobody'] }),
      'webui:name': record('webui:name', { name: 7, lastTurn: { outcome: 'replied', endedAt: '2' } }),
      'webui:title': record('webui:title', { title: {}, tokens: { input: 1, output: '1' } }),
      'webui:turn': record('webui:turn', { status: 'error', lastTurn: 'x' }),
      'webui:tokens': record('webui:tokens', { tokens: { input: 'many', output: 1 } }),
      'webui:flag': record('webui:flag', { idGenerated: 'false', lastReplyAt: '1', historyClearedAt: '1' }),
      'webui:metadata': record('webui:metadata', { metadata: 3, inputContext: [], result: 1 }),
      ...rejected,
    });
    const { sessions } = await c.list();
    expect(sessions.map(s => s.id).sort()).toEqual([
      'webui:flag',
      'webui:good',
      'webui:metadata',
      'webui:name',
      'webui:nulls',
      'webui:title',
      'webui:tokens',
      'webui:turn',
    ]);
    expect(sessions.find(s => s.id === 'webui:nulls')).not.toHaveProperty('parentId');
    expect(sessions.find(s => s.id === 'webui:title')?.title, '去掉了标题，显示名称').toBe('webui:title');
    expect(sessions.find(s => s.id === 'webui:tokens')).not.toHaveProperty('tokens');
    expect(sessions.find(s => s.id === 'webui:turn')).not.toHaveProperty('lastTurn');
    expect(await c.list({ query: '好' })).toMatchObject({ sessions: [{ id: 'webui:good' }] });
    const warned = warnings.join('\n');
    for (const dropped of [
      'webui:name（name、lastTurn）',
      'webui:title（title、tokens）',
      'webui:turn（lastTurn）',
      'webui:tokens（tokens）',
      'webui:flag（idGenerated、lastReplyAt、historyClearedAt）',
      'webui:metadata（metadata、inputContext、result）',
    ]) {
      expect(warned).toContain(dropped);
    }
    expect(warned).not.toContain('webui:nulls');
    for (const [key, data] of Object.entries(rejected)) {
      expect(warned).toContain(key);
      expect(await mem.getMetadata('sessions', key)).toBeUndefined();
      expect(await mem.getMetadata('sessions-rejected', key)).toEqual(data);
    }
  });

  it.each(['kind', 'createdAt', 'updatedAt'])('场所记录的 %s 不合法时移走整条记录', async field => {
    const key = 'workspace:demo';
    const place = { key, kind: 'workspace', root: '/demo', createdAt: 1, updatedAt: 2, [field]: 'window' };
    const { mem } = await setup({}, {}, { [key]: place });
    expect(await mem.getMetadata('places', key)).toBeUndefined();
    expect(await mem.getMetadata('places-rejected', key)).toEqual(place);
  });

  it('场所记录里名字类型不对的去掉这个字段照常载入', async () => {
    const key = 'onebot:group:2';
    const place = { key, kind: 'window', name: 7, config: { persona: 'X' }, createdAt: 1, updatedAt: 2 };
    const { mem } = await setup({}, {}, { [key]: place });
    expect(warnings.join('\n')).toContain(`${key}（name）`);
    expect(await mem.getMetadata('places-rejected', key)).toBeUndefined();
  });

  it.each<[string, unknown]>([
    ['不是列表', '/x'],
    ['里有空串', ['/x', '']],
    ['里有相对路径', ['rel/x']],
  ])('场所记录里的附加目录%s：去掉这个字段照常载入', async (_name, extraRoots) => {
    const key = 'onebot:group:2';
    const place = { key, kind: 'window', name: '<群名>', extraRoots, createdAt: 1, updatedAt: 2 };
    const { sm, mem } = await setup({}, {}, { [key]: place });
    expect(warnings.join('\n')).toContain(`${key}（extraRoots）`);
    expect(sm.getPlace(key)).toEqual({ kind: 'window', key, name: '<群名>' });
    expect(await mem.getMetadata('places-rejected', key)).toBeUndefined();
  });

  it('窗口与默认工作区的场所记录带着目录：去掉它并告警，默认工作区照旧没有目录，这个目录照常能登记成项目工作区', async () => {
    const key = 'onebot:group:2';
    const defaultKey = 'workspace:default';
    const { sm } = await setup(
      {},
      {},
      {
        [key]: { key, kind: 'window', name: '<群>', root: '/zz-p', createdAt: 1, updatedAt: 2 },
        [defaultKey]: { key: defaultKey, kind: 'workspace', root: '/zz-elsewhere', createdAt: 1, updatedAt: 2 },
      },
    );
    const warned = warnings.join('\n');
    expect(warned).toContain(`${key}（root）`);
    expect(warned).toContain(`${defaultKey}（root）`);
    expect(sm.listWorkspaces()).toEqual([{ id: 'default' }]);
    const added = sm.addWorkspace('/zz-p');
    expect(added.existed).toBe(false);
    expect(sm.listWorkspaces()).toEqual([{ id: 'default' }, added.workspace]);
  });

  it('项目工作区的场所记录目录不是绝对路径（不是字符串、没有、空串、相对路径）：整条不载入、记告警、移到 places-rejected，它下面的会话按所属工作区没有记录算', async () => {
    const stamp = { kind: 'workspace', createdAt: 1, updatedAt: 2 };
    const wrong = { key: 'workspace:w1', name: 'w1', root: 5, ...stamp };
    const missing = { key: 'workspace:w2', name: 'w2', ...stamp };
    const empty = { key: 'workspace:w3', name: 'w3', root: '', ...stamp };
    const relative = { key: 'workspace:w4', name: 'w4', root: 'rel/proj', ...stamp };
    const all = [wrong, missing, empty, relative];
    const { c, mem } = await setup(
      { 'session-w1': record('session-w1', { createdFrom: 'webui', workspace: 'w1' }) },
      {},
      Object.fromEntries(all.map(data => [data.key, data])),
    );
    const warned = warnings.join('\n');
    for (const data of all) {
      expect(warned).toContain(`${data.key}（root）`);
      expect(await mem.getMetadata('places', data.key), data.key).toBeUndefined();
      expect(await mem.getMetadata('places-rejected', data.key), data.key).toEqual(data);
    }
    expect((await c.list()).sessions.find(s => s.id === 'session-w1')?.place).toMatchObject({
      key: 'workspace:default',
    });
    expect(warnings.join('\n')).toContain('session-w1 记下的工作区 w1 没有记录');
  });

  it('不载入或去掉了字段的记录之后按同一个 id 建档或更新：不覆盖移开的原记录，去掉的字段之外的配置都在', async () => {
    const stripped = 'onebot:1:group:2';
    const broken = 'onebot:1:group:3';
    const original = record(broken, { children: null, config: { persona: 'Y' } });
    const { mem, sm } = await setup({
      [stripped]: record(stripped, { config: { persona: 'X' }, tokens: { input: 'many', output: 1 } }),
      [broken]: original,
    });
    for (const sessionId of [stripped, broken]) await sm.ensureSession(sessionId);
    // 等新建的记录落盘
    await vi.waitFor(async () => expect((await mem.getMetadata('sessions', broken))?.children).toEqual([]), {
      timeout: 3000,
    });
    expect(await mem.getMetadata('sessions', stripped)).toMatchObject({ config: { persona: 'X' }, createdAt: 1 });
    expect(await mem.getMetadata('sessions-rejected', broken)).toEqual(original);
  });

  it('存档里字段类型不对的消息：快照与历史照常给出，坏消息前后的条目都在，没进历史的记告警', async () => {
    const id = 'webui:archive';
    const call = { type: 'tool_call', name: 'read' };
    const bad = [
      { role: 'assistant', content: '坏的调用', toolCalls: [{ id: 'x' }], timestamp: 3 },
      { role: 'assistant', content: null, toolCalls: 'oops', timestamp: 4 },
      { role: 'assistant', content: '', segments: 'oops', timestamp: 5 },
      { role: 'assistant', content: '', segments: [null, { type: 'tool_call', name: 5 }], timestamp: 6 },
      { role: 'assistant', content: '', segments: [{ type: 'rejected', reason: 42 }], timestamp: 6.5 },
      { role: 'assistant', content: '', segments: [{ ...call, startTime: '1' }], timestamp: 6.6 },
      { role: 'assistant', content: '', segments: [{ ...call, endTime: '2' }], timestamp: 6.7 },
      { role: 'assistant', content: '想', reasoningContent: 5, timestamp: 7 },
      { role: 'user', content: 42, timestamp: 8, metadata: owner },
      { role: 'user', content: '时间不对', timestamp: '昨天', metadata: owner },
      { role: 'user', content: '元数据不对', timestamp: 9, metadata: 'x' },
      { role: 'assistant', content: '', toolCalls: [toolCall('y', 'read')], timestamp: 10 },
      { role: 'tool', content: { not: 'text' }, toolCallId: 'y', timestamp: 11 },
      {
        role: 'assistant',
        content: '模型信息不对',
        timestamp: 12,
        metadata: { [WellKnownMetadataKeys.ModelInfo]: 'x', [WellKnownMetadataKeys.TurnId]: 3 },
      },
    ];
    const { c } = await setup({ [id]: record(id) }, { [id]: [ask('之前', 1), ...bad, ask('之后', 20)] });
    const { snapshot } = await c.subscribe(id);
    const shown = snapshot.items.map(brief);
    expect(shown[0]).toBe('user-message:之前');
    expect(shown.at(-1)).toBe('user-message:之后');
    const history = await c.call('session/history', { sessionId: id, limit: 3 });
    expect(history.items.map(brief).at(-1)).toBe('user-message:之后');
    // 没进历史的写明是哪个会话、几条，不默默丢掉
    expect(warnings.filter(line => line.includes(id))).toContainEqual(expect.stringContaining('12 条'));
  });

  it('重复的 callId、只有调用没有结果、断在半截的回合：只影响自己那几条', async () => {
    const id = 'webui:turns';
    const { c } = await setup(
      { [id]: record(id) },
      {
        [id]: [
          ask('一', 1),
          { role: 'assistant', content: '', toolCalls: [toolCall('c1', 'read'), toolCall('c1', 'read')], timestamp: 2 },
          { role: 'tool', content: '甲', toolCallId: 'c1', timestamp: 3, metadata: { callId: 'dup' } },
          { role: 'tool', content: '乙', toolCallId: 'c1', timestamp: 4, metadata: { callId: 'dup' } },
          { role: 'assistant', content: '读完了', timestamp: 5 },
          ask('二', 6),
          { role: 'assistant', content: '', toolCalls: [toolCall('c2', 'exec')], timestamp: 7 },
          ask('三', 8),
          { role: 'tool', content: '没人认领的结果', toolCallId: 'c9', timestamp: 9 },
          { role: 'assistant', content: '答三', timestamp: 10 },
        ],
      },
    );
    const { snapshot } = await c.subscribe(id);
    const shown = snapshot.items.map(brief);
    expect(shown).toContain('user-message:二');
    expect(shown).toContain('tool-call:exec:aborted');
    expect(shown.slice(-2)).toEqual(['user-message:三', 'agent-message:答三']);
  });
});
