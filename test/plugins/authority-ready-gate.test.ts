import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { setImmediate } from 'node:timers';
import { definePlugin, type Logger, LogHub, optional, provide } from '@aalis/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authority } from '../../packages/api-authority/src/index.js';
import { type StorageRootInfo, type StorageService, storage } from '../../packages/api-storage/src/index.js';
import { type ToolService, tools } from '../../packages/api-tools/src/index.js';
import { webuiServer } from '../../packages/api-webui/src/index.js';
import { AuthorityManager } from '../../packages/plugin-authority/src/authority-manager.js';
import authorityPlugin from '../../packages/plugin-authority/src/index.js';
import { type TextRef, toSource } from '../../packages/schema-i18n/src/index.js';
import { assertPortAllowed, setNetworkPolicy } from '../../packages/util-network-guard/src/index.js';
import { hostedApp } from '../fixtures/app.js';
import { provideEvents } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-storage.js';
import { type PageHost, pageHost } from '../fixtures/page-host.js';
import { deferred } from '../helpers/deferred.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// authority apply 的 ready 闸 —— apply 返回即等级表已载入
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

describe('authority：apply 等完等级表加载', () => {
  it('storage 先在场：装载返回即可读到 users.json 里的封禁记录（装载之后未调 pluginsSettled）', async () => {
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

  it('等级表载入之前不对外提供：载入期间别的插件在初始化里读不到空着的等级表，工具服务上也还没装守卫', async () => {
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
    // 工具服务的桩：记下装着的执行守卫。等级表还空着就装上的话，封禁用户调工具按默认 0 级裁决
    let guard: unknown;
    host.provide.use(tools, {
      register: () => () => {},
      registerGroup: () => () => {},
      getAll: () => [],
      getGroups: () => [],
      setExecutionGuard: (next: unknown) => {
        guard = next;
      },
    } as unknown as ToolService);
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
    // 先记下此刻的样子、放行读取，再断言：断言不过时初始化也收得了尾
    const early = { seen, guarded: guard !== undefined };
    release();
    await registering;
    if (!host.authority.present) throw new Error('authority 服务未注册');
    const banned = host.authority.use.listUsers().find(user => user.userId === 'banned');
    const guarded = guard !== undefined;
    await app.stop();
    expect(early, '等级表还没载入，权限服务已经对外可用或已装上守卫').toEqual({ seen: 'absent', guarded: false });
    expect(banned?.level).toBe(-5);
    expect(guarded).toBe(true);
  });
});

// storage 是必需依赖：它的提供者后上线时，本插件等它上线、在初始化里读完等级表才发布权限服务。
// 先发布的话等级表还空着，users.json 里的封禁按默认 0 级通过
describe('authority：storage 的提供者后上线', () => {
  it('等它上线、等级表载入之后才对外提供：封禁用户任何时刻都不按默认 0 级通过', async () => {
    const { app } = hostedApp();
    provideEvents(app);
    const host = app.bind({ provide, authority });
    const banned = { platform: 'onebot', userId: 'banned' };
    // 权限服务每次上线或换人都看一眼：此刻封禁用户过不过 0 级的门槛
    const passed: boolean[] = [];
    host.authority.watch(() => {
      if (host.authority.present) passed.push(host.authority.use.meetsLevel(banned, 0));
    });
    await app.plugin(authorityPlugin, {});
    const disk = memoryStorage({
      'data:/users.json': JSON.stringify({ version: 5, users: { 'onebot:banned': { level: -5 } } }),
    });
    host.provide.use(storage, disk.service as never);
    await pluginsSettled(app);
    if (!host.authority.present) throw new Error('storage 上线后 authority 没有发布');
    passed.push(host.authority.use.meetsLevel(banned, 0));
    await app.stop();

    expect(passed, '权限服务发布时等级表还空着，封禁用户按默认 0 级通过').not.toContain(true);
  });
});

// 可以装多家 storage：初始化途中优先级更高的一家上线，选中的那家随之换掉，等级表按新的一家重读。
// 只等头一家读完就发布的话，新的一家里的封禁在重读完之前按默认 0 级通过
describe('authority：初始化途中选中的 storage 换成另一家', () => {
  it('头一家读得比另一家慢：它的等级表不盖掉另一家的', async () => {
    const { app } = hostedApp();
    provideEvents(app);
    const host = app.bind({ provide, authority });
    // 头一家的 users.json 里没有封禁，另一家里有
    const one = heldStore(JSON.stringify({ version: 5, users: { 'onebot:other': { level: 1 } } }));
    const other = heldStore(JSON.stringify({ version: 5, users: { 'onebot:banned': { level: -5 } } }));
    host.provide.use(storage, one.service, { entryId: 'one' });
    const registering = app.plugin(authorityPlugin, {});
    await one.reading;
    host.provide.use(storage, other.service, { entryId: 'other', priority: 10 });
    await other.reading;
    other.release();
    await new Promise<void>(resolve => setImmediate(resolve));
    one.release();
    await registering;
    const passes = host.authority.use.meetsLevel({ platform: 'onebot', userId: 'banned' }, 0);
    await app.stop();

    expect(passes, '头一家后读完，它的等级表盖掉了另一家的封禁').toBe(false);
  });

  it('初始化的任何一步上换成另一家：换的那一刻还没发布的，等另一家读完才发布', async () => {
    const early: number[] = [];
    // 逐步后移换的时刻，直到它落在发布之后：发布之前的每一步都试到
    for (let steps = 0, published = false; !published; steps++) {
      if (steps > 200) throw new Error('权限服务一直没有发布');
      const { app } = hostedApp();
      provideEvents(app);
      const host = app.bind({ provide, authority });
      // 头一家不停住；另一家里有封禁，读取停住
      const one = heldStore(undefined);
      one.release();
      const other = heldStore(JSON.stringify({ version: 5, users: { 'onebot:banned': { level: -5 } } }));
      host.provide.use(storage, one.service, { entryId: 'one' });
      const registering = app.plugin(authorityPlugin, {});
      for (let i = 0; i < steps; i++) await Promise.resolve();
      published = host.authority.present;
      host.provide.use(storage, other.service, { entryId: 'other', priority: 10 });
      await new Promise<void>(resolve => setImmediate(resolve));
      if (!published && host.authority.present) early.push(steps);
      other.release();
      await registering;
      await app.stop();
    }
    expect(early, '在这几步上换成另一家之后，没等它读完就发布了').toEqual([]);
  });
});

// 网络出口限制取自宿主配置，与等级表无关：初始化一开始就注入，不等 users.json 读完
describe('authority：宿主配置的网络出口限制', () => {
  afterEach(() => void setNetworkPolicy({}));

  it('等级表还在读时已经生效', async () => {
    const { app } = hostedApp({ network: { allowedPorts: [443] } });
    provideEvents(app);
    const store = heldStore(undefined);
    app.bind({ provide }).provide.use(storage, store.service);
    const registering = app.plugin(authorityPlugin, {});
    await store.reading;
    let blocked = false;
    try {
      assertPortAllowed(8080);
    } catch {
      blocked = true;
    }
    store.release();
    await registering;
    await app.stop();

    expect(blocked, '等级表读完之前，配置的端口限制没有生效').toBe(true);
  });
});

// 权限页在首次读取之前就已登记，读取进行中就收得到等级改动。save 写的是全量快照：首载还没读完时
// 插进来的一次等级改动若照常落盘，就拿「只有这条改动」的内存表覆盖掉健康的 users.json；
// 首载随后把原记录并回内存，但 dirty 已清，磁盘上一直缺这些记录。
// 管理入口还先等首载落定再改：读完之前内存里查不到文件里的记录。
describe('authority：首次读取进行中经权限页改等级', () => {
  it('健康的 users.json 不被残缺快照覆盖，改动在首载完成后落盘', async () => {
    const { app, pages, release, writes } = await bootReading();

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
    const { app, pages, release } = await bootReading();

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
    const { app, pages, release } = await bootReading();

    const reply = setLevel(pages, 'newbie', 3);
    release();
    const message = await reply;
    await app.stop();

    expect(message).toContain('仅本次运行生效，未写入 users.json');
    expect(await readFile(join(dir, 'users.json'), 'utf-8')).toBe(legacy);
  });

  it('首载进行中停机：等读取落定再写入，首载期间的改动写进去，原有记录保留', async () => {
    const { app, pages, release } = await bootReading();
    const reply = setLevel(pages, 'newbie', 3);

    let stopped = false;
    const stopping = app.stop().then(() => {
      stopped = true;
    });
    await new Promise(r => setTimeout(r, 20));
    expect(stopped, '停机没等进行中的首次读取').toBe(false);
    release();
    await stopping;
    const data = JSON.parse(await readFile(join(dir, 'users.json'), 'utf-8'));

    expect(await reply).toBe('onebot:newbie 的等级已设为 3');
    expect(data.users['onebot:banned']?.level, '原有封禁记录被残缺快照冲掉').toBe(-5);
    expect(data.users['onebot:newbie']?.level, '首载进行中停机，首载期间的改动没有写入').toBe(3);
  });
});

/** 只有 users.json 的存储（text 不给即文件不存在）：读取停住，reading 落定表示已开始读，release 放行 */
function heldStore(text: string | undefined) {
  const gate = deferred();
  const reading = deferred();
  const service = {
    listRoots: () => [ROOT],
    readFile: async (uri: string) => {
      reading.resolve();
      await gate.promise;
      if (text === undefined) throw Object.assign(new Error(`ENOENT: ${uri}`), { code: 'ENOENT' });
      return text;
    },
    writeFile: async () => {},
  } as unknown as StorageService;
  return { service, reading: reading.promise, release: gate.resolve };
}

/**
 * authority 先登记、等 storage；storage 上线后它开始初始化，首次读取卡在闸上。返回权限页所在的登记表与放闸句柄
 */
async function bootReading() {
  const { app } = hostedApp();
  provideEvents(app);
  const host = app.bind({ provide });
  const pages = pageHost();
  hosts.push(pages);
  host.provide.use(webuiServer, pages.service);
  await app.plugin(authorityPlugin, {});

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
// 不接住的话，apply 的 await 抛出、authority 激活失败，受限能力全部 fail-closed。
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
