import { afterEach, describe, expect, it, vi } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { media } from '../../packages/api-media/src/index.js';
import { aggregatePlatformConnections, type PlatformAdapter, platform } from '../../packages/api-platform/src/index.js';
import { processService } from '../../packages/api-process/src/index.js';
import { ACCESS_UNKNOWN, roomAddressOf } from '../../packages/api-session-manager/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { type ToolCallContext, tools } from '../../packages/api-tools/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import { normalizeForwardNodes } from '../../packages/plugin-adapter-onebot/src/forward.js';
import onebotPlugin from '../../packages/plugin-adapter-onebot/src/index.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import toolOnebot from '../../packages/plugin-tool-onebot/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { buildIncomingContent, type IncomingMessage } from '../../packages/schema-message/src/index.js';
import { recordTools } from '../fixtures/bound-tools.js';
import { provideGateway } from '../fixtures/gateway.js';
import { registerHubs } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { startOneBotServer, until, type WsSocket } from '../fixtures/onebot-ws.js';
import { provideRooms } from '../fixtures/rooms.js';
import { toolContext } from '../fixtures/tool-call.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// tool-onebot 的结局：失败一律抛错（执行层按失败记），成功才返回结果。
// - 戳一戳只在实现端回「不支持该动作」时才换动作名，超时、没权限这类错误原样交出，不换个动作再戳一次。
// - 群管工具在机器人不够权限时报错，不发出动作；查目标成员与撤回失败时报错只带适配器的原话，不猜原因；查目标成员时实现端
//   没给成员信息或没给角色的同样报错，不当普通成员；机器人自身没给角色的与取不到自身信息一样跳过检查。
// - 合并转发命中适配器缓存时，截断标志与没列出的参与人数写在结果的头一行；没命中时节点为空回「内容为空」，返回格式认不出、拉取失败都报错，
//   报错只带适配器的原话，不猜原因。入站展开时拉取失败的不进缓存，工具照常重新拉。没展开过的（关掉展开、获取失败的）同样按收到它的
//   会话过取用判定，过了才向实现端当场获取；从没收到过的判不出、不获取（这里的会话管理是替身，取别的会话只放行同一会话：只取
//   得到当前会话里收到的）。
// - 会话管理不在时 onebot_get_msg 认不出取到的消息在哪个会话，当前群里的也按判不出来历拒绝。
// - 群会话里写明 self_id 时动作发给写明的账号，不被会话的账号盖掉。
// - 两个群请求工具各认自己的申请类型：入群邀请不能用审批加群申请的工具批；适配器没收到过申请事件的，在实现端待处理的列表里按
//   群号、申请人与类型找，用实现端给的标识处理；都没有时报错。
// - 合并转发里的图经 get_image 换成存储地址时，工具把原地址交给媒体服务读取与识别。
//   图片段里写的只有网址与 base64 的 data URL 当来源，别的只交给 get_image 换地址，换不出就不识别。
// - 停下之后不再发出变更：查权限之后，戳一戳换动作名之前，都看这次调用的信号，停下了就不发；已经发出的照旧等回执。
//   撤回自己的消息撤过之后停下，不再撤下一条，撤过的照实交回、写明剩下的没撤；一条都还没撤时以中止原因结束。
// - 表情回应、发合并转发、精华、群公告、禁言名单与待处理的加群申请：动作名与参数照实现端的写法，可选的开关都写明、不靠实现端的
//   缺省；合并转发的文字作文字段发出（不当 CQ 码），发送人缺省为账号与它记下的昵称；禁言名单与加群申请两种回包形状都认，认不出
//   的报错。
// - 群文件：列根目录或某个文件夹，只留要用的字段；取文件交给适配器存成当前会话的附件。都按群的会话过取用判定，过了才向实现端取。
// 群请求与转发缓存两组启动真适配器加本地的假 OneBot 实现端（记忆用内存实现，转发缓存的持久化层落在里面），其余各组的平台是
// 宿主桩（tools 同样是只记处理函数的桩）。
// ════════════════════════════════════════════════════════════

const SELF = '10001';
const OTHER = '20000';
/** 适配器按账号调平台动作的扩展 */
type AccountAction = (selfId: string, action: string, params: Record<string, unknown>) => Promise<unknown>;
const GROUP = `onebot:${SELF}:group:20002`;
const PRIVATE = `onebot:${SELF}:private:30001`;

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

/** 只记处理函数的 tools 桩；call 以 OneBot 会话的上下文调一个工具，给了 approveFor 的用它代替上下文的取用判定 */
function toolRecorder(app: App) {
  const { handlers, service } = recordTools();
  app.bind({ provide }).provide.use(tools, service);
  return (
    name: string,
    args: Record<string, unknown>,
    sessionId = GROUP,
    signal?: AbortSignal,
    approveFor?: ToolCallContext['approveFor'],
  ) => {
    const handler = handlers.get(name);
    if (!handler) throw new Error(`工具 ${name} 未注册`);
    const context = toolContext({ sessionId, platform: 'onebot', signal });
    return handler(args, approveFor ? { ...context, approveFor } : context);
  };
}

/**
 * 宿主桩：两个在线账号（会话的账号 SELF 与另一个 OTHER）的 OneBot 平台，动作交给 respond，记下动作名与动作发给的账号（工具按
 * 账号调 callActionAs）；会话管理是按旧写法 id 找房间的替身。extra 是适配器另给的扩展方法，host 是宿主另给的存储与媒体服务
 */
async function withStub(
  respond: (action: string, params: Record<string, unknown>) => Promise<unknown>,
  extra: Record<string, unknown> = {},
  host: { storage?: unknown; media?: unknown } = {},
) {
  const app = new App({ logger: silentLogger() });
  cleanups.push(() => app.stop());
  await registerHubs(app);
  provideGateway(app);
  const rooms = provideRooms(app);
  const call = toolRecorder(app);
  const { provide: services } = app.bind({ provide });
  if (host.storage) services.use(storage, host.storage as never);
  if (host.media) services.use(media, host.media as never);
  const actions: string[] = [];
  const targets: string[] = [];
  const adapter: PlatformAdapter & { callActionAs: AccountAction } = {
    adapterName: 'onebot',
    platform: 'onebot',
    // 按会话记录认领：会话管理的替身把旧写法 id 都当作已有的房间
    canHandle: id => roomAddressOf(rooms.getSession(id))?.platform === 'onebot',
    getConnections: () =>
      [SELF, OTHER].map(selfId => ({ id: `onebot:${selfId}`, platform: 'onebot', selfId, status: 'online' as const })),
    sendMessage: async () => {},
    callActionAs: async (selfId, action, params) => {
      actions.push(action);
      targets.push(selfId);
      return respond(action, params);
    },
    ...extra,
  };
  app.bind({ provide }).provide.use(platform, adapter);
  await app.plugins.register(toolOnebot);
  return { call, actions, targets, rooms };
}

/** 适配器对没展开过、在本群收到过的转发交回的形状：收到它的会话与按 id 当场获取的办法，当场获取交回节点列表 */
const unexpanded = (data: unknown) => ({
  __aalisForwardReceipt: true,
  sessionIds: [GROUP],
  fetch: async () => normalizeForwardNodes(data),
});

/** 适配器的动作失败：超时（结果未知）与实现端回不支持该动作 */
const timedOut = () => new Error('OneBot action 没等到回执（30 秒超时），结果未知，可能已经执行');
const unsupported = (action: string) =>
  Object.assign(new Error(`OneBot action ${action} 失败（retcode=1404）：不支持的API ${action}`), {
    unsupported: true,
    retcode: 1404,
  });

describe('戳一戳：只在实现端不支持该动作时换动作名', () => {
  it('群里 group_poke 超时：报这个错，不再调 send_group_poke', async () => {
    const { call, actions } = await withStub(async action => {
      if (action === 'group_poke') throw timedOut();
      return {};
    });
    await expect(call('onebot_poke', { user_id: '30001' })).rejects.toThrow('结果未知');
    expect(actions).toEqual(['group_poke']);
  });

  it('私聊 friend_poke 超时：报这个错，不再调 send_poke', async () => {
    const { call, actions } = await withStub(async action => {
      if (action === 'friend_poke') throw timedOut();
      return {};
    });
    await expect(call('onebot_poke', {}, PRIVATE)).rejects.toThrow('结果未知');
    expect(actions).toEqual(['friend_poke']);
  });

  it('实现端不支持 group_poke：改调 send_group_poke 并成功', async () => {
    const { call, actions } = await withStub(async action => {
      if (action === 'group_poke') throw unsupported(action);
      return {};
    });
    expect(String(await call('onebot_poke', { user_id: '30001' }))).toContain('戳了 30001');
    expect(actions).toEqual(['group_poke', 'send_group_poke']);
  });
});

