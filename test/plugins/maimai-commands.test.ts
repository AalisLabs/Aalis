import { afterEach, describe, expect, it, vi } from 'vitest';
import { commands as commandsService } from '../../packages/api-commands/src/index.js';
import { gateway } from '../../packages/api-gateway/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { type SessionInfo, sessionManager } from '../../packages/api-session-manager/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import type { CommandRegistry } from '../../packages/plugin-commands/src/commands.js';
import commandsPlugin from '../../packages/plugin-commands/src/index.js';
import maimaiPlugin from '../../packages/plugin-maimai/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { isTextRef, resolveText, toSource } from '../../packages/schema-i18n/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { storedRoom } from '../fixtures/rooms.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { toolRequest } from '../fixtures/tool-call.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// /maimai 的帮助由指令系统生成：裸敲 /maimai 回的就是 /help maimai，查询目标与条数是带说明的位置参数，
// 不再手写一份帮助、也不把用法写进描述。recent 的条数跟在任何一种查询目标后面都生效。
// 失败回复写出了什么事与怎么办：查分器不认凭据写去改 developerToken，连不上写稍后再试；
// 绑定与解绑分开写「没有记忆后端」与「认不出发消息的人」两种原因。没有 memory 插件，记忆后端即缺席。
// 没绑定时按调用者的 QQ 号查只在一对一的聊天窗口里：按会话管理记下的字段判（子会话取根会话的），不看会话 id 的写法。
// ════════════════════════════════════════════════════════════

const apps: App[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const app of apps.splice(0)) await app.stop();
});

/** sessionId 是指令所在的会话；sessions 是会话管理里的记录（只用 getSession），不给时不装会话管理 */
async function setup(sessionId = 'onebot:10000:group:20001', sessions?: SessionInfo[]) {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, commands: commandsService });
  host.provide.use(gateway, { ingressMessage: async () => {}, dispatchOutbound: async () => {} });
  if (sessions) {
    const table = new Map(sessions.map(s => [s.id, s]));
    host.provide.use(sessionManager, { getSession: (id: string) => table.get(id) } as never);
  }
  await app.plugins.register(commandsPlugin, {});
  await registerNetwork(app);
  await app.plugins.register(maimaiPlugin, { developerToken: 'tok', enableTools: false });
  const registry = host.commands.use as unknown as CommandRegistry;
  /**
   * 谁发的：speaker 是 QQ 30001 敲的；anonymous 是会话认不出发消息的人（没有 userId，这一轮没有人）；injected 是
   * 30001 建的定时任务注入的（没有物理发言者，这一轮的人是他）
   */
  return async (line: string, who: 'speaker' | 'anonymous' | 'injected' = 'speaker'): Promise<string> => {
    const parsed = registry.parseCommand(line);
    if (!parsed) throw new Error(`不是指令: ${line}`);
    const out = toSource(
      await registry.run(parsed.name, {
        sessionId,
        platform: 'onebot',
        userId: who === 'speaker' ? '30001' : undefined,
        people: who === 'anonymous' ? [] : [{ platform: 'onebot', userId: '30001' }],
        args: parsed.args,
        raw: parsed.raw,
      }),
    );
    return String(out);
  };
}

describe('/maimai 的帮助', () => {
  it('裸敲 /maimai 回的就是 /help maimai：列出子指令', async () => {
    const run = await setup();
    const help = await run('/help maimai');
    expect(await run('/maimai')).toBe(help);
    expect(help.split('\n')[0]).toBe('/maimai — 舞萌 DX 查分。绑定好友码后，info、b50、recent 可以不写查询目标');
    for (const line of [
      '- /maimai b50 — 查询 Best 50',
      '- /maimai bind — 绑定你的好友码',
      '- /maimai info — 查询玩家信息',
      '- /maimai recent — 查询最近游玩',
      '- /maimai song — 搜索曲目',
      '- /maimai unbind — 解绑你的好友码',
    ]) {
      expect(help).toContain(line);
    }
  });

  it('查询目标与条数是带说明的位置参数', async () => {
    const run = await setup();
    expect(await run('/help maimai recent')).toBe(
      [
        '/maimai recent — 查询最近游玩',
        '',
        '用法：/maimai recent [target] [count]',
        '',
        '参数：',
        '- [target]：好友码，或 qq:QQ 号；不写时查你绑定的好友码，OneBot 私聊里没绑定时按你的 QQ 号查',
        '- [count]：显示几条，默认 10，最多 50',
      ].join('\n'),
    );
  });
});

describe('/maimai recent 的条数', () => {
  it('跟在 qq: 目标后面也生效', async () => {
    const recents = Array.from({ length: 12 }, (_, i) => ({
      id: i,
      level_index: 3,
      achievements: 100,
      dx_score: 0,
      type: 'dx',
      play_time: `2026-10-0${(i % 9) + 1}`,
    }));
    vi.stubGlobal('fetch', (async (url: string) => {
      const data = url.includes('/player/qq/123') ? { name: 'p', rating: 1, friend_code: 456 } : recents;
      return new Response(JSON.stringify({ success: true, data }), { status: 200 });
    }) as unknown as typeof fetch);
    const run = await setup();
    expect(await run('/maimai recent qq:123 5')).toContain('最近 5 条游玩记录');
    expect(await run('/maimai recent qq:123')).toContain('最近 10 条游玩记录');
  });
});

