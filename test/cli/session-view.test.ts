import { describe, expect, it } from 'vitest';
import { SESSION_PROTOCOL_VERSION } from '../../packages/api-session-protocol/src/index.js';
import {
  type Approval,
  ConnectionLost,
  RequestFailed,
  ResultUnknown,
  SessionView,
  type TimelineItem,
} from '../../packages/cli/src/session-view.js';
import { type Reply, requestLog, said, settle, TERMINAL_ENV } from '../fixtures/terminal.js';
import { deferred } from '../helpers/deferred.js';

// ════════════════════════════════════════════════════════════
// 终端客户端的会话视图（@aalis/cli 的 session-view.ts）与会话服务之间的帧规则：请求按 id 配对；订阅的回应到达的那一拍就写上
// 快照的位置、快照里的条目换掉聊天区里的（会话服务回应之后紧接着补发取快照期间暂存的推送）；推送的 epoch 变了、收到
// session/resync 都重新订阅，seq 不大于快照的丢掉，别的会话的丢掉；取后台任务列表期间到的增量取完补上。审批的推出与结算、
// 设置变了照连接交出。连接断开时等着的请求以 ConnectionLost 失败、后台任务清空；接上新连接时重新握手、重新订阅当前会话。
// 握手被拒以 RequestFailed 失败；重新订阅被拒交给 lost。每次订阅（第一次订上、换会话、重连后重新订阅）都带上给它的环境。
// 会话服务是假的：按方法回应，推送由用例发
// ════════════════════════════════════════════════════════════

const SESSION = 's1';
const EPOCH = 'e1';

const openTurn: TimelineItem = { kind: 'turn', itemId: 't1', turnId: 't1', at: 0 };

/**
 * 假会话服务的一条连接：replies 覆盖各方法的回应（抛 RequestFailed 的回它的错误码，别的抛错回内部错误）；afterSubscribe 里的推送
 * 在订阅的回应之后同一拍补发，与真的会话服务一样。push 推一帧
 */
function fakeServer(view: SessionView, replies: Record<string, Reply> = {}) {
  const afterSubscribe: Array<{ method: string; params: unknown }> = [];
  const send = (frame: Record<string, unknown>) => view.receive(JSON.stringify({ jsonrpc: '2.0', ...frame }));
  const handlers: Record<string, Reply> = {
    initialize: () => ({ protocolVersion: SESSION_PROTOCOL_VERSION }),
    'background/watch': () => ({}),
    'background/list': () => ({ tasks: [] }),
    'session/subscribe': () => ({ epoch: EPOCH, seq: 0, items: [openTurn], approvals: [] }),
    ...replies,
  };
  const { requests, respond, called } = requestLog(method => handlers[method]);
  const link = {
    send(raw: string) {
      void respond(raw, send, () => {
        for (const frame of afterSubscribe.splice(0)) send(frame);
      });
    },
  };
  return {
    link,
    requests,
    afterSubscribe,
    push: (method: string, params: unknown) => send({ method, params }),
    called: (method: string) => called(method).length,
  };
}

/** 会话视图，sink 记下交出的东西 */
function makeView() {
  const loads: TimelineItem[][] = [];
  const items: TimelineItem[] = [];
  /** 带放置方式的推送：itemId、insertBefore 与 replace */
  const placed: Array<[string, string | undefined, boolean | undefined]> = [];
  const deltas: Array<[string, string]> = [];
  const requested: Approval[] = [];
  const settled: Array<[string, string]> = [];
  const lost: Array<[string, string]> = [];
  let configChanges = 0;
  const view = new SessionView(TERMINAL_ENV, {
    load: snapshot => void loads.push(snapshot),
    item: (item, insertBefore, replace) => {
      items.push(item);
      if (insertBefore !== undefined || replace !== undefined) placed.push([item.itemId, insertBefore, replace]);
    },
    delta: (itemId, text) => void deltas.push([itemId, text]),
    tasks() {},
    requested: approval => void requested.push(approval),
    settled: ({ approvalId, state }) => void settled.push([approvalId, state]),
    configChanged: () => void configChanges++,
    lost: (sessionId, error) => void lost.push([sessionId, error.message]),
  });
  return { view, loads, items, placed, deltas, requested, settled, lost, configChanges: () => configChanges };
}