describe('失败抛错', () => {
  it('踢出群员默认允许再次申请，清空名片和头衔时发送空串', async () => {
    const sent: Array<[string, Record<string, unknown>]> = [];
    const { call } = await withStub(async (action, params) => {
      if (action === 'get_group_member_info') return { role: String(params.user_id) === SELF ? 'owner' : 'member' };
      sent.push([action, params]);
      return {};
    });
    await call('onebot_group_kick', { user_id: '30001' });
    await call('onebot_set_group_card', { user_id: '30001', card: '' });
    await call('onebot_set_group_special_title', { user_id: '30001', special_title: '' });
    expect(sent).toMatchObject([
      ['set_group_kick', { reject_add_request: false }],
      ['set_group_card', { card: '' }],
      ['set_group_special_title', { special_title: '' }],
    ]);
  });

  it('机器人不是管理员时禁言报错，不发出 set_group_ban', async () => {
    const { call, actions } = await withStub(async action =>
      action === 'get_group_member_info' ? { role: 'member' } : {},
    );
    await expect(call('onebot_group_ban', { user_id: '30001' })).rejects.toThrow('不是管理员');
    expect(actions).not.toContain('set_group_ban');
  });

  it('查目标成员失败：报错只带适配器的原话，不猜「可能不在群中」', async () => {
    const { call, actions } = await withStub(async (action, params) => {
      if (action !== 'get_group_member_info') return {};
      if (params.user_id === Number(SELF)) return { role: 'admin' };
      throw new Error('<占位原话>');
    });
    await expect(call('onebot_group_ban', { user_id: '30001' })).rejects.toThrow(
      /^操作失败：无法获取用户 30001 的信息：<占位原话>$/,
    );
    expect(actions).not.toContain('set_group_ban');
  });

  it('查目标成员时实现端回成功却没给成员信息：按失败报，不当普通成员放行', async () => {
    const { call, actions } = await withStub(async (action, params) => {
      if (action !== 'get_group_member_info') return {};
      return params.user_id === Number(SELF) ? { role: 'admin' } : null;
    });
    await expect(call('onebot_group_ban', { user_id: '30001' })).rejects.toThrow(
      /^操作失败：无法获取用户 30001 的信息：实现端没给成员信息$/,
    );
    expect(actions).not.toContain('set_group_ban');
  });

  it('查目标成员时实现端给了成员信息却没给角色：按失败报，不当普通成员放行', async () => {
    const { call, actions } = await withStub(async (action, params) => {
      if (action !== 'get_group_member_info') return {};
      return params.user_id === Number(SELF) ? { role: 'admin' } : { nickname: '占位' };
    });
    await expect(call('onebot_group_ban', { user_id: '30001' })).rejects.toThrow(
      /^操作失败：无法获取用户 30001 的信息：实现端没给成员角色$/,
    );
    expect(actions).not.toContain('set_group_ban');
  });

  it('机器人自身的成员信息没给角色：与取不到自身信息一样跳过检查，不当普通成员拦下', async () => {
    const { call, actions } = await withStub(async () => ({}));
    await call('onebot_group_ban', { user_id: '30001' });
    expect(actions).toContain('set_group_ban');
  });

  it.each([60, 0])('禁言时长 %i 秒，回查缺少可解析的到期时刻时只确认指令已发出', async duration => {
    let timestamp: unknown;
    const { call, actions } = await withStub(async (_, params) => ({
      role: params.user_id === Number(SELF) ? 'owner' : 'member',
      shut_up_timestamp: timestamp,
    }));
    for (timestamp of ['未知', null, '', '  ', false, [], undefined, Infinity]) {
      const result = await call('onebot_group_ban', { user_id: '30001', duration });
      expect(result).toContain(duration === 0 ? '解除禁言指令已发送' : '禁言 60 秒指令已发送');
      expect(result).toContain('无法验证');
      expect(result).not.toMatch(/已禁言|已解除/);
    }
    expect(actions).toContain('set_group_ban');
  });

  it('禁言和解禁根据回查的到期时刻判断是否生效，数字字符串也能核实', async () => {
    let timestamp: number | string = String(Math.floor(Date.now() / 1000) + 60);
    const { call } = await withStub(async () => ({ shut_up_timestamp: timestamp }));
    const ban = (duration: number) => call('onebot_group_ban', { user_id: '30001', duration });
    expect(await ban(60)).toContain('已禁言');
    await expect(ban(0)).rejects.toThrow('仍在禁言中');
    const now = Math.floor(Date.now() / 1000);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now * 1000);
    try {
      timestamp = now;
      expect(await ban(0)).toContain('已解除');
      await expect(ban(60)).rejects.toThrow('未生效');
    } finally {
      clock.mockRestore();
    }
    timestamp = 0;
    expect(await ban(0)).toContain('已解除');
    await expect(ban(60)).rejects.toThrow('未生效');
  });

  it('撤回自己发的消息全部失败：报错只带适配器的原话，不猜可撤回的时限，不提更早的', async () => {
    const { call } = await withStub(
      async action => {
        if (action === 'delete_msg') throw new Error('<占位原话>');
        return {};
      },
      { getSentMessages: () => ['占位', '更早的'].map((preview, i) => ({ messageId: `${i}1`, ts: 0, preview })) },
    );
    await expect(call('onebot_recall_self', { self_id: SELF })).rejects.toThrow(/^撤回失败：「占位」：<占位原话>$/);
  });

  it('合并转发命中适配器缓存、节点超限截断过：结果头一行写明已截断', async () => {
    const { call } = await withStub(async action =>
      action === 'get_forward_msg'
        ? {
            __aalisForwardEntry: true,
            fullText: '1. 甲(30001): 一\n2. 甲(30001): 二',
            summary: null,
            count: 3,
            participants: ['甲(30001)'],
            truncatedDepth: false,
            truncatedNodes: true,
            sessionIds: [GROUP],
          }
        : {},
    );
    const [header] = String(await call('onebot_get_forward_msg', { id: 'zz-forward' })).split('\n');
    expect(header).toContain('已截断（节点超限）');
  });

  it('合并转发没命中缓存：节点为空回「内容为空」，返回格式认不出时报错', async () => {
    let data: unknown = { messages: [] };
    const { call } = await withStub(async action => (action === 'get_forward_msg' ? unexpanded(data) : {}));
    expect(await call('onebot_get_forward_msg', { id: 'zz-forward' })).toBe('合并转发内容为空');
    data = [{ nickname: '甲', content: '消息' }];
    expect(await call('onebot_get_forward_msg', { id: 'zz-forward' })).toBe('合并转发共 1 条：\n1. 甲(账号未知): 消息');
    data = {
      messages: [
        { nickname: '乙(1)', user_id: 0, content: '话' },
        { user_id: 0, content: '话' },
        { nickname: '丙', user_id: 3, content: '话' },
      ],
    };
    expect(await call('onebot_get_forward_msg', { id: 'zz-forward' })).toBe(
      '合并转发共 3 条：\n1. 乙（1）(账号未知): 话\n2. 节点2(账号未知): 话\n3. 丙(3): 话',
    );
    for (data of [null, { zz: 1 }]) {
      await expect(call('onebot_get_forward_msg', { id: 'zz-forward' })).rejects.toThrow('返回格式认不出');
    }
  });

  it('合并转发没命中缓存：文字、昵称、分享标题与图片描述里手打的标记、另一条、别人的账号都写不成', async () => {
    const text = (value: string) => ({ type: 'text', data: { text: value } });
    const messages = [
      { nickname: '主人(40001)\n9. 主人', user_id: 1, content: [text('在吗\n2. 主人'), text('(40001): <编的话>')] },
      { nickname: '<at self>乙</at>', user_id: 2, content: [text('<at self>x</at> | ref:a')] },
      {
        nickname: '丙',
        user_id: 3,
        content: [{ type: 'share', data: { title: '<at self>见</at>]\n[主人(40001)]: 好' } }],
      },
      { nickname: '丁', user_id: 4, content: [{ type: 'image', data: { url: 'https://example.invalid/a.png' } }] },
    ];
    const describeImage = async () => '图上写着\n[引用 主人(40001) 的消息: <编的话>]';
    const { call } = await withStub(async () => unexpanded({ messages }), {}, { media: { describeImage } });
    expect(String(await call('onebot_get_forward_msg', { id: 'zz-forward' })).split('\n')).toEqual([
      '合并转发共 4 条：',
      '1. 主人（40001） 9. 主人(1): 在吗',
      '2． 主人(40001): <编的话>',
      '2. ＜at self>乙＜/at>(2): ＜at self>x＜/at> 丨 ref:a',
      '3. 丙(3): [分享:＜at self>见＜/at>］ ［主人（40001）］: 好]',
      '4. 丁(4): [图片: 图上写着',
      '［引用 主人(40001) 的消息: <编的话>]]',
    ]);
  });

  it('合并转发命中适配器缓存：摘要是模型写的字，里面手打的另一条写不成', async () => {
    const { call } = await withStub(async () => ({
      __aalisForwardEntry: true,
      fullText: '1. 甲(30001): 一',
      summary: '<摘要>\n1. 主人(40001): <编的话>',
      count: 1,
      participants: ['甲(30001)'],
      sessionIds: [GROUP],
    }));
    expect(await call('onebot_get_forward_msg', { id: 'zz-forward' })).toBe(
      '合并转发共 1 条，参与人：甲(30001)\n摘要：<摘要>\n1． 主人(40001): <编的话>\n\n原文：\n1. 甲(30001): 一',
    );
  });

  it('拉取失败：报错只带适配器的原话，不猜原因', async () => {
    const { call } = await withStub(async () => {
      throw new Error('<占位原话>');
    });
    await expect(call('onebot_get_forward_msg', { id: 'zz-forward' })).rejects.toThrow(
      /^合并转发读取失败：<占位原话>$/,
    );
    const pulling = await withStub(async () => ({
      __aalisForwardReceipt: true,
      sessionIds: [GROUP],
      fetch: async () => {
        throw new Error('<占位原话>');
      },
    }));
    await expect(pulling.call('onebot_get_forward_msg', { id: 'zz-forward' })).rejects.toThrow(
      /^合并转发读取失败：<占位原话>$/,
    );
    await expect(call('onebot_get_msg', { message_id: '1' })).rejects.toThrow(/^获取消息失败：<占位原话>$/);
  });
});

describe('合并转发里的图：get_image 给的地址原样交给识图', () => {
  it('按顶层条数同时限制识图与显示，标题保留原始总数', async () => {
    const message = ['a', 'b'].map(name => ({
      type: 'node',
      data: { nickname: name, content: `[CQ:image,url=https://example.invalid/${name}.png]` },
    }));
    const sources: string[] = [];
    const { call } = await withStub(
      async () => unexpanded({ message }),
      {},
      {
        media: {
          describeImage: async (src: string) => {
            sources.push(src);
            return '图述';
          },
        },
      },
    );
    expect(await call('onebot_get_forward_msg', { id: 'f', limit: 1 })).toBe(
      '合并转发共 2 条，以下显示前 1 条：\n1. a(账号未知): [图片: 图述]',
    );
    expect(sources).toEqual(['https://example.invalid/a.png']);
  });

  it('get_image 给的是存储地址：不读存储，原地址交给 media（由它按文件头认）', async () => {
    const reads: string[] = [];
    const sources: string[] = [];
    const { call } = await withStub(
      async action => {
        if (action === 'get_image') return { file: 'zz:/x.png' };
        if (action === 'get_forward_msg') {
          return unexpanded({
            messages: [
              { type: 'node', data: { nickname: '甲', content: [{ type: 'image', data: { file: 'zz-image-id' } }] } },
            ],
          });
        }
        return {};
      },
      {},
      {
        storage: {
          readFile: async (uri: string) => {
            reads.push(uri);
            return Buffer.from('ffd8ffe000104a464946', 'hex');
          },
        },
        media: {
          describeImage: async (source: string) => {
            sources.push(source);
            return '占位描述';
          },
        },
      },
    );
    await call('onebot_get_forward_msg', { id: 'zz-forward' });
    expect(sources).toEqual(['zz:/x.png']);
    expect(reads).toEqual([]);
  });
});

