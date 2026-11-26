import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { definePlugin, type Logger, LogHub, optional, provide } from '@aalis/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authority } from '../../packages/api-authority/src/index.js';
import { type StorageRootInfo, type StorageService, storage } from '../../packages/api-storage/src/index.js';
import { webuiServer } from '../../packages/api-webui/src/index.js';
import { AuthorityManager } from '../../packages/plugin-authority/src/authority-manager.js';
import authorityPlugin from '../../packages/plugin-authority/src/index.js';
import { type TextRef, toSource } from '../../packages/schema-i18n/src/index.js';
import { hostedApp } from '../fixtures/app.js';
import { provideEvents } from '../fixtures/hubs.js';
import { type PageHost, pageHost } from '../fixtures/page-host.js';

// ════════════════════════════════════════════════════════════
// authority apply 的 ready 闸 —— storage 已在线时，apply 返回即等级表已载入
//
// 旧写法 `void authority.init()`：apply 返回后等级表还是空的，这个窗口里的裁决按默认
// 0 级走 —— 封禁用户（负等级）照样通过。窗口短但真实（load 要过一次真 fs 读）。
// 装载**之后**刻意不调 pluginsSettled(app)：要测的就是「apply 自己把加载等完了」，
// 一等它就让出宏任务、把所有异步收尾都等掉，这条回归会被静默掩盖。
// ════════════════════════════════════════════════════════════

const ROOT: StorageRootInfo = {
  name: 'data',
  label: 'data',
  kind: 'data',
  browsable: true,
  readable: true,
  writable: true,
  deletable: true,
};

let dir = '';
const hosts: PageHost[] = [];

/** 经闸门调权限页的等级动作（调用者是 owner），回那句回执的原文 */
async function act(pages: PageHost, action: string, body: Record<string, unknown>): Promise<string> {
  const reply = await pages.act('authority', action, body);
  if (reply.status !== 200) throw new Error(`${reply.status} ${JSON.stringify(reply.body)}`);
  return toSource((reply.body as { message: string | TextRef }).message);
}
const setLevel = (pages: PageHost, userId: string, level: number) =>
  act(pages, 'setUserLevel', { rowKey: `onebot:${userId}`, input: { level } });
const removeUser = (pages: PageHost, userId: string) => act(pages, 'deleteUser', { rowKey: `onebot:${userId}` });

/** 真 fs 存储：uri 末段即文件名 */
function fsStorage(): StorageService {
  const toPath = (uri: string): string => join(dir, basename(uri));
  return {
    listRoots: () => [ROOT],
    readFile: (uri: string) => readFile(toPath(uri), 'utf-8'),
    writeFile: (uri: string, data: string) => writeFile(toPath(uri), data),
  } as unknown as StorageService;
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'aalis-authority-ready-'));
  await writeFile(
    join(dir, 'users.json'),
    JSON.stringify({ version: 5, users: { 'onebot:banned': { level: -5, note: '封禁' } } }),
  );
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
  for (const host of hosts.splice(0)) host.dispose();
});

describe('authority：storage 已在线时 apply 等完等级表加载', () => {
  it('装载返回即可读到 users.json 里的封禁记录（装载之后未调 pluginsSettled）', async () => {
    const { app } = hostedApp();
    provideEvents(app);
    const host = app.bind({ provide, authority });
    host.provide.use(storage, fsStorage() as never);
    // 登记等它自己这一次激活落定才返回，下面这次装载返回即 apply 已执行完毕——被测的正是 apply 自己。
    await app.plugin(authorityPlugin, {});
    // 激活若还没落定，下面读到的空表说明的是「还没轮到激活」，不是「加载没被等待」：
    // 把状态先钉死，免得这条回归换个失败原因继续「红得对不上」。
    expect(app.plugins.getPlugin(authorityPlugin.name)?.state, '装载返回时插件尚未激活').toBe('active');

    if (!host.authority.present) throw new Error('authority 服务未注册');
    const auth = host.authority.use;
    const banned = auth.listUsers().find(u => u.userId === 'banned');
    await app.stop();

    expect(banned, 'apply 返回时等级表仍是空的 —— 加载没被等待').toBeDefined();
    expect(banned?.level).toBe(-5);
  });

  it('等级表载入之前不对外提供：载入期间别的插件在初始化里读不到空着的等级表', async () => {
    const { app } = hostedApp();
    provideEvents(app);
    // 读盘卡在一道闸上：等级表载入期间看别的插件读到什么
    let release!: () => void;
    const reading = new Promise<void>(resolve => {
      release = resolve;
    });
    let entered!: () => void;
    const loading = new Promise<void>(resolve => {
      entered = resolve;
    });
    const disk = fsStorage();
    const host = app.bind({ provide, authority });
    host.provide.use(storage, {
      ...disk,
      readFile: async (uri: string) => {
        entered();
        await reading;
        return disk.readFile(uri);
      },
    } as never);
    let seen: number | 'absent' | undefined;
    const reader = definePlugin({
      name: 'zz-reader',
      uses: { authority: optional(authority) },
      async apply({ authority }) {
        // 权限插件的初始化已经读到盘上、卡在闸上
        await loading;
        seen = authority.present
          ? (authority.use.listUsers().find(user => user.userId === 'banned')?.level ?? 0)
          : 'absent';
      },
    });
    const registering = Promise.all([app.plugin(authorityPlugin, {}), app.plugin(reader)]);
    await new Promise(resolve => setImmediate(resolve));
    expect(seen, '等级表还没载入，权限服务已经对外可用').toBe('absent');

    release();
    await registering;
    if (!host.authority.present) throw new Error('authority 服务未注册');
    const banned = host.authority.use.listUsers().find(user => user.userId === 'banned');
    await app.stop();
    expect(banned?.level).toBe(-5);
  });
});