/** 接上并订上 SESSION 的会话视图 */
async function following(replies: Record<string, Reply> = {}, prepare?: (fake: ReturnType<typeof fakeServer>) => void) {
  const v = makeView();
  const fake = fakeServer(v.view, replies);
  prepare?.(fake);
  await v.view.attach(fake.link);
  await v.view.open(SESSION);
  return { ...v, fake };
}

const pushed = (seq: number, item: TimelineItem, epoch = EPOCH, sessionId = SESSION) => ({
  sessionId,
  epoch,
  seq,
  item,
});

describe('终端客户端的会话视图：帧的规则', () => {
  it('订上时快照里的条目整份交给聊天区；订阅的回应之后同一拍补发的推送照样交出', async () => {
    const v = await following({}, fake => {
      fake.afterSubscribe.push({ method: 'item/started', params: pushed(1, said('a1', '<补发>')) });
    });
    expect(v.loads).toEqual([[openTurn]]);
    expect(v.items.map(item => item.itemId)).toEqual(['a1']);
    expect(v.view.current()).toBe(SESSION);
  });

  it('计划、用量、排着的输入与能回滚的回合不进聊天区：快照里的与推来的都不交', async () => {
    const plan = { kind: 'plan', itemId: 'p1', turnId: 't1', at: 0, entries: [] };
    const rewind = {
      kind: 'rewind',
      itemId: 'rewind',
      at: 0,
      turns: [{ turnId: 't0', files: true, chat: true, undo: false }],
    };
    const v = await following({
      'session/subscribe': () => ({ epoch: EPOCH, seq: 0, items: [openTurn, plan, rewind], approvals: [] }),
    });
    expect(v.loads).toEqual([[openTurn]]);
    v.fake.push('item/started', pushed(1, plan as never));
    v.fake.push('item/completed', pushed(2, rewind as never));
    expect(v.items).toEqual([]);
  });

  it('推送带的 insertBefore 与 replace 照样交出', async () => {
    const v = await following();
    v.fake.push('item/completed', { ...pushed(1, said('a2', '<插到前面>')), insertBefore: 'a1' });
    v.fake.push('item/completed', { ...pushed(2, said('a1', '<改写>')), replace: true });
    expect(v.placed).toEqual([
      ['a2', 'a1', undefined],
      ['a1', undefined, true],
    ]);
  });

  it('seq 不大于快照的、已经交过的、别的会话的推送丢掉', async () => {
    const v = await following({ 'session/subscribe': () => ({ epoch: EPOCH, seq: 5, items: [], approvals: [] }) });
    v.fake.push('item/started', pushed(5, said('a1', '<快照里有>')));
    v.fake.push('item/started', pushed(6, said('a2', '<新的>')));
    v.fake.push('item/started', pushed(6, said('a3', '<重复>')));
    v.fake.push('item/started', pushed(7, said('a4', '<别的会话>'), EPOCH, 's2'));
    expect(v.items.map(item => item.itemId)).toEqual(['a2']);
  });

  it('推送的 epoch 变了：这一帧不交，重新订阅，之后按新快照的位置接', async () => {
    let epoch = EPOCH;
    const v = await following({ 'session/subscribe': () => ({ epoch, seq: 3, items: [], approvals: [] }) });
    epoch = 'e2';
    v.fake.push('item/started', pushed(1, said('a1', '<换了 epoch>'), 'e2'));
    expect(v.fake.called('session/subscribe')).toBe(2);
    await expect.poll(() => v.loads.length).toBe(2);
    v.fake.push('item/started', pushed(4, said('a2', '<新快照之后>'), 'e2'));
    expect(v.items.map(item => item.itemId)).toEqual(['a2']);
  });

  it('收到 session/resync：重新订阅，新快照再整份交出', async () => {
    const v = await following();
    v.fake.push('session/resync', { sessionId: SESSION, epoch: EPOCH, seq: 1 });
    expect(v.fake.called('session/subscribe')).toBe(2);
    await expect.poll(() => v.loads.length).toBe(2);
  });

  it('重新订阅还没回时到的推送丢掉，只认最后一次订阅回来的快照', async () => {
    const gate = deferred<void>();
    let subscribes = 0;
    const v = await following({
      'session/subscribe': async () => {
        if (++subscribes > 1) await gate.promise;
        return { epoch: EPOCH, seq: 1, items: [], approvals: [] };
      },
    });
    v.fake.push('session/resync', { sessionId: SESSION, epoch: EPOCH, seq: 2 });
    v.fake.push('item/started', pushed(3, said('a1', '<取快照期间>')));
    gate.resolve();
    await expect.poll(() => v.loads.length).toBe(2);
    expect(v.items).toEqual([]);
  });

  it('流式增量：订上之后的接在条目后面', async () => {
    const v = await following();
    v.fake.push('item/delta', { sessionId: SESSION, epoch: EPOCH, seq: 1, itemId: 'a1', text: '<增量>' });
    expect(v.deltas).toEqual([['a1', '<增量>']]);
  });

  it('审批的推出与结算、设置变了：照连接交出，与订着哪个会话无关', async () => {
    const v = makeView();
    const fake = fakeServer(v.view);
    await v.view.attach(fake.link);
    const approval = { id: 'ap1', sessionId: 'other', tool: 'zz' };
    fake.push('approval/requested', { approval });
    fake.push('approval/settled', { approvalId: 'ap1', state: 'approved', source: 'answer', at: 0 });
    fake.push('session/config/changed', {});
    expect(v.requested).toEqual([approval]);
    expect(v.settled).toEqual([['ap1', 'approved']]);
    expect(v.configChanges()).toBe(1);
  });
});