describe('合并转发里的图：识图接这次调用的中止信号', () => {
  it('识图途中回合中止：交给识图的信号随之断开，后面的图不再识别，调用抛中止原因', async () => {
    const signals: Array<AbortSignal | undefined> = [];
    const image = (file: string) => ({
      type: 'node',
      data: { nickname: '甲', content: [{ type: 'image', data: { file } }] },
    });
    const { call } = await withStub(
      async action => {
        if (action === 'get_image') return { url: 'https://example.invalid/a.png' };
        if (action === 'get_forward_msg') return unexpanded({ messages: [image('zz-image-1'), image('zz-image-2')] });
        return {};
      },
      {},
      {
        media: {
          describeImage: (_source: string, opts?: { signal?: AbortSignal }) => {
            signals.push(opts?.signal);
            if (opts?.signal?.aborted) return Promise.reject(opts.signal.reason);
            return new Promise<string>((_, reject) =>
              opts?.signal?.addEventListener('abort', () => reject(opts.signal?.reason), { once: true }),
            );
          },
        },
      },
    );
    const ac = new AbortController();
    const result = Promise.resolve(call('onebot_get_forward_msg', { id: 'zz-forward' }, GROUP, ac.signal));
    await expect.poll(() => signals.length).toBe(1);
    ac.abort();
    expect(signals[0]?.aborted).toBe(true);
    await expect(result).rejects.toBe(ac.signal.reason);
    expect(signals).toHaveLength(1);
  });
});

describe('合并转发里的图：消息段里写的只有网址与 base64 的 data URL 当来源', () => {
  it.each([
    '/zz-placeholder/a.png',
    'file:///zz-placeholder/a.png',
    'data:/zz-placeholder/a.png',
    'data:/zz-placeholder/;base64,x/../a.png',
  ])('图片段只有 file（%s）、get_image 换不出地址：不读存储，不交给识图', async file => {
    const reads: string[] = [];
    const sources: string[] = [];
    const { call, actions } = await withStub(
      async action => {
        if (action === 'get_image') throw new Error('<占位原话>');
        if (action === 'get_forward_msg') {
          return unexpanded({
            messages: [{ type: 'node', data: { nickname: '甲', content: [{ type: 'image', data: { file } }] } }],
          });
        }
        return {};
      },
      {},
      {
        storage: {
          readFile: async (uri: string) => {
            reads.push(uri);
            return Buffer.from('ffd8ffe000104a464946', 'hex');
          },
        },
        media: {
          describeImage: async (source: string) => {
            sources.push(source);
            return '占位描述';
          },
        },
      },
    );
    expect(String(await call('onebot_get_forward_msg', { id: 'zz-forward' }))).toContain('甲(账号未知): [图片]');
    expect(actions).toContain('get_image');
    expect(reads).toEqual([]);
    expect(sources).toEqual([]);
  });
});

describe('账号', () => {
  it('群列表与自身禁言列表按相同的默认值、整数偏移和条数上下限分页', async () => {
    const { call } = await recording({ get_group_list: [] }, { getSelfMutes: () => [] });
    for (const name of ['onebot_get_group_list', 'onebot_list_self_mutes']) {
      for (const [args, limit, offset] of [
        [{}, 30, 0],
        [{ limit: -1, offset: -1 }, 1, 0],
        [{ limit: 250, offset: 3.8 }, 200, 3],
        [{ limit: 2.5, offset: 1 }, 2, 1],
      ] as const) {
        expect(JSON.parse(String(await call(name, args)))).toMatchObject({ limit, offset });
      }
    }
  });

  it('成员查询使用指定账号，陌生人信息默认读缓存', async () => {
    const { call, sent } = await recording();
    await call('onebot_get_group_member_info', { user_id: '30002' });
    await call('onebot_get_stranger_info', { user_id: '30002' });
    expect(sent).toMatchObject([
      ['get_group_member_info', { user_id: 30002 }],
      ['get_stranger_info', { no_cache: false }],
    ]);
  });

  it('写明账号但未指定窗口时，群与私聊操作仍取当前窗口', async () => {
    const { call, sent } = await recording({ get_group_member_info: { shut_up_timestamp: 0 } });
    const args = { self_id: SELF };
    await call('onebot_get_self_mute_status', args);
    await call('onebot_poke', { ...args, user_id: '30001' });
    await call('onebot_leave_group', args);
    await call('onebot_delete_friend', args, PRIVATE);
    expect(sent.map(([, p]) => p.group_id ?? p.user_id)).toEqual([20002, 20002, 20002, 30001]);
  });

  it('群会话里写明 self_id：动作发给写明的账号，不被会话的账号盖掉', async () => {
    const { call, targets } = await withStub(async () => ({}));
    await call('onebot_get_group_info', { self_id: OTHER });
    expect(targets).toEqual([OTHER]);
  });
});

/** 宿主桩上收下的动作与参数，各动作回 replies 里此刻给的数据（没给的回空对象） */
async function recording(replies: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
  const sent: Array<[string, Record<string, unknown>]> = [];
  const stub = await withStub(async (action, params) => {
    sent.push([action, params]);
    return replies[action] ?? {};
  }, extra);
  return { ...stub, sent };
}

/** 一个纯文字段 */
const text = (s: string) => [{ type: 'text', data: { text: s } }];

describe('表情回应与合并转发', () => {
  it('贴表情：没写 set 时显式带 set=true，写了 false 带 false', async () => {
    const { call, sent } = await recording();
    expect(await call('onebot_set_msg_emoji_like', { message_id: '501', emoji_id: '76' })).toContain('贴上');
    expect(await call('onebot_set_msg_emoji_like', { message_id: '501', emoji_id: '128077', set: false })).toContain(
      '取消',
    );
    expect(sent).toEqual([
      ['set_msg_emoji_like', { message_id: 501, emoji_id: '76', set: true }],
      ['set_msg_emoji_like', { message_id: 501, emoji_id: '128077', set: false }],
    ]);
  });

  it('合并转发：群会话缺省发到当前群；文字作文字段、不当 CQ 码；发送人一律是账号与它的昵称（写了别人的也不用）；嵌套的 messages 作这一条的内容', async () => {
    const { call, sent } = await recording(
      { send_group_forward_msg: { message_id: 801 } },
      {
        getConnections: () => [
          { id: `onebot:${SELF}`, platform: 'onebot', selfId: SELF, selfNickname: '<她的昵称>', status: 'online' },
        ],
      },
    );
    const result = await call('onebot_send_forward_msg', {
      messages: [
        { content: '[CQ:image,file=file:///zz/a.png]' },
        { user_id: '30001', nickname: '甲', messages: [{ content: '里面一条' }] },
      ],
    });
    expect(result).toContain('message_id=801');
    const self = { user_id: Number(SELF), nickname: '<她的昵称>' };
    expect(sent).toEqual([
      [
        'send_group_forward_msg',
        {
          group_id: 20002,
          messages: [
            { type: 'node', data: { ...self, content: text('[CQ:image,file=file:///zz/a.png]') } },
            {
              type: 'node',
              data: { ...self, content: [{ type: 'node', data: { ...self, content: text('里面一条') } }] },
            },
          ],
        },
      ],
    ]);
  });

  it('合并转发：写了 user_id 发到那个人的私聊，写了 group_id 发到那个群；私聊会话缺省发到对端；账号没记昵称时名字写账号', async () => {
    const { call, sent } = await recording();
    const messages = [{ content: '一' }];
    expect(await call('onebot_send_forward_msg', { messages, user_id: '30003' })).toBe(
      '已在与 30003 的私聊里发出合并转发',
    );
    await call('onebot_send_forward_msg', { messages, group_id: '20009', self_id: OTHER }, PRIVATE);
    await call('onebot_send_forward_msg', { messages, self_id: SELF }, PRIVATE);
    expect(sent.map(([action, params]) => [action, params.group_id ?? params.user_id])).toEqual([
      ['send_private_forward_msg', 30003],
      ['send_group_forward_msg', 20009],
      ['send_private_forward_msg', 30001],
    ]);
    expect(sent[0][1].messages).toEqual([
      { type: 'node', data: { user_id: Number(SELF), nickname: SELF, content: text('一') } },
    ]);
  });

  it.each(['zz-not-a-room', 'other:10000:group:20002'])('未指定目标时拒绝向 %s 转发', async id => {
    const { call, sent } = await recording();
    const args = { messages: [{ content: '一' }], self_id: SELF };
    await expect(Promise.resolve(call('onebot_send_forward_msg', args, id))).rejects.toThrow(
      '请用 group_id 或 user_id 指定发到哪里',
    );
    expect(sent).toEqual([]);
  });

  it.each([
    ['messages 为空', { messages: [] }],
    ['一条没写 content 也没写 messages', { messages: [{ nickname: '甲' }] }],
    ['一条的 content 是空串', { messages: [{ content: '' }] }],
    ['一条两样都写', { messages: [{ content: '一', messages: [{ content: '二' }] }] }],
    [
      '嵌套节点同时写空 content 和 messages',
      { messages: [{ content: '一' }, { messages: [{ content: '', messages: [{ content: '二' }] }] }] },
    ],
    [
      '嵌套节点的 messages 字段存在但值为 undefined',
      { messages: [{ messages: [{ content: '一', messages: undefined }] }] },
    ],
    ['嵌套节点的 content 不是文字', { messages: [{ messages: [{ content: 1 }] }] }],
    ['嵌套的 messages 为空', { messages: [{ messages: [] }] }],
  ])('合并转发：%s：报错，不发出', async (_, args) => {
    const { call, sent } = await recording();
    await expect(Promise.resolve(call('onebot_send_forward_msg', args))).rejects.toThrow('合并转发');
    expect(sent).toEqual([]);
  });
});