// storage 晚于本插件上线时首载是异步的（apply 无从等待）。save 写的是全量快照：首载还没读完时
// 插进来的一次等级改动若照常落盘，就拿「只有这条改动」的内存表覆盖掉健康的 users.json；
// 首载随后把原记录并回内存，但 dirty 已清，磁盘上一直缺这些记录。
// 管理入口还先等首载落定再改：读完之前内存里查不到文件里的记录。
describe('authority：storage 晚于本插件上线，首载在飞时的等级改动', () => {
  it('健康的 users.json 不被残缺快照覆盖，改动在首载完成后落盘', async () => {
    const { app, pages, release, writes } = await bootLateStorage();

    // 入口先等首载落定再改，回执要等到落盘之后
    const reply = setLevel(pages, 'newbie', 3);
    await new Promise(r => setTimeout(r, 20));
    expect(writes(), '首载还没读完就写了全量快照').toBe(0);

    release();
    expect(await reply).toBe('onebot:newbie 的等级已设为 3');
    // 先读盘再停机：停机时的拆卸落盘会把漏掉的补写掩盖掉
    const data = JSON.parse(await readFile(join(dir, 'users.json'), 'utf-8'));
    await app.stop();

    expect(data.users['onebot:banned']?.level, '原有封禁记录被残缺快照冲掉').toBe(-5);
    expect(data.users['onebot:newbie']?.level, '首载期间的改动没有落盘').toBe(3);
  });

  it('改的是文件里已有的用户：等首载读完再改，备注保留、删除生效', async () => {
    await writeFile(
      join(dir, 'users.json'),
      JSON.stringify({ version: 5, users: { 'onebot:x': { level: 5, note: '老朋友' }, 'onebot:y': { level: -1 } } }),
    );
    const { app, pages, release } = await bootLateStorage();

    const replies = Promise.all([setLevel(pages, 'x', 3), removeUser(pages, 'y')]);
    release();
    await replies;
    const data = JSON.parse(await readFile(join(dir, 'users.json'), 'utf-8'));
    await app.stop();

    expect(data.users['onebot:x'], '首载没读完就改，文件里的备注被丢掉').toEqual({ level: 3, note: '老朋友' });
    expect(data.users['onebot:y'], '首载没读完就删，记录随首载回来').toBeUndefined();
  });

  it('首载读不懂 users.json：首载在飞时改等级，回执照样注明未落盘', async () => {
    const legacy = JSON.stringify({ version: 4, users: { 'onebot:banned': { tier: 'blocked' } } });
    await writeFile(join(dir, 'users.json'), legacy);
    const { app, pages, release } = await bootLateStorage();

    const reply = setLevel(pages, 'newbie', 3);
    release();
    const message = await reply;
    await app.stop();

    expect(message).toContain('仅本次运行生效，未写入 users.json');
    expect(await readFile(join(dir, 'users.json'), 'utf-8')).toBe(legacy);
  });
});