describe('/maimai 的失败回复', () => {
  it('查分器不认开发者凭据（401、403）：写明去改 developerToken', async () => {
    for (const status of [401, 403]) {
      vi.stubGlobal(
        'fetch',
        (async () =>
          new Response(JSON.stringify({ success: false, message: 'invalid token' }), {
            status,
          })) as unknown as typeof fetch,
      );
      const run = await setup();
      expect(await run('/maimai info 123')).toBe(
        `查询失败：查分器不认开发者凭据：检查配置项 developerToken（HTTP ${status}：invalid token）`,
      );
    }
  });

  it('查分器连不上：写明稍后再试，带出底层原因', async () => {
    vi.stubGlobal('fetch', (async () => {
      throw new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED 127.0.0.1:9') });
    }) as unknown as typeof fetch);
    const run = await setup();
    expect(await run('/maimai b50 123')).toBe(
      '查询失败：查分器暂时连不上，稍后再试（connect ECONNREFUSED 127.0.0.1:9）',
    );
  });

  it('查分器回复别的错误：照它的话说', async () => {
    vi.stubGlobal(
      'fetch',
      (async () =>
        new Response(JSON.stringify({ success: false, message: '玩家不存在' }), {
          status: 200,
        })) as unknown as typeof fetch,
    );
    const run = await setup();
    expect(await run('/maimai recent 123')).toBe('查询失败：查分器回复：玩家不存在');
  });

  it('没有记忆后端：绑定与解绑写明要启用一个记忆后端', async () => {
    const run = await setup();
    const fix =
      '没有在运行的记忆后端（绑定记在它里面）：在 WebUI 插件区启用一个（如 SQLite 记忆），' +
      '或把它从配置文件的 disabledPlugins 里删掉；启用后仍无法启动就用指令 doctor 看原因';
    expect(await run('/maimai bind 123456')).toBe(`绑定失败：${fix}`);
    expect(await run('/maimai unbind')).toBe(`解绑失败：${fix}`);
  });

  it('认不出发消息的人：绑定与解绑写明要在能认出发送者的平台上做', async () => {
    const run = await setup();
    const fix = '认不出发消息的人（没有平台用户 id），绑定只能在认得出发送者的平台上做，如 QQ';
    expect(await run('/maimai bind 123456', 'anonymous')).toBe(`绑定失败：${fix}`);
    expect(await run('/maimai unbind', 'anonymous')).toBe(`解绑失败：${fix}`);
  });
});

describe('/maimai 没绑定时按调用者的 QQ 号查', () => {
  const GROUP = 'onebot:10000:group:20001';
  const PRIVATE = 'onebot:10000:private:30001';
  const TASK = `${PRIVATE}::abcd1234`;
  const sessions = [
    storedRoom(GROUP),
    storedRoom(PRIVATE),
    {
      id: TASK,
      name: TASK,
      children: [],
      status: 'waiting',
      config: {},
      createdAt: 0,
      updatedAt: 0,
      parentId: PRIVATE,
    },
  ] as unknown as SessionInfo[];
  const BY_QQ = '使用你的 QQ 号查询查分器';
  const NONE = '未找到查询目标';

  it.each([
    ['一对一的聊天窗口', PRIVATE, BY_QQ],
    ['一对一窗口里的子会话（取根会话的）', TASK, BY_QQ],
    ['多方的聊天窗口', GROUP, NONE],
    ['会话表里没有记录的会话（id 写着 private 也不算）', 'onebot:10000:private:30002', NONE],
  ])('%s', async (_label, sessionId, expected) => {
    const player = { name: 'p', rating: 1, friend_code: 456 };
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ success: true, data: player }), { status: 200 }));
    const run = await setup(sessionId, sessions);
    expect(await run('/maimai info')).toContain(expected);
  });

  it('他建的定时任务注入的（没有物理发言者）按这一轮的人的 QQ 号查', async () => {
    const player = { name: 'p', rating: 1, friend_code: 456 };
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ success: true, data: player }), { status: 200 }));
    const run = await setup(PRIVATE, sessions);
    expect(await run('/maimai info', 'injected')).toContain(BY_QQ);
  });
});