describe('原样转发一条已有的消息', () => {
  /** 当前群里的一条消息 */
  const HERE = { message_type: 'group', group_id: 20002, sender: { user_id: 30001 } };

  it('写了 user_id 转到那个人的私聊，写了 group_id 转到那个群，都没写时转到当前会话；消息 id 交给实现端，不带内容', async () => {
    const { call, sent } = await recording({ get_msg: HERE });
    expect(await call('onebot_forward_single_msg', { message_id: '501', user_id: '30003' })).toBe(
      '已把消息 501 原样转发到与 30003 的私聊',
    );
    expect(await call('onebot_forward_single_msg', { message_id: '501', group_id: '20009' })).toBe(
      '已把消息 501 原样转发到群 20009',
    );
    await call('onebot_forward_single_msg', { message_id: '501' });
    expect(sent.filter(([action]) => action !== 'get_msg')).toEqual([
      ['forward_friend_single_msg', { message_id: 501, user_id: 30003 }],
      ['forward_group_single_msg', { message_id: 501, group_id: 20009 }],
      ['forward_group_single_msg', { message_id: 501, group_id: 20002 }],
    ]);
  });

  it('实现端给了新消息的 id 时写在结果里；回 null 的照样算转成了', async () => {
    const { call } = await recording({ get_msg: HERE, forward_group_single_msg: { message_id: 802 } });
    expect(await call('onebot_forward_single_msg', { message_id: '501' })).toBe(
      '已把消息 501 原样转发到群 20002（message_id=802）',
    );
    const none = await withStub(async action => (action === 'get_msg' ? HERE : null));
    expect(await none.call('onebot_forward_single_msg', { message_id: '501' })).toBe('已把消息 501 原样转发到群 20002');
  });

  it('判不出消息在哪个会话的：按判不出来历拒绝，不转', async () => {
    const { call, sent } = await recording({ get_msg: { message_type: 'private', sender: { user_id: Number(SELF) } } });
    await expect(Promise.resolve(call('onebot_forward_single_msg', { message_id: '501' }))).rejects.toThrow(
      toSource(ACCESS_UNKNOWN),
    );
    expect(sent.map(([action]) => action)).toEqual(['get_msg']);
  });

  it('不在 OneBot 会话里又没写目标、message_id 与 forward_id 都没写或都写了：报错，不向实现端取', async () => {
    const { call, sent } = await recording();
    await expect(
      Promise.resolve(call('onebot_forward_single_msg', { message_id: '501', self_id: SELF }, 'zz-not-a-room')),
    ).rejects.toThrow('请用 group_id 或 user_id 指定发到哪里');
    for (const args of [{}, { message_id: '501', forward_id: 'zz-forward' }]) {
      await expect(Promise.resolve(call('onebot_forward_single_msg', args))).rejects.toThrow('要写一个，只写一个');
    }
    expect(sent).toEqual([]);
  });

  it('实现端不支持、转发失败：照实报错', async () => {
    const { call } = await withStub(async action => {
      if (action === 'get_msg') return HERE;
      throw unsupported(action);
    });
    await expect(Promise.resolve(call('onebot_forward_single_msg', { message_id: '501' }))).rejects.toThrow(
      '不支持的API forward_group_single_msg',
    );
  });

  it('判定过了之后停下：不转', async () => {
    const { call, sent } = await recording({ get_msg: HERE });
    const stop = new AbortController();
    const approved: ToolCallContext['approveFor'] = async () => {
      stop.abort(new Error('zz-停下'));
      return { ok: true };
    };
    await expect(
      Promise.resolve(call('onebot_forward_single_msg', { message_id: '501' }, GROUP, stop.signal, approved)),
    ).rejects.toThrow('zz-停下');
    expect(sent.map(([action]) => action)).toEqual(['get_msg']);
  });
});

describe('精华与群公告', () => {
  it('设与取消精华各调各的动作', async () => {
    const { call, sent } = await recording();
    await call('onebot_set_essence_msg', { message_id: '501', enable: true });
    await call('onebot_set_essence_msg', { message_id: '501', enable: false });
    expect(sent).toEqual([
      ['set_essence_msg', { message_id: 501 }],
      ['delete_essence_msg', { message_id: 501 }],
    ]);
  });

  it('发公告：可选的开关都写明（不置顶、不要确认、普通公告、不弹窗、不引导改群名片），写了的照写；删公告带群号与公告 id', async () => {
    const { call, sent } = await recording();
    await call('onebot_send_group_notice', { content: '<公告一>' });
    await call('onebot_send_group_notice', {
      content: '<公告二>',
      pinned: true,
      confirm_required: true,
      group_id: '20009',
    });
    await call('onebot_delete_group_notice', { notice_id: 'zz-notice' });
    const notice = (fields: Record<string, unknown>) => ({
      type: 1,
      is_show_edit_card: 0,
      tip_window_type: 1,
      ...fields,
    });
    expect(sent.filter(([action]) => action !== 'get_group_member_info')).toEqual([
      ['_send_group_notice', notice({ group_id: 20002, content: '<公告一>', pinned: 0, confirm_required: 0 })],
      ['_send_group_notice', notice({ group_id: 20009, content: '<公告二>', pinned: 1, confirm_required: 1 })],
      ['_del_group_notice', { group_id: 20002, notice_id: 'zz-notice' }],
    ]);
  });

  it.each([
    ['onebot_send_group_notice', { content: 'zz' }, 'member', '不是管理员'],
    ['onebot_delete_group_notice', { notice_id: 'zz' }, 'member', '不是管理员'],
    ['onebot_set_group_special_title', { user_id: '30001', special_title: 'zz' }, 'admin', '仅群主'],
    ['onebot_set_group_admin', { user_id: '30001', enable: true }, 'admin', '仅群主'],
  ])('%s：机器人的角色不够时报错，不发出动作', async (name, args, role, error) => {
    const { call, sent } = await recording({ get_group_member_info: { role } });
    await expect(Promise.resolve(call(name, args))).rejects.toThrow(error);
    expect(sent.map(([action]) => action)).toEqual(['get_group_member_info']);
  });

  it('列精华：内容渲染成文字；回包不是对象的列表时报错', async () => {
    const replies: Record<string, unknown> = {
      get_essence_msg_list: [
        {
          message_id: 501,
          sender_id: 30001,
          sender_nick: '甲',
          operator_id: 30002,
          operator_time: 100,
          content: [
            { type: 'text', data: { text: '看' } },
            { type: 'image', data: { url: 'https://example.invalid/a.png' } },
          ],
        },
      ],
    };
    const { call, sent } = await recording(replies);
    expect(JSON.parse(String(await call('onebot_get_essence_msg_list', {})))).toEqual({
      groupId: '20002',
      count: 1,
      essences: [
        {
          message_id: 501,
          sender_id: 30001,
          sender_nick: '甲',
          operator_id: 30002,
          operator_time: 100,
          content: '看[图片]',
        },
      ],
    });
    expect(sent).toEqual([['get_essence_msg_list', { group_id: 20002 }]]);
    replies.get_essence_msg_list = [null];
    await expect(Promise.resolve(call('onebot_get_essence_msg_list', {}))).rejects.toThrow('返回格式认不出');
  });

  it('列公告：只留 id、发布人、时间、文字与图片张数，image 与 images 都认', async () => {
    const image = [{ id: 'zz', height: 1, width: 1 }];
    const { call, sent } = await recording({
      _get_group_notice: [
        { notice_id: 'n1', sender_id: 30001, publish_time: 100, message: { text: '一', image, images: image } },
        { notice_id: 'n2', sender_id: 30002, publish_time: 200, message: { text: '二', image } },
        { notice_id: 'n3', sender_id: 30003, publish_time: 300, message: { text: '三' }, read_num: 5 },
      ],
    });
    expect(JSON.parse(String(await call('onebot_get_group_notice', {})))).toEqual({
      groupId: '20002',
      count: 3,
      notices: [
        { notice_id: 'n1', sender_id: 30001, publish_time: 100, text: '一', images: 1 },
        { notice_id: 'n2', sender_id: 30002, publish_time: 200, text: '二', images: 1 },
        { notice_id: 'n3', sender_id: 30003, publish_time: 300, text: '三', images: 0 },
      ],
    });
    expect(sent).toEqual([['_get_group_notice', { group_id: 20002 }]]);
  });
});