// storage 还没上线时首次读取尚未开始，入口无从等待，内存表是空的：删除时找不到目标，改等级也带不上文件里的备注。
// 删除要作为墓碑记下、改等级只盖过内存里有的字段，降为 0 级也要留下记录（记成删除会连同文件里的备注删掉），
// 否则首次读取按文件重建时，删掉的封禁与降为 0 级前的等级又回来，备注被丢掉；回执也不能报成功——这时改动还没写进 users.json。
describe('authority：storage 上线前（首次读取尚未开始）的等级改动', () => {
  it('删记录、降为 0 级、改有备注的用户：回执注明未写入，storage 上线读完后照样生效并落盘，备注保留', async () => {
    await writeFile(
      join(dir, 'users.json'),
      JSON.stringify({
        version: 5,
        users: {
          'onebot:banned': { level: -5 },
          'onebot:mod': { level: 5 },
          'onebot:friend': { level: 1, note: '老朋友' },
          'onebot:pal': { level: 2, note: '同学' },
        },
      }),
    );
    const { app, host, pages } = await bootWithoutStorage();

    const replies = [
      await removeUser(pages, 'banned'),
      await setLevel(pages, 'mod', 0),
      await setLevel(pages, 'friend', 3),
      await setLevel(pages, 'pal', 0),
    ];
    for (const message of replies)
      expect(message, '改动还没写进 users.json，回执却报成功').toContain('未写入 users.json');

    // storage 上线：follow 随后触发首次读取，读完补写
    const disk = fsStorage();
    let markReading = () => {};
    const reading = new Promise<void>(r => {
      markReading = () => r();
    });
    host.provide.use(storage, {
      ...disk,
      readFile: (uri: string) => {
        markReading();
        return disk.readFile(uri);
      },
    } as never);
    if (!host.authority.present) throw new Error('authority 服务未注册');
    const manager = host.authority.use as AuthorityManager;
    await reading;
    await manager.flushed();
    const data = JSON.parse(await readFile(join(dir, 'users.json'), 'utf-8'));
    await app.stop();

    expect(data.users['onebot:banned'], '删掉的封禁随首次读取回来').toBeUndefined();
    expect(data.users['onebot:mod']?.level ?? 0, '降为 0 级前的等级随首次读取回来').toBe(0);
    expect(data.users['onebot:friend'], '首次读取前改等级，文件里的备注被丢掉').toEqual({ level: 3, note: '老朋友' });
    expect(data.users['onebot:pal'], '首次读取前降为 0 级，整条记录连同备注被删').toEqual({ level: 0, note: '同学' });
  });

  it('回执注明等级表尚未载入：此时没有写盘，也就谈不上写入失败', async () => {
    const { app, pages } = await bootWithoutStorage();
    const message = await setLevel(pages, 'mod', 2);
    await app.stop();

    expect(message).toBe('onebot:mod 的等级已设为 2；未写入 users.json（等级表尚未载入），载入后写入');
  });

  it('storage 上线后首次读取在飞时停机：等读取落定再写入，原有记录保留', async () => {
    const { app, release } = await bootLateStorage(async pages => {
      expect(await setLevel(pages, 'newbie', 3)).toContain('等级表尚未载入');
    });

    let stopped = false;
    const stopping = app.stop().then(() => {
      stopped = true;
    });
    await new Promise(r => setTimeout(r, 20));
    expect(stopped, '停机没等进行中的首次读取').toBe(false);
    release();
    await stopping;
    const data = JSON.parse(await readFile(join(dir, 'users.json'), 'utf-8'));

    expect(data.users['onebot:banned']?.level, '原有封禁记录被残缺快照冲掉').toBe(-5);
    expect(data.users['onebot:newbie']?.level, '首次读取在飞时停机，storage 上线前的改动没有写入').toBe(3);
  });
});

// storage 上线后要过几个微任务 follow 才发起首次读取；这段间隙里 storage 已经能写，内存表却还缺文件里的记录。
// 此时保存若照常写盘，全量快照就会覆盖健康的 users.json。
describe('authority：storage 刚上线、首次读取尚未发起时的保存', () => {
  it('不写盘，首次读取落定后按正常路径写入，原有记录保留', async () => {
    const { app, host } = await bootWithoutStorage();
    if (!host.authority.present) throw new Error('authority 服务未注册');
    const manager = host.authority.use as AuthorityManager;
    const disk = fsStorage();
    const events: string[] = [];
    let markReading = () => {};
    const reading = new Promise<void>(r => {
      markReading = () => r();
    });
    host.provide.use(storage, {
      ...disk,
      readFile: (uri: string) => {
        events.push('read');
        markReading();
        return disk.readFile(uri);
      },
      writeFile: (uri: string, data: string) => {
        events.push('write');
        return disk.writeFile(uri, data);
      },
    } as never);
    // 与 provide 同一同步段：follow 还没发起首次读取
    manager.setUserLevel({ platform: 'onebot', userId: 'newbie' }, 3);
    manager.save();
    await reading;
    await manager.flushed();
    const data = JSON.parse(await readFile(join(dir, 'users.json'), 'utf-8'));
    await app.stop();

    expect(events[0], '首次读取发起前就写了盘').toBe('read');
    expect(data.users['onebot:banned']?.level, '原有封禁记录被残缺快照冲掉').toBe(-5);
    expect(data.users['onebot:newbie']?.level, '首次读取落定后没有补写').toBe(3);
  });
});