describe('终端客户端的会话视图：握手、后台任务与连接', () => {
  const running = (id: string) => ({ id, status: 'running' });

  it('握手：先 initialize（带协议版本与客户端名），再 background/watch 与 background/list', async () => {
    const v = makeView();
    const fake = fakeServer(v.view);
    await v.view.attach(fake.link);
    expect(fake.requests.map(r => r.method)).toEqual(['initialize', 'background/watch', 'background/list']);
    expect(fake.requests[0].params).toMatchObject({
      protocolVersion: SESSION_PROTOCOL_VERSION,
      client: { name: '@aalis/cli' },
    });
  });

  it('取后台任务列表期间到的增量，取完之后补上；没有后台任务登记时按没有任务', async () => {
    const gate = deferred<void>();
    const v = makeView();
    const fake = fakeServer(v.view, {
      'background/list': async () => {
        await gate.promise;
        return { tasks: [] };
      },
    });
    const attached = v.view.attach(fake.link);
    await expect.poll(() => fake.called('background/list')).toBe(1);
    fake.push('background/changed', { upserts: [running('task-1')], removes: [] });
    gate.resolve();
    await attached;
    expect(v.view.taskRunning('task-1')).toBe(true);
    fake.push('background/changed', { upserts: [{ ...running('task-1'), status: 'completed' }], removes: [] });
    expect(v.view.taskRunning('task-1')).toBe(false);

    const bare = makeView();
    const unsupported = fakeServer(bare.view, {
      'background/list': () => {
        throw new RequestFailed('<没有登记>', 'unsupported');
      },
    });
    await bare.view.attach(unsupported.link);
    expect(bare.view.taskRunning('task-1')).toBe(false);
  });

  it('握手被拒（版本不合）：attach 以 RequestFailed 失败，带会话服务给的说明', async () => {
    const v = makeView();
    const fake = fakeServer(v.view, {
      initialize: () => {
        throw new Error('<版本不合>');
      },
    });
    const attached = v.view.attach(fake.link);
    const creating = v.view.request('session/create', {});
    await expect(attached).rejects.toThrow('<版本不合>');
    await expect(creating).rejects.toThrow('<版本不合>');
    await expect(v.view.attach(fake.link)).rejects.toBeInstanceOf(RequestFailed);
    expect(fake.requests.map(r => r.method)).toEqual(['initialize', 'initialize']);
  });

  it('握手回应后立即断线，等握手的建会话请求不再发出', async () => {
    const { view } = makeView();
    const fake = fakeServer(view, { 'background/watch': () => view.drop() });
    const attached = view.attach(fake.link);
    const creating = view.request('session/create', {});
    await expect(attached).rejects.toBeInstanceOf(ConnectionLost);
    await expect(creating).rejects.toBeInstanceOf(ConnectionLost);
    expect(fake.called('session/create')).toBe(0);
  });

  it('重连握手时请求切换，握手中断后报告失败，下一次连接不订阅未确认的目标', async () => {
    const { view } = await following();
    view.drop();
    const retry = fakeServer(view);
    const attached = view.attach(retry.link);
    const switched = view.open('s2');
    view.drop();
    await expect(attached).rejects.toBeInstanceOf(ConnectionLost);
    await expect(switched).rejects.toBeInstanceOf(ConnectionLost);
    const next = fakeServer(view);
    await view.attach(next.link);
    expect(next.called('session/subscribe')).toBe(0);
  });

  it('连接断开：等着的请求以 ConnectionLost 失败，后台任务清空；没有连接时请求立即失败', async () => {
    const gate = deferred<void>();
    const v = await following({
      'background/list': () => ({ tasks: [running('task-1')] }),
      'turn/send': () => gate.promise,
    });
    expect(v.view.taskRunning('task-1')).toBe(true);
    const sent = v.view.request('turn/send', { sessionId: SESSION, content: '<话>' });
    v.view.drop();
    await expect(sent).rejects.toBeInstanceOf(ConnectionLost);
    expect(v.view.taskRunning('task-1')).toBe(false);
    await expect(v.view.request('turn/send', { sessionId: SESSION, content: '<话>' })).rejects.toBeInstanceOf(
      ConnectionLost,
    );
  });

  it('断线时已写给连接、还没回应的请求以 ResultUnknown 失败（会话服务可能已经办了）；排着没写出的只是 ConnectionLost', async () => {
    const gate = deferred<void>();
    const v = await following({ 'turn/send': () => gate.promise });
    const sent = v.view.request('turn/send', { sessionId: SESSION, content: '<话>' });
    v.view.drop();
    await expect(sent).rejects.toBeInstanceOf(ResultUnknown);
    // 重连的握手还没回应时发的请求排在握手后面，还没写给连接
    const retry = fakeServer(v.view, { initialize: () => new Promise(() => {}) });
    const attached = v.view.attach(retry.link);
    const listing = v.view.request('sessions/list', { section: 'owner', limit: 1 });
    v.view.drop();
    await expect(attached).rejects.toBeInstanceOf(ConnectionLost);
    const lost = await listing.catch((err: unknown) => err);
    expect(lost).toBeInstanceOf(ConnectionLost);
    expect(lost).not.toBeInstanceOf(ResultUnknown);
    expect(retry.called('sessions/list')).toBe(0);
  });

  it('接上新连接：重新握手，重新订阅当前会话，快照再整份交出', async () => {
    const v = await following();
    v.view.drop();
    const again = fakeServer(v.view);
    await v.view.attach(again.link);
    await expect.poll(() => again.called('session/subscribe')).toBe(1);
    expect(again.requests.find(r => r.method === 'session/subscribe')?.params).toEqual({
      sessionId: SESSION,
      env: TERMINAL_ENV,
    });
    await expect.poll(() => v.loads.length).toBe(2);
  });

  it('重新订阅被拒（会话已删除）：交给 lost，写明会话与原因', async () => {
    const v = await following();
    v.view.drop();
    const again = fakeServer(v.view, {
      'session/subscribe': () => {
        throw new RequestFailed('<会话不在>', 'not-found');
      },
    });
    await v.view.attach(again.link);
    await expect.poll(() => v.lost).toEqual([[SESSION, '<会话不在>']]);
  });

  it('换到另一个会话：退订原来的、订上新的，快照整份交出；原来那个会话的推送丢掉', async () => {
    const v = await following();
    await v.view.open('s2');
    expect(v.fake.requests.slice(-2)).toEqual([
      { method: 'session/unsubscribe', params: { sessionId: SESSION } },
      { method: 'session/subscribe', params: { sessionId: 's2', env: TERMINAL_ENV } },
    ]);
    expect(v.view.current()).toBe('s2');
    expect(v.loads).toHaveLength(2);
    v.fake.push('item/started', pushed(1, said('a1', '<原来的>')));
    v.fake.push('item/started', pushed(1, said('b1', '<新的>'), EPOCH, 's2'));
    expect(v.items.map(item => item.itemId)).toEqual(['b1']);
  });

  it('换到当前的会话：不退订，重新订上，快照再整份交出', async () => {
    const v = await following();
    await v.view.open(SESSION);
    expect(v.fake.called('session/unsubscribe')).toBe(0);
    expect(v.fake.called('session/subscribe')).toBe(2);
    expect(v.loads).toHaveLength(2);
  });

  async function switchBeforeResubscribe(next: string | undefined, reply: () => unknown) {
    const v = await following();
    v.view.drop();
    const gate = deferred<void>();
    const again = fakeServer(v.view, {
      'session/subscribe': async ({ sessionId }) => {
        if (sessionId !== SESSION) return { epoch: EPOCH, seq: 0, items: [], approvals: [] };
        await gate.promise;
        return reply();
      },
    });
    await v.view.attach(again.link);
    expect(again.called('session/subscribe')).toBe(1);
    await v.view.open(next);
    gate.resolve();
    await new Promise(resolve => setImmediate(resolve));
    return v;
  }

  it('重连时重新订阅还没回就另起会话：回来的快照不交', async () => {
    const v = await switchBeforeResubscribe(undefined, () => ({
      epoch: EPOCH,
      seq: 0,
      items: [said('a1', '<原来的>')],
      approvals: [],
    }));
    expect(v.loads).toHaveLength(1);
  });

  it('重连订阅的错误晚于切换会话时保留新订阅', async () => {
    const v = await switchBeforeResubscribe('s2', () => {
      throw new RequestFailed('已删除', 'not-found');
    });
    expect(v.view.current()).toBe('s2');
    expect(v.lost).toEqual([]);
  });

  it('另起会话（不给会话）：退订原来的，没有当前会话，推送丢掉，接上新连接时也不再订', async () => {
    const v = await following();
    await v.view.open(undefined);
    expect(v.fake.requests.at(-1)).toEqual({ method: 'session/unsubscribe', params: { sessionId: SESSION } });
    expect(v.view.current()).toBeUndefined();
    await expect(v.view.request('turn/send', { sessionId: SESSION, content: '退订后的话' })).rejects.toBeInstanceOf(
      ConnectionLost,
    );
    expect(v.fake.called('turn/send')).toBe(0);
    v.fake.push('item/started', pushed(1, said('a1', '<原来的>')));
    expect(v.items).toEqual([]);
    v.view.drop();
    const again = fakeServer(v.view);
    await v.view.attach(again.link);
    expect(again.called('session/subscribe')).toBe(0);
  });

  it('换到的会话订不上（不存在）：以 RequestFailed 失败，不再跟着它；连接断了时照样跟着，接上新连接时再订', async () => {
    const v = await following({
      'session/subscribe': ({ sessionId }) => {
        if (sessionId === 'gone') throw new RequestFailed('<会话不在>', 'not-found');
        return { epoch: EPOCH, seq: 0, items: [], approvals: [] };
      },
    });
    await expect(v.view.open('gone')).rejects.toBeInstanceOf(RequestFailed);
    expect(v.view.current()).toBeUndefined();
    expect(v.lost).toEqual([]);

    v.view.drop();
    await expect(v.view.request('turn/send', { sessionId: 'gone', content: '断线后的话' })).rejects.toBeInstanceOf(
      ConnectionLost,
    );
    await expect(v.view.open('s3')).rejects.toBeInstanceOf(ConnectionLost);
    expect(v.view.current()).toBe('s3');
    const again = fakeServer(v.view);
    await v.view.attach(again.link);
    await expect
      .poll(() => again.requests.find(r => r.method === 'session/subscribe')?.params)
      .toEqual({ sessionId: 's3', env: TERMINAL_ENV });
  });
});