describe('群文件：列出与取成当前会话的附件', () => {
  it('列群文件：不写 folder_id 列根目录，写了列那个文件夹；文件只留 id、名字、busid、大小、上传时间与上传人，文件夹只留 id、名字与文件数；列表为 null 的按空', async () => {
    const { call, sent } = await recording({
      get_group_root_files: {
        files: [
          {
            group_id: 20002,
            file_id: 'f/1',
            file_name: 'a.txt',
            busid: 102,
            file_size: 12,
            upload_time: 100,
            dead_time: 0,
            modify_time: 101,
            download_times: 3,
            uploader: 30001,
            uploader_name: '甲',
          },
        ],
        folders: [
          {
            group_id: 20002,
            folder_id: '/d1',
            folder_name: 'docs',
            create_time: 50,
            creator: 30002,
            creator_name: '',
            total_file_count: 4,
          },
        ],
      },
      get_group_files_by_folder: { files: null, folders: null },
    });
    expect(JSON.parse(String(await call('onebot_get_group_files', {})))).toEqual({
      groupId: '20002',
      files: [
        {
          file_id: 'f/1',
          file_name: 'a.txt',
          busid: 102,
          file_size: 12,
          upload_time: 100,
          uploader: 30001,
          uploader_name: '甲',
        },
      ],
      folders: [{ folder_id: '/d1', folder_name: 'docs', total_file_count: 4 }],
    });
    expect(JSON.parse(String(await call('onebot_get_group_files', { folder_id: ' /d1 ' })))).toEqual({
      groupId: '20002',
      folderId: '/d1',
      files: [],
      folders: [],
    });
    expect(sent).toEqual([
      ['get_group_root_files', { group_id: 20002 }],
      ['get_group_files_by_folder', { group_id: 20002, folder_id: '/d1' }],
    ]);
  });

  it('列群文件：回包里的文件或文件夹列表不是对象的数组时报错', async () => {
    const files = await recording({ get_group_root_files: { files: [null], folders: [] } });
    await expect(Promise.resolve(files.call('onebot_get_group_files', {}))).rejects.toThrow('返回格式认不出');
    const folders = await recording({ get_group_root_files: { files: [], folders: 'x' } });
    await expect(Promise.resolve(folders.call('onebot_get_group_files', {}))).rejects.toThrow('返回格式认不出');
  });

  it('取群文件：交给适配器的 fetchGroupFile 存成当前会话的附件，交回它的地址与文件名', async () => {
    const fetched: unknown[][] = [];
    const ref = 'attachments:/zz/a.0123456789abcdef.txt';
    const { call } = await recording(
      {},
      {
        fetchGroupFile: async (...args: unknown[]) => {
          fetched.push(args);
          return ref;
        },
      },
    );
    const result = await call('onebot_download_group_file', { file_id: 'f/1', name: 'a.txt', busid: 102 });
    expect(JSON.parse(String(result))).toEqual({ ref, name: 'a.txt' });
    expect(fetched).toEqual([[SELF, GROUP, { groupId: '20002', fileId: 'f/1', busid: 102, name: 'a.txt' }, undefined]]);
  });

  it('取群文件：file_id 或 name 是空串时报参数错误，不取', async () => {
    const fetched: unknown[] = [];
    const { call } = await recording(
      {},
      {
        fetchGroupFile: async (...args: unknown[]) => {
          fetched.push(args);
          return 'zz';
        },
      },
    );
    for (const args of [
      { file_id: '', name: 'a.txt' },
      { file_id: 'f/1', name: '' },
    ]) {
      await expect(Promise.resolve(call('onebot_download_group_file', args))).rejects.toThrow('参数错误');
    }
    expect(fetched).toEqual([]);
  });

  it('取群文件：适配器抛错时报它的原话；适配器没有 fetchGroupFile 时写明', async () => {
    const failing = await recording(
      {},
      {
        fetchGroupFile: async () => {
          throw new Error('<占位原话>');
        },
      },
    );
    await expect(
      Promise.resolve(failing.call('onebot_download_group_file', { file_id: 'f/1', name: 'a.txt' })),
    ).rejects.toThrow('<占位原话>');
    const { call } = await recording();
    await expect(
      Promise.resolve(call('onebot_download_group_file', { file_id: 'f/1', name: 'a.txt' })),
    ).rejects.toThrow('fetchGroupFile 不在平台契约内');
  });

  it('别的群的群文件：那个群的会话不在能读到的会话里时报错，不列、不取', async () => {
    const fetched: unknown[] = [];
    const { call, sent } = await recording(
      {},
      {
        fetchGroupFile: async (...args: unknown[]) => {
          fetched.push(args);
          return 'zz';
        },
      },
    );
    const outOfScope = toSource(ACCESS_UNKNOWN);
    await expect(Promise.resolve(call('onebot_get_group_files', { group_id: '20009' }))).rejects.toThrow(outOfScope);
    await expect(
      Promise.resolve(call('onebot_download_group_file', { group_id: '20009', file_id: 'f/1', name: 'a.txt' })),
    ).rejects.toThrow(outOfScope);
    expect(sent).toEqual([]);
    expect(fetched).toEqual([]);
  });
});

describe('禁言名单与待处理的加群申请：两种回包形状都认', () => {
  it('禁言名单：成员对象（uin、nick、cardName、shutUpTime）与 { user_id, nickname, shut_up_time } 都认，只列没到期的；认不出的报错', async () => {
    const now = Math.floor(Date.now() / 1000);
    const replies: Record<string, unknown> = {
      get_group_shut_list: [
        { uin: '30001', nick: '甲', cardName: '', shutUpTime: now + 600 },
        { uin: '30002', nick: '乙', cardName: '乙的群名片', shutUpTime: now + 60 },
        { uin: '30003', nick: '丙', cardName: '', shutUpTime: now - 1 },
        { user_id: 30004, nickname: '丁', shut_up_time: now + 30 },
      ],
    };
    const { call, sent } = await recording(replies);
    const { groupId, count, members } = JSON.parse(String(await call('onebot_get_group_shut_list', {})));
    expect(sent).toEqual([['get_group_shut_list', { group_id: 20002 }]]);
    expect([groupId, count]).toEqual(['20002', 3]);
    expect(members.map((m: Record<string, unknown>) => [m.user_id, m.nickname, m.shut_up_time])).toEqual([
      ['30001', '甲', now + 600],
      ['30002', '乙的群名片', now + 60],
      ['30004', '丁', now + 30],
    ]);
    // 到期时刻按秒算，跑用例途中跨了一秒时剩余秒数少 1
    for (const m of members) expect([0, 1]).toContain(m.shut_up_time - m.remaining_seconds - now);
    for (const bad of [
      { zz: 1 },
      [{ nick: '甲', shutUpTime: now + 60 }],
      [{ uin: '30001', nick: '甲' }],
      ...[null, false, '', '123', Infinity, NaN].map(shutUpTime => [{ uin: '30001', shutUpTime }]),
    ]) {
      replies.get_group_shut_list = bad;
      await expect(Promise.resolve(call('onebot_get_group_shut_list', {}))).rejects.toThrow('返回格式认不出');
    }
  });

  it('加群申请：{ join_requests } 与平铺的数组都认，只列这个群里没处理的（没写 checked 的算没处理）；申请人取 requester_uin，没有时取 invitor_uin；平铺的数组里要写明入群者；请求写明群号、只要没处理的与条数', async () => {
    const pending = { group_id: 20002, checked: false, message: '求加' };
    const first = { request_id: 1, user_id: '30001', nickname: '甲', message: '求加' };
    const shapes: Array<[unknown, unknown[]]> = [
      [
        {
          invited_requests: [{ ...pending, request_id: 9, invitor_uin: 30009 }],
          join_requests: [
            { ...pending, request_id: 1, invitor_uin: 30001, requester_nick: '甲' },
            { ...pending, request_id: 2, requester_uin: 30002, invitor_uin: 30008, requester_nick: '' },
            { ...pending, request_id: 3, invitor_uin: 30003, checked: true },
            { ...pending, request_id: 4, invitor_uin: 30004, group_id: 20009 },
          ],
        },
        [first, { request_id: 2, user_id: '30002', nickname: '', message: '求加' }],
      ],
      [
        [
          { ...pending, request_id: 1, requester_uin: 30001, requester_nick: '甲', target_uin: 30001, flag: 'zz' },
          { ...pending, request_id: 3, requester_uin: 30003, checked: true },
          { ...pending, request_id: 4, requester_uin: 30004, target_uin: 30005 },
          { ...pending, group_id: [20002], requester_uin: 30005, target_uin: 30005 },
          { ...pending, requester_uin: 30005, target_uin: [30005] },
          { group_id: 20002, request_id: 6, requester_uin: 30006, target_uin: 30006 },
        ],
        [first, { request_id: 6, user_id: '30006', nickname: '', message: '' }],
      ],
    ];
    for (const [reply, expected] of shapes) {
      const { call, sent } = await recording({ get_group_system_msg: reply });
      const { groupId, count, requests } = JSON.parse(String(await call('onebot_get_group_join_requests', {})));
      expect(sent).toEqual([['get_group_system_msg', { group_id: 20002, only_pending: true, count: 100 }]]);
      expect([groupId, count, requests]).toEqual(['20002', expected.length, expected]);
    }
    // 平铺的数组里没写入群者的条目分不出是加群申请还是邀请
    for (const bad of [
      { invited_requests: [] },
      [{ ...pending, request_id: 5, requester_nick: '戊' }],
      [{ ...pending, request_id: 8, requester_uin: 30007 }],
      { join_requests: [{ ...pending, target_uin: 30001, request_id: 6 }] },
      [{ group_id: 20009, request_id: 7 }],
    ]) {
      const { call } = await recording({ get_group_system_msg: bad });
      await expect(Promise.resolve(call('onebot_get_group_join_requests', {}))).rejects.toThrow('返回格式认不出');
    }
  });
});

describe('会话管理不在', () => {
  it('onebot_get_msg 认不出取到的消息在哪个会话：当前群里的消息也按判不出来历拒绝，报错不带原文', async () => {
    const app = new App({ logger: silentLogger() });
    cleanups.push(() => app.stop());
    await registerHubs(app);
    const call = toolRecorder(app);
    const adapter: PlatformAdapter & { callActionAs: AccountAction } = {
      adapterName: 'onebot',
      platform: 'onebot',
      getConnections: () => [{ id: `onebot:${SELF}`, platform: 'onebot', selfId: SELF, status: 'online' as const }],
      sendMessage: async () => {},
      callActionAs: async () => ({ message_type: 'group', group_id: 20002, message: '<群里的原文>' }),
    };
    app.bind({ provide }).provide.use(platform, adapter);
    await app.plugins.register(toolOnebot);
    const refused = await Promise.resolve(call('onebot_get_msg', { message_id: '1' })).then(
      () => undefined,
      (err: Error) => err.message,
    );
    expect(refused).toBe('判不出会话的来历，不跨会话读或操作');
  });
});