/** storage 缺席时装上 authority；返回权限页所在的登记表 */
async function bootWithoutStorage() {
  const { app } = hostedApp();
  provideEvents(app);
  const host = app.bind({ provide, authority });
  const pages = pageHost();
  hosts.push(pages);
  host.provide.use(webuiServer, pages.service);
  await app.plugin(authorityPlugin, {}); // storage 缺席：apply 不等加载就返回
  return { app, host, pages };
}

/**
 * storage 晚于 authority 上线，首载的读取卡在闸上；返回权限页所在的登记表与放闸句柄。
 * beforeStorage 在 storage 上线之前执行（此时首次读取尚未开始）。
 */
async function bootLateStorage(beforeStorage?: (pages: PageHost) => Promise<void>) {
  const { app, host, pages } = await bootWithoutStorage();
  await beforeStorage?.(pages);

  // storage 随后上线，follow 触发首载；读卡在闸上
  const disk = fsStorage();
  let release = () => {};
  const gate = new Promise<void>(r => {
    release = () => r();
  });
  let markReading = () => {};
  const reading = new Promise<void>(r => {
    markReading = () => r();
  });
  let writes = 0;
  host.provide.use(storage, {
    listRoots: () => [ROOT],
    readFile: async (uri: string) => {
      markReading();
      await gate;
      return disk.readFile(uri);
    },
    writeFile: async (uri: string, data: string) => {
      writes++;
      await disk.writeFile(uri, data);
    },
  } as never);
  await reading;
  return { app, pages, release, writes: () => writes };
}

// users.json 加载结果的上报本身也可能抛（宿主经 AppOptions.logger 注入的 logger 抛错），失败的告警与成功的 debug 都算：
// 不接住的话，storage 已在线时 apply 的 await 抛出、authority 激活失败，受限能力全部 fail-closed。
// 缺省 logger 经 LogHub 逐个隔离订阅者，订阅者抛错到不了插件，所以这里用会抛错的宿主 logger。
describe('authority：加载结果的上报自身抛错', () => {
  /** 宿主注入的 logger：child 返回自身，只在指定级别遇到指定消息时抛错 */
  function throwingLogger(level: 'debug' | 'warn', matches: (message: string) => boolean): Logger {
    const logger: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => logger };
    logger[level] = (message: string) => {
      if (matches(message)) throw new Error('宿主 logger 挂了');
    };
    return logger;
  }

  it('宿主注入的 logger 对加载失败的告警抛错，authority 照常激活', async () => {
    // 读失败时 init 自己接住、不拒绝，走不到告警：让 init 直接失败
    const init = vi.spyOn(AuthorityManager.prototype, 'init').mockRejectedValueOnce(new Error('x'));
    try {
      const logger = throwingLogger('warn', m => m.startsWith('授权用户等级加载失败'));
      const { app } = hostedApp({}, { logger });
      provideEvents(app);
      const host = app.bind({ provide, authority });
      host.provide.use(storage, fsStorage() as never);
      await app.plugin(authorityPlugin, {});
      const state = app.plugins.getPlugin(authorityPlugin.name)?.state;
      await app.stop();

      expect(init).toHaveBeenCalledTimes(1);
      expect(state, '告警抛错让 apply 的加载等待抛出，激活失败').toBe('active');
    } finally {
      init.mockRestore();
    }
  });

  it('宿主注入的 logger 对加载成功的 debug 抛错，authority 照常激活', async () => {
    const logger = throwingLogger('debug', m => m === '授权用户等级已加载');
    const { app } = hostedApp({}, { logger });
    provideEvents(app);
    const host = app.bind({ provide, authority });
    host.provide.use(storage, fsStorage() as never);
    await app.plugin(authorityPlugin, {});
    const state = app.plugins.getPlugin(authorityPlugin.name)?.state;
    await app.stop();

    expect(state, '成功回调里的上报抛错让 apply 的加载等待抛出，激活失败').toBe('active');
  });

  it('加载失败的错误值转不成字符串：告警照样记下', async () => {
    // LogHub 隔离订阅者后日志调用不再抛出，改由替身让加载直接以转不成字符串的值失败
    const init = vi.spyOn(AuthorityManager.prototype, 'init').mockRejectedValueOnce(Object.create(null));
    const hub = new LogHub();
    const warned: string[] = [];
    hub.onEntry(entry => {
      if (entry.level === 'warn') warned.push(entry.message);
    });
    try {
      const { app } = hostedApp({ logLevel: 'warn' }, { logHub: hub });
      provideEvents(app);
      const host = app.bind({ provide, authority });
      host.provide.use(storage, fsStorage() as never);
      await app.plugin(authorityPlugin, {});
      await app.stop();
    } finally {
      init.mockRestore();
    }

    expect(
      warned.some(m => m.startsWith('授权用户等级加载失败')),
      '拼接错误值时抛错，告警被兜底静默吞掉',
    ).toBe(true);
  });
});