it.each([
  'session/resync',
  'item/started',
])('重连快照后同拍收到 %s 要求重订，等待发送的消息等到最后一份快照才发一次', async method => {
  const { view } = await following();
  view.drop();
  const first = deferred<{ epoch: string; seq: number; items: [] }>();
  const last = deferred<{ epoch: string; seq: number; items: [] }>();
  let n = 0;
  const again = fakeServer(view, {
    'session/subscribe': () => (++n === 1 ? first.promise : last.promise),
    'turn/send': () => ({}),
  });
  again.afterSubscribe.push({ method, params: pushed(1, openTurn, method === 'session/resync' ? EPOCH : 'e2') });
  const attached = view.attach(again.link);
  const sent = view.request('turn/send', { sessionId: SESSION, content: '排队的消息' });
  await attached;
  first.resolve({ epoch: EPOCH, seq: 0, items: [] });
  await settle();
  expect(again.called('session/subscribe')).toBe(2);
  expect(again.called('turn/send')).toBe(0);
  last.resolve({ epoch: 'e2', seq: 1, items: [] });
  await sent;
  expect(again.called('turn/send')).toBe(1);
  expect(again.requests.at(-1)?.params).toEqual({ sessionId: SESSION, content: '排队的消息' });
});

it.each(['切换', '拒绝', '断线'])('发送等待重订阅时遇到%s，消息不落到未订上或已离开的会话', async action => {
  const { view } = await following();
  view.drop();
  const gate = deferred();
  const again = fakeServer(view, {
    'session/subscribe': async ({ sessionId }) => {
      if (sessionId === SESSION) {
        await gate.promise;
        if (action === '拒绝') throw new RequestFailed('订阅被拒');
      }
      return { epoch: EPOCH, seq: 0, items: [], approvals: [] };
    },
  });
  await view.attach(again.link);
  const sent = view.request('turn/send', { sessionId: SESSION, content: '等待中的话' });
  if (action === '切换') {
    await Promise.resolve();
    await view.open('s2');
  }
  if (action === '断线') view.drop();
  gate.resolve();
  await expect(sent).rejects.toBeInstanceOf(ConnectionLost);
  expect(again.called('turn/send')).toBe(0);
  if (action === '断线') expect(view.current()).toBe(SESSION);
});

it('重连握手时切换会话，握手结束后不重复订阅，排队的消息不等新会话', async () => {
  const { view } = await following();
  view.drop();
  const list = deferred<{ tasks: [] }>();
  const snapshot = deferred();
  const again = fakeServer(view, {
    'background/list': () => list.promise,
    'session/subscribe': () => snapshot.promise,
  });
  const connected = view.attach(again.link);
  const sent = view.request('turn/send', { sessionId: SESSION, content: '等待中的话' });
  const switched = view.open('s2');
  expect(again.requests.map(r => r.method)).toEqual(['initialize']);
  list.resolve({ tasks: [] });
  await connected;
  await expect(sent).rejects.toBeInstanceOf(ConnectionLost);
  expect(again.called('session/subscribe')).toBe(1);
  view.drop();
  await expect(switched).rejects.toBeInstanceOf(ConnectionLost);
});