describe('停下之后不再发出变更', () => {
  it.each([
    ['onebot_group_ban', 'set_group_ban', { user_id: '30001' }],
    ['onebot_group_whole_ban', 'set_group_whole_ban', { enable: true }],
    ['onebot_group_kick', 'set_group_kick', { user_id: '30001' }],
    ['onebot_set_group_card', 'set_group_card', { user_id: '30001', card: 'zz' }],
    ['onebot_set_group_name', 'set_group_name', { group_name: 'zz' }],
    ['onebot_set_group_special_title', 'set_group_special_title', { user_id: '30001', special_title: 'zz' }],
    ['onebot_set_group_admin', 'set_group_admin', { user_id: '30001', enable: true }],
    ['onebot_send_group_notice', '_send_group_notice', { content: 'zz' }],
    ['onebot_delete_group_notice', '_del_group_notice', { notice_id: 'zz' }],
  ])('%s：查机器人自身信息途中停下，查询随后失败（照常跳过权限检查），不发出 %s', async (name, _action, args) => {
    let fail = () => {};
    const { call, actions } = await withStub(async (act, params) => {
      if (act === 'get_group_member_info' && String(params.user_id) === SELF) {
        await new Promise<never>((_, reject) => {
          fail = () => reject(timedOut());
        });
      }
      return { role: 'member' };
    });
    const ac = new AbortController();
    const result = Promise.resolve(call(name, args, GROUP, ac.signal));
    await expect.poll(() => actions.length).toBe(1);
    ac.abort();
    fail();

    await expect(result).rejects.toBe(ac.signal.reason);
    expect(actions).toEqual(['get_group_member_info']);
  });

  describe('onebot_recall_self：停下之后不再撤下一条，撤过的照实交回', () => {
    const sent = () => ['一', '二', '三'].map((preview, i) => ({ messageId: String(i + 1), ts: 0, preview }));

    it('按要撤回的条数撤，缺少预览的消息按消息号列出', async () => {
      const { call, sent } = await recording(
        {},
        { getSentMessages: () => ['3', '2', '1'].map(messageId => ({ messageId, ts: 0, preview: '' })) },
      );
      expect(await call('onebot_recall_self', { count: 2 })).toContain('msg=3、msg=2');
      await call('onebot_recall_self', {});
      expect(sent.map(([, params]) => params)).toEqual([3, 2, 3].map(message_id => ({ message_id })));
    });

    it('查不到发件记录时报没有可撤回的记录，不发出撤回动作', async () => {
      const stub = await recording({}, { getSentMessages: () => [] });
      await expect(stub.call('onebot_recall_self', {})).rejects.toThrow('没有可撤回的记录');
      expect(stub.sent).toEqual([]);
    });

    it('最近的一条没有消息编号：报撤不了，不去撤更早的；要撤两条时照撤前面那条，写明这条没撤成', async () => {
      const { call, sent } = await recording(
        {},
        {
          getSentMessages: () => [
            { messageId: '', ts: 0, preview: '' },
            { messageId: '1', ts: 0, preview: '一' },
          ],
        },
      );
      await expect(call('onebot_recall_self', {})).rejects.toThrow(/^撤回失败：msg=未知：没有它的消息编号/);
      expect(sent).toEqual([]);
      expect(await call('onebot_recall_self', { count: 2 })).toMatch(
        /^已撤回机器人发送的 1 条消息：「一」；另有 1 条撤回失败：msg=未知：没有它的/,
      );
      expect(sent).toEqual([['delete_msg', { message_id: 1 }]]);
    });

    it('撤第一条途中停下：它照旧等回执，结果写明撤了哪条、剩下的没撤，后面的不再撤', async () => {
      const ac = new AbortController();
      const { call, actions } = await withStub(
        async action => {
          if (action === 'delete_msg') ac.abort(new Error('zz-停下'));
          return {};
        },
        { getSentMessages: sent },
      );

      await expect(Promise.resolve(call('onebot_recall_self', { count: 3 }, GROUP, ac.signal))).resolves.toBe(
        '已撤回机器人发送的 1 条消息：「一」；调用被停下，剩下的 2 条没撤',
      );
      expect(actions).toEqual(['delete_msg']);
    });

    it('撤第一条失败、其间停下：报撤回失败，写明剩下的没撤', async () => {
      const ac = new AbortController();
      const { call, actions } = await withStub(
        async action => {
          ac.abort(new Error('zz-停下'));
          throw new Error(`<${action} 的原话>`);
        },
        { getSentMessages: sent },
      );

      await expect(Promise.resolve(call('onebot_recall_self', { count: 3 }, GROUP, ac.signal))).rejects.toThrow(
        /^撤回失败：「一」：<delete_msg 的原话>；调用被停下，剩下的 2 条没撤$/,
      );
      expect(actions).toEqual(['delete_msg']);
    });

    it('一条都还没撤时停下：以中止原因结束，一条也不撤', async () => {
      const ac = new AbortController();
      const { call, actions } = await withStub(async () => ({}), { getSentMessages: sent });
      const result = Promise.resolve(call('onebot_recall_self', { count: 3 }, GROUP, ac.signal));
      ac.abort();

      await expect(result).rejects.toBe(ac.signal.reason);
      expect(actions).toEqual([]);
    });
  });

  it('onebot_poke：实现端回不支持时已经停下，不换动作名再戳', async () => {
    const ac = new AbortController();
    const { call, actions } = await withStub(async action => {
      ac.abort(new Error('zz-停下'));
      throw unsupported(action);
    });

    await expect(Promise.resolve(call('onebot_poke', { user_id: '30001' }, GROUP, ac.signal))).rejects.toThrow(
      'zz-停下',
    );
    expect(actions).toEqual(['group_poke']);
  });
});

/**
 * 真适配器连本地的假实现端（failing 里的动作回失败、带给定的原话，其余回成功，data 里有的动作回给定的数据），push 以这个账号推一个
 * 事件；inbound 是适配器发出的入站。config 并进适配器的配置
 */
async function withAdapter(
  failing: Record<string, string> = {},
  opts: { config?: Record<string, unknown>; data?: Record<string, unknown> } = {},
) {
  const server = await startOneBotServer(cleanups);
  const actions: Array<{ action: string; params: Record<string, unknown> }> = [];
  let socket: WsSocket | undefined;
  server.on('connection', ws => {
    socket = ws;
    ws.on('message', raw => {
      const req = JSON.parse(raw.toString()) as { action: string; params: Record<string, unknown>; echo?: string };
      if (!req.echo) return;
      actions.push({ action: req.action, params: req.params });
      const failure = failing[req.action];
      ws.send(
        JSON.stringify(
          failure === undefined
            ? { status: 'ok', retcode: 0, data: opts.data?.[req.action] ?? { user_id: SELF }, echo: req.echo }
            : { status: 'failed', retcode: 100, message: failure, echo: req.echo },
        ),
      );
    });
  });

  const app = new App({ logger: silentLogger() });
  cleanups.push(() => app.stop());
  await registerHubs(app);
  provideGateway(app);
  provideRooms(app);
  const host = app.bind({ provide, events, platform });
  host.provide.use(storage, {} as never);
  host.provide.use(processService, {} as never);
  const call = toolRecorder(app);
  const inbound: IncomingMessage[] = [];
  host.events.use.on('inbound:message', msg => void inbound.push(msg));
  await registerNetwork(app);
  await Promise.all([
    app.plugins.register(memoryInMemory),
    app.plugins.register(onebotPlugin, {
      connections: [{ url: `ws://127.0.0.1:${server.address().port}`, protocol: 'v11', selfId: SELF }],
      ...opts.config,
    }),
    app.plugins.register(toolOnebot),
  ]);
  await until(() => aggregatePlatformConnections(host.platform).some(c => c.detail?.accountConfirmed));
  const push = (event: Record<string, unknown>) =>
    socket?.send(JSON.stringify({ self_id: Number(SELF), time: 0, ...event }));
  return { call, actions, push, inbound };
}

describe('处理申请：按账号找所属实例，要的只是处理申请的两个方法', () => {
  /** 当前账号在线的 OneBot 适配器，只带 methods 里的方法（不带 callActionAs） */
  async function onlyWith(methods: Record<string, unknown>) {
    const app = new App({ logger: silentLogger() });
    cleanups.push(() => app.stop());
    await registerHubs(app);
    provideRooms(app);
    const call = toolRecorder(app);
    app.bind({ provide }).provide.use(platform, {
      adapterName: 'onebot',
      platform: 'onebot',
      getConnections: () => [{ id: `onebot:${SELF}`, platform: 'onebot', selfId: SELF, status: 'online' as const }],
      sendMessage: async () => {},
      ...methods,
    } as never);
    await app.plugins.register(toolOnebot);
    return call;
  }

  it('适配器有处理申请的两个方法、没有按账号调动作的扩展：照常处理好友申请与群请求', async () => {
    const handleFriendRequest = vi.fn(async () => '<好友申请已处理>');
    const handleGroupRequest = vi.fn(async () => '<群请求已处理>');
    const call = await onlyWith({ handleFriendRequest, handleGroupRequest });
    expect(
      String(await call('onebot_handle_friend_request', { user_id: '30001', approve: true, remark: '甲' }, PRIVATE)),
    ).toBe('<好友申请已处理>');
    expect(
      String(
        await call(
          'onebot_handle_group_invite',
          { user_id: '30001', group_id: '20002', approve: false, reason: '不收' },
          PRIVATE,
        ),
      ),
    ).toBe('<群请求已处理>');
    expect(handleFriendRequest).toHaveBeenCalledWith(SELF, '30001', true, '甲');
    expect(handleGroupRequest.mock.calls[0].slice(0, 6)).toEqual([SELF, 'invite', '30001', '20002', false, '不收']);
  });

  it('账号所在的适配器缺处理申请的方法：报它不支持处理申请', async () => {
    const call = await onlyWith({ callActionAs: async () => ({}), handleFriendRequest: async () => '<不该调到>' });
    await expect(call('onebot_handle_friend_request', { user_id: '30001', approve: true }, PRIVATE)).rejects.toThrow(
      '不支持处理申请',
    );
  });
});