describe('/maimai 与工具共用处理函数：指令交出文字对象，工具取它的原文', () => {
  const session = { sessionId: 'onebot:10000:group:20001', platform: 'onebot', userId: '30001' };

  /** 工具与指令都装上：tool 返回工具结果，command 返回指令回复按 languages 渲染的结果。boundCode 是调用者绑定的好友码 */
  async function setupBoth(boundCode?: number) {
    const app = new App({ logger: silentLogger() });
    apps.push(app);
    await registerHubs(app);
    const host = app.bind({ provide, commands: commandsService, tools });
    host.provide.use(gateway, { ingressMessage: async () => {}, dispatchOutbound: async () => {} });
    if (boundCode !== undefined) {
      host.provide.use(memory, { getMetadata: async () => ({ friend_code: boundCode }) } as never);
    }
    // 会话设置是工具插件的必需依赖：替身不给任何会话层，各会话读到的就是插件配置里的值
    await app.plugins.register(sessionValuesPlugin({}));
    await app.plugins.register(toolsPlugin, {});
    await app.plugins.register(commandsPlugin, {});
    await registerNetwork(app);
    await app.plugins.register(maimaiPlugin, { developerToken: 'tok' });
    const registry = host.commands.use as unknown as CommandRegistry;
    return {
      tool: async (name: string, args: Record<string, unknown>) =>
        (await host.tools.use.execute(name, args, toolRequest(session))).content,
      command: async (name: string, args: string[], languages: string[]) => {
        const people = [{ platform: session.platform, userId: session.userId }];
        const reply = await registry.run(name, { ...session, people, args, raw: `/${name} ${args.join(' ')}` });
        return isTextRef(reply) && resolveText(reply, languages);
      },
    };
  }

  it('同一次查询：工具结果一字不改，指令回复按读者语言', async () => {
    const player = { name: 'p', rating: 12345, friend_code: 456, trophy: { name: 'zz', color: 'Gold' }, star: 3 };
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ success: true, data: player }), { status: 200 }));
    const { tool, command } = await setupBoth();
    expect(await tool('maimai_get_player_info', { friend_code: '456' })).toBe(
      ['p  (DX Rating: 12345)', '好友码：456', '称号：zz [Gold]', '搭档觉醒：3'].join('\n'),
    );
    expect(await command('maimai.info', ['456'], ['en'])).toBe(
      ['p  (DX Rating: 12345)', 'Friend code: 456', 'Title: zz [Gold]', 'Awakening: 3'].join('\n'),
    );
  });

  it('写了而认不出的查询目标：回请提供有效的好友码，不拿调用者绑定的顶替，也不去查', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      urls.push(url);
      return new Response(JSON.stringify({ success: true, data: [] }), { status: 200 });
    });
    const { tool, command } = await setupBoth(111111);
    const refused = '请提供有效的好友码（数字）';
    for (const name of ['maimai_get_player_info', 'maimai_get_b50', 'maimai_get_recents']) {
      for (const args of [
        { friend_code: '小明' },
        { friend_code: '123-456-789' },
        { friend_code: '20' },
        { qq: '小明' },
      ]) {
        expect(await tool(name, args), `${name} ${JSON.stringify(args)}`).toBe(refused);
      }
    }
    for (const [name, target] of [
      ['maimai.info', '小明'],
      ['maimai.b50', 'qq:小明'],
      ['maimai.b50', 'qq:'],
      // 只想改条数也要先写查询目标：20 在目标的位置上
      ['maimai.recent', '20'],
    ]) {
      expect(await command(name, [target], ['zh-CN']), `${name} ${target}`).toBe(refused);
    }
    expect(urls).toEqual([]);
  });

  it('没写查询目标（工具写成空串也算）查调用者绑定的；两项里有一项认得出就按它查', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      urls.push(new URL(url).pathname.replace('/api/v0/maimai/player/', ''));
      const data = { name: 'p', rating: 1, friend_code: 1 };
      return new Response(JSON.stringify({ success: true, data }), { status: 200 });
    });
    const { tool, command } = await setupBoth(111111);
    await tool('maimai_get_player_info', {});
    await tool('maimai_get_player_info', { friend_code: '', qq: ' ' });
    await command('maimai.info', [], ['zh-CN']);
    await tool('maimai_get_player_info', { friend_code: '100' });
    await tool('maimai_get_player_info', { friend_code: '222222', qq: '无' });
    await tool('maimai_get_player_info', { friend_code: '无', qq: '30002' });
    expect(urls).toEqual(['111111', '111111', '111111', '100', '222222', 'qq/30002']);
  });

  it('查分器缺字段或给 null：照原样写出 undefined、null，不退回模板', async () => {
    const song = { id: 14, title: '星4', genre: 'X', bpm: null, version: 21000 };
    vi.stubGlobal('fetch', async (url: string) => {
      const data = url.includes('/player/qq/')
        ? { name: 'p', rating: 1 }
        : url.includes('/alias/')
          ? { aliases: [] }
          : { songs: [song] };
      return new Response(JSON.stringify({ success: true, data }), { status: 200 });
    });
    const { tool, command } = await setupBoth();
    const player = ['p  (DX Rating: 1)', '好友码：undefined'].join('\n');
    expect(await tool('maimai_get_player_info', { qq: '123' })).toBe(player);
    expect(await command('maimai.info', ['qq:123'], ['zh-CN'])).toBe(player);
    const songs = [
      '共 1 条匹配（关键词：星4）',
      '',
      '#14 《星4》  by undefined',
      '  分类：X | BPM：null | 版本：21000',
    ];
    expect(await tool('maimai_search_song', { keyword: '星4' })).toBe(songs.join('\n'));
    expect(await command('maimai.song', ['星4'], ['zh-CN'])).toBe(songs.join('\n'));
  });
});