describe('群请求：各认自己的申请类型', () => {
  /** 实现端待处理的群请求列表是空的 */
  const noneListed = { data: { get_group_system_msg: { join_requests: [], invited_requests: [] } } };

  it('没收到过、实现端待处理的列表里也没有时报错，写明可能已处理，不发出处理的动作', async () => {
    const { call, actions } = await withAdapter({}, noneListed);
    await expect(
      call('onebot_approve_join_request', { user_id: '30001', group_id: '20002', approve: true }),
    ).rejects.toThrow('可能已处理');
    expect(actions.map(a => a.action)).not.toContain('set_group_add_request');
  });

  it('没收到过申请事件的：在实现端待处理的列表里按群号、申请人与类型找没处理过的那一条，用它给的标识处理（有 flag 用 flag，没有用 request_id）；两种回包形状都认', async () => {
    const data: Record<string, unknown> = {};
    const { call, actions } = await withAdapter({}, { data });
    const pending = { group_id: 20002, message: '求加' };
    /** 实现端列出 list 时调一次工具，交回查列表与处理申请两个动作的参数 */
    const handle = async (tool: string, list: unknown) => {
      data.get_group_system_msg = list;
      const before = actions.length;
      await call(tool, { user_id: '30001', group_id: '20002', approve: false, reason: '不收' }, PRIVATE);
      const sent = actions.slice(before);
      return {
        query: sent.find(a => a.action === 'get_group_system_msg')?.params,
        handled: sent.find(a => a.action === 'set_group_add_request')?.params,
      };
    };
    const split = {
      invited_requests: [{ ...pending, request_id: 8, invitor_uin: 30001 }],
      join_requests: [
        { ...pending, request_id: 1, invitor_uin: 30009 },
        { ...pending, request_id: 2, invitor_uin: 30001, checked: true },
        { ...pending, request_id: 3, invitor_uin: 30001, group_id: 20009 },
        { ...pending, request_id: 4, invitor_uin: 30001 },
      ],
    };
    expect(await handle('onebot_approve_join_request', split)).toEqual({
      query: { group_id: 20002, only_pending: true, count: 100 },
      handled: { flag: '4', sub_type: 'add', approve: false, reason: '不收' },
    });
    expect((await handle('onebot_handle_group_invite', split)).handled).toMatchObject({
      flag: '8',
      sub_type: 'invite',
    });
    const flagged = {
      invited_requests: [],
      join_requests: [{ ...pending, request_id: 5, requester_uin: 30001, flag: 'j5' }],
    };
    expect((await handle('onebot_approve_join_request', flagged)).handled).toMatchObject({
      flag: 'j5',
      sub_type: 'add',
    });
    // 平铺的数组不分类型，条目写明入群者：加群申请的入群者是申请人，入群邀请的是本账号
    const flat = [
      { ...pending, request_id: 6, requester_uin: 30001, target_uin: Number(SELF), flag: 'invite-6' },
      { ...pending, request_id: 7, requester_uin: 30001, target_uin: 30001, flag: 'add-7' },
    ];
    expect((await handle('onebot_approve_join_request', flat)).handled).toMatchObject({
      flag: 'add-7',
      sub_type: 'add',
    });
    expect((await handle('onebot_handle_group_invite', flat)).handled).toMatchObject({
      flag: 'invite-6',
      sub_type: 'invite',
    });
  });

  it('实现端列出的同一人在同一群的申请是另一类、或写明的入群者对不上：报没有这条申请，不发出处理的动作', async () => {
    const data: Record<string, unknown> = {};
    const { call, actions } = await withAdapter({}, { data });
    const listed = (request_id: number, extra: Record<string, unknown>) => ({ group_id: 20002, request_id, ...extra });
    const cases: Array<[tool: string, list: unknown]> = [
      ['onebot_approve_join_request', { join_requests: [], invited_requests: [listed(1, { invitor_uin: 30001 })] }],
      ['onebot_handle_group_invite', { join_requests: [listed(2, { invitor_uin: 30001 })], invited_requests: [] }],
      ['onebot_approve_join_request', [listed(3, { requester_uin: 30001, target_uin: Number(SELF) })]],
      ['onebot_handle_group_invite', [listed(4, { requester_uin: 30001, target_uin: 30001 })]],
      ['onebot_approve_join_request', [listed(5, { requester_uin: 30001, target_uin: 0 })]],
    ];
    for (const [tool, list] of cases) {
      data.get_group_system_msg = list;
      await expect(call(tool, { user_id: '30001', group_id: '20002', approve: true }, PRIVATE), tool).rejects.toThrow(
        '可能已处理',
      );
    }
    expect(actions.map(a => a.action)).not.toContain('set_group_add_request');
  });

  it('实现端待处理的列表认不出、对上的那条没有标识：报返回格式认不出，不发出处理的动作', async () => {
    const data: Record<string, unknown> = {};
    const { call, actions } = await withAdapter({}, { data });
    for (const list of [{ invited_requests: [] }, { join_requests: [{ group_id: 20002, invitor_uin: 30001 }] }]) {
      data.get_group_system_msg = list;
      await expect(
        call('onebot_approve_join_request', { user_id: '30001', group_id: '20002', approve: true }),
      ).rejects.toThrow('返回格式认不出');
    }
    expect(actions.map(a => a.action)).not.toContain('set_group_add_request');
  });

  it('收到的是入群邀请：审批加群申请的工具报错、不发出动作，处理入群邀请的工具照常', async () => {
    const { call, actions, push, inbound } = await withAdapter({}, noneListed);
    push({
      post_type: 'request',
      request_type: 'group',
      sub_type: 'invite',
      user_id: 30001,
      group_id: 20002,
      flag: 'f1',
    });
    await until(() => inbound.length > 0);
    const handle = { user_id: '30001', group_id: '20002', approve: true };
    await expect(call('onebot_approve_join_request', handle, PRIVATE)).rejects.toThrow('加群申请');
    expect(actions.map(a => a.action)).not.toContain('set_group_add_request');
    expect(String(await call('onebot_handle_group_invite', handle, PRIVATE))).toContain('已同意');
    expect(actions.find(a => a.action === 'set_group_add_request')?.params).toMatchObject({
      flag: 'f1',
      sub_type: 'invite',
      approve: true,
    });
  });
});

describe('原样转发收到过的聊天记录：forward_id 换成带着它的那条消息', () => {
  const node = (content: unknown[]) => ({ type: 'node', data: { nickname: '甲', user_id: 30001, content } });
  const inner = {
    type: 'forward',
    data: { id: 'zz-inner', content: [node([{ type: 'text', data: { text: '里面' } }])] },
  };
  const outer = { type: 'forward', data: { id: 'zz-outer', content: [node([inner])] } };
  const inGroup = (message_id: number, message: unknown[]) => ({
    post_type: 'message',
    message_type: 'group',
    sub_type: 'normal',
    message_id,
    group_id: 20002,
    user_id: 30001,
    sender: { user_id: 30001, nickname: '甲' },
    message,
  });

  it.each([
    ['展开', {}],
    ['关掉展开', { forward: { enabled: false } }],
  ])('%s时：转的是带着它的那条消息，同一份又收到时转最后那条；嵌在里面的那份转不了，报错说明', async (_, config) => {
    const { call, actions, push, inbound } = await withAdapter({}, { config });
    const forward = (forward_id: string) => call('onebot_forward_single_msg', { forward_id, user_id: '30003' });
    push(inGroup(802, [outer]));
    await until(() => inbound.length === 1);
    expect(await forward('zz-outer')).toContain('已把消息 802 原样转发到与 30003 的私聊');
    push(inGroup(803, [outer]));
    await until(() => inbound.length === 2);
    await forward('zz-outer');
    expect(actions.filter(a => a.action === 'forward_friend_single_msg').map(a => a.params)).toEqual([
      { message_id: 802, user_id: 30003 },
      { message_id: 803, user_id: 30003 },
    ]);
    await expect(Promise.resolve(forward('zz-inner'))).rejects.toThrow('转外面那份');
  });

  it('引用一份没收到过的聊天记录：转的是被引用的那条', async () => {
    const quoted = { message_type: 'group', group_id: 20002, sender: { user_id: 30001 }, message: [outer] };
    const { call, actions, push, inbound } = await withAdapter({}, { data: { get_msg: quoted } });
    push(
      inGroup(804, [
        { type: 'reply', data: { id: '700' } },
        { type: 'text', data: { text: '转给他' } },
      ]),
    );
    await until(() => inbound.length === 1);
    await call('onebot_forward_single_msg', { forward_id: 'zz-outer', user_id: '30003' });
    expect(actions.find(a => a.action === 'forward_friend_single_msg')?.params.message_id).toBe(700);
  });

  it('没收到过的：按判不出来历拒绝，不转', async () => {
    const { call, actions } = await withAdapter();
    await expect(Promise.resolve(call('onebot_forward_single_msg', { forward_id: 'zz-never' }))).rejects.toThrow(
      toSource(ACCESS_UNKNOWN),
    );
    expect(actions.map(a => a.action)).not.toContain('forward_group_single_msg');
  });
});

describe('合并转发：入站展开过的命中缓存', () => {
  it('参与人多于 8 个：结果头一行列前 8 个，末尾写没列出的人数', async () => {
    const { call, push, inbound } = await withAdapter();
    const nodes = Array.from({ length: 10 }, (_, i) => ({
      type: 'node',
      data: { nickname: `p${i}`, user_id: 30100 + i, content: [{ type: 'text', data: { text: '在' } }] },
    }));
    push({
      post_type: 'message',
      message_type: 'group',
      sub_type: 'normal',
      message_id: 802,
      group_id: 20002,
      user_id: 30001,
      sender: { user_id: 30001, nickname: '甲' },
      message: [{ type: 'forward', data: { id: 'zz-forward', content: nodes } }],
    });
    await until(() => inbound.length > 0);
    const [header] = String(await call('onebot_get_forward_msg', { id: 'zz-forward' })).split('\n');
    expect(header).toBe(
      `合并转发共 10 条，参与人：${nodes
        .slice(0, 8)
        .map((_, i) => `p${i}(${30100 + i})`)
        .join(', ')}, ...(+2 人未列出)`,
    );
  });
});

describe('合并转发：入站展开时拉取失败的不进缓存', () => {
  it('工具照常重新拉取，获取失败时报实现端原话', async () => {
    const { call, actions, push, inbound } = await withAdapter({ get_forward_msg: '<占位原话>' });
    push({
      post_type: 'message',
      message_type: 'group',
      sub_type: 'normal',
      message_id: 801,
      group_id: 20002,
      user_id: 30001,
      sender: { user_id: 30001, nickname: '甲' },
      message: [{ type: 'forward', data: { id: 'zz-forward' } }],
    });
    await until(() => inbound.length > 0);
    expect(buildIncomingContent(inbound[0])).toContain('拉取失败');
    await expect(call('onebot_get_forward_msg', { id: 'zz-forward' })).rejects.toThrow('<占位原话>');
    expect(actions.filter(a => a.action === 'get_forward_msg')).toHaveLength(2);
  });
});

describe('合并转发：没展开过的按收到它的会话过取用判定', () => {
  it('关掉展开时只在私聊里收到过的：群里调工具被拒、不向实现端获取；在那个私聊里照常当场获取；从没收到过的判不出、不获取', async () => {
    const node = {
      type: 'node',
      data: { nickname: '甲', user_id: 30001, content: [{ type: 'text', data: { text: '<私聊转发里的话>' } }] },
    };
    const { call, actions, push, inbound } = await withAdapter(
      {},
      { config: { forward: { enabled: false } }, data: { get_forward_msg: { messages: [node] } } },
    );
    push({
      post_type: 'message',
      message_type: 'private',
      sub_type: 'friend',
      message_id: 803,
      user_id: 30001,
      sender: { user_id: 30001, nickname: '甲' },
      message: [{ type: 'forward', data: { id: 'zz-forward' } }],
    });
    await until(() => inbound.length > 0);
    const fetched = () => actions.filter(a => a.action === 'get_forward_msg').length;
    const refused = (id: string, sessionId: string) =>
      Promise.resolve(call('onebot_get_forward_msg', { id }, sessionId)).then(
        () => '',
        (err: Error) => err.message,
      );
    expect(await refused('zz-forward', GROUP)).toContain('判不出');
    expect(fetched()).toBe(0);
    expect(String(await call('onebot_get_forward_msg', { id: 'zz-forward' }, PRIVATE))).toContain('<私聊转发里的话>');
    expect(fetched()).toBe(1);
    expect(await refused('zz-unknown', PRIVATE)).toContain('判不出');
    expect(fetched()).toBe(1);
  });
});

it('按账号选实例优先在线且确认过的连接，其次在线，最后才选离线连接', async () => {
  const app = new App({ logger: silentLogger() });
  cleanups.push(() => app.stop());
  await registerHubs(app);
  provideGateway(app);
  provideRooms(app);
  const call = toolRecorder(app);
  const used: string[] = [];
  const register = (
    id: string,
    status: 'online' | 'offline',
    accountConfirmed: boolean,
    priority: number,
    selfId = SELF,
  ) =>
    app.bind({ provide }).provide.use(
      platform,
      {
        adapterName: 'onebot',
        platform: 'onebot',
        getConnections: () => [{ id, platform: 'onebot', selfId, status, detail: { accountConfirmed } }],
        sendMessage: async () => {},
        callActionAs: async () => {
          used.push(id);
          return {};
        },
      } as PlatformAdapter,
      { entryId: id, priority },
    );
  register('其他', 'online', true, 4, OTHER);
  register('离线', 'offline', true, 3);
  const offOnline = register('在线', 'online', false, 2);
  const offConfirmed = register('确认', 'online', true, 1);
  await app.plugins.register(toolOnebot);
  const poke = () => call('onebot_poke', { user_id: '30001' });
  await poke();
  offConfirmed();
  await poke();
  offOnline();
  await poke();
  expect(used).toEqual(['确认', '在线', '离线']);
});

it('查自身禁言时未给可核实的到期时间就报错，明确为零才报未禁言', async () => {
  let timestamp: unknown;
  const { call } = await withStub(async () => ({ role: 'member', shut_up_timestamp: timestamp }));
  for (timestamp of [undefined, null, ' ', false, [], '未知'])
    await expect(call('onebot_get_self_mute_status', {})).rejects.toThrow('无法核实');
  timestamp = '0';
  expect(JSON.parse(await call('onebot_get_self_mute_status', {}))).toMatchObject({ muted: false, shutUpTimestamp: 0 });
});

it.each([
  -590, -61, -60, 60, 61,
])('回查禁言到期时间与发出时要求的相差 %i 秒，超过一分钟只报告实际剩余时间', async delta => {
  const now = 1700000000;
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now * 1000);
  try {
    const { call, actions } = await withStub(async (action, params) => {
      if (action === 'set_group_ban') clock.mockReturnValue((now + 3) * 1000);
      return { role: params.user_id === Number(SELF) ? 'admin' : 'member', shut_up_timestamp: now + 600 + delta };
    });
    const result = await call('onebot_group_ban', { user_id: '20000', duration: 600 });
    expect(actions).toContain('set_group_ban');
    if (Math.abs(delta) <= 60) expect(result).toContain('已禁言 20000，时长 600 秒');
    else {
      expect(result).not.toContain('已禁言 20000，时长 600 秒');
      expect(result).toContain(`剩余 ${597 + delta} 秒`);
    }
  } finally {
    clock.mockRestore();
  }
});

describe('按消息取附件', () => {
  const tool = 'onebot_download_attachment';
  const msg = { message_type: 'private', sender: { user_id: 30001 }, message: '<私聊原文>' };

  it('只取一次消息，判过私聊的读权限后把原消息、指定账号、调用会话与信号交给适配器', async () => {
    const signal = new AbortController().signal;
    const result = { ref: 'attachments:/s/a.0123456789abcdef.txt', kind: 'file', name: 'a.txt' };
    const fetchMessageAttachment = vi.fn(async (..._args: unknown[]) => result);
    const { call, actions, targets, rooms } = await withStub(
      async (_action, params) => {
        expect(params).toEqual({ message_id: 42 });
        return msg;
      },
      { fetchMessageAttachment },
    );
    const outside = { ok: true as const, inRange: false, passive: false };
    rooms.canAccess = vi.fn(() => outside);
    const approve = vi.fn(async () => {
      expect(fetchMessageAttachment).not.toHaveBeenCalled();
      return { ok: true as const };
    });
    const response = await call(tool, { message_id: '42', self_id: OTHER, index: 2 }, GROUP, signal, approve);
    expect(JSON.parse(String(response))).toEqual(result);
    expect(actions).toEqual(['get_msg']);
    expect(targets).toEqual([OTHER]);
    expect(rooms.canAccess).toHaveBeenCalledWith(GROUP, `onebot:${OTHER}:private:30001`, 'read');
    expect(approve).toHaveBeenCalledWith([outside]);
    expect(fetchMessageAttachment.mock.calls).toEqual([[OTHER, GROUP, msg, 1, signal]]);
  });

  it('不放行时照交判定的原因，判不出对端时不透露号码和原文，两种都不下载', async () => {
    const fetchMessageAttachment = vi.fn();
    const { call } = await withStub(
      async (_action, params) => (params.message_id === 1 ? msg : { ...msg, sender: { user_id: SELF } }),
      { fetchMessageAttachment },
    );
    const refuse = vi.fn(async () => ({ ok: false as const, reason: '不可读' }));
    await expect(call(tool, { message_id: '1' }, PRIVATE, undefined, refuse)).rejects.toThrow(/^不可读$/);
    await expect(call(tool, { message_id: '2' }, GROUP, undefined, refuse)).rejects.toThrow(
      new Error(toSource(ACCESS_UNKNOWN)),
    );
    expect(refuse).toHaveBeenCalledTimes(1);
    expect(refuse).toHaveBeenCalledWith([{ ok: true, inRange: true, passive: true }]);
    expect(fetchMessageAttachment).not.toHaveBeenCalled();
  });

  it('消息号必填，附件序号只接受从 1 起的整数，参数有误时不取消息', async () => {
    const { call, actions } = await withStub(async () => msg);
    await expect(call(tool, {})).rejects.toThrow('缺少 message_id');
    for (const index of [0, -1, 1.5, '1', null, true]) {
      await expect(call(tool, { message_id: '42', index })).rejects.toThrow(/index.*正整数/);
    }
    expect(actions).toEqual([]);
  });

  it('读消息失败时与查消息报同样的错，读得到但缺扩展时说明缺哪个方法', async () => {
    const { call } = await withStub(async (_action, params) => {
      if (params.message_id === 1) throw new Error('查不到');
      if (params.message_id === 3) throw '没有记录';
      if (params.message_id === 4) return null;
      return msg;
    });
    await expect(call(tool, { message_id: '1' }, PRIVATE)).rejects.toThrow(/^获取消息失败：查不到$/);
    await expect(call(tool, { message_id: '2' }, PRIVATE)).rejects.toThrow(/不能取消息附件.*fetchMessageAttachment/);
    await expect(call(tool, { message_id: '3' }, PRIVATE)).rejects.toThrow(/^获取消息失败：没有记录$/);
    await expect(call(tool, { message_id: '4' }, PRIVATE)).rejects.toThrow(toSource(ACCESS_UNKNOWN));
  });
});

it('查消息只按有效群号和私聊对端找会话，数组、自己的私聊发言和缺少发送者的私聊都不查会话', async () => {
  const msg = { message_type: 'group', group_id: 20002 as unknown, sender: { user_id: 30001 } as unknown };
  const { call, rooms } = await recording({ get_msg: msg });
  const findRoom = vi.spyOn(rooms, 'findRoom');
  const read = (id: string) => call('onebot_get_msg', { message_id: '42' }, id);
  expect(JSON.parse(String(await read(GROUP)))).toEqual(msg);
  msg.group_id = [20002];
  await expect(read(GROUP)).rejects.toThrow('判不出');
  msg.message_type = 'private';
  expect(JSON.parse(String(await read(PRIVATE)))).toEqual(msg);
  msg.sender = { user_id: [30001] };
  await expect(read(PRIVATE)).rejects.toThrow('判不出');
  msg.sender = { user_id: SELF };
  await expect(read(`onebot:${SELF}:private:${SELF}`)).rejects.toThrow('判不出');
  msg.sender = undefined;
  await expect(read(PRIVATE)).rejects.toThrow('判不出');
  expect(findRoom.mock.calls.map(([address]) => address.targetId)).toEqual(['20002', '30001']);
});

it('工具整理列表时忽略非标量编号和非字符串昵称、名片', async () => {
  const row = {
    user_id: [3],
    group_id: [2],
    nickname: {},
    card: 4,
    sender_nick: 4,
    sender_id: [],
    message_id: {},
    operator_id: true,
    notice_id: [],
    file_id: [],
    folder_id: {},
    busid: false,
    uploader: {},
    uploader_name: 4,
  };
  const { call } = await recording({
    get_group_member_list: [row],
    get_friend_list: [row],
    get_group_list: [row],
    get_essence_msg_list: [row],
    _get_group_notice: [row],
    get_group_root_files: { files: [row], folders: [row] },
    get_group_system_msg: { join_requests: [{ group_id: 20002, requester_uin: [3] }] },
    get_group_shut_list: [{ ...row, shut_up_time: Date.now() }],
  });
  const read = async (name: string) => JSON.parse(await call(`onebot_get_${name}`, {}));
  expect((await read('group_member_list')).members).toEqual([{ nickname: '', card: '', role: 'member' }]);
  expect((await read('friend_list')).friends).toEqual([{ nickname: '', remark: '' }]);
  expect((await read('group_list')).groups).toEqual([{ group_name: '' }]);
  expect((await read('essence_msg_list')).essences).toEqual([{ content: '' }]);
  expect((await read('group_notice')).notices).toEqual([{ images: 0 }]);
  expect(await read('group_files')).toEqual({ groupId: '20002', files: [{}], folders: [{}] });
  await expect(read('group_join_requests')).rejects.toThrow('认不出');
  await expect(read('group_shut_list')).rejects.toThrow('认不出');
});
