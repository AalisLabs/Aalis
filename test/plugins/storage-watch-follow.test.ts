import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { persona } from '../../packages/api-persona/src/index.js';
import { type StorageService, storage } from '../../packages/api-storage/src/index.js';
import { App, type Logger, provide, services } from '../../packages/core/src/index.js';
import personaPlugin from '../../packages/plugin-persona/src/index.js';
import storageLocal from '../../packages/plugin-storage-local/src/index.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { HUB_PLUGINS } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-files.js';
import { deferred } from '../helpers/deferred.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// persona 跟随 storage（follow）：挂上即挂监听并全量扫描。storage 是它的必需依赖，有存储在场才激活：
// - storage 先上线：它激活完，已有的人设已载入；
// - storage 重启：没有别的存储，它先随之停下、由 follow 的清理关掉自己挂的监听，storage-local 关闭时关掉自己建的监听器；
//   它回来后 persona 重新激活、重挂监听，同一目录的变化照样被感知；
// - 另有一家存储时选中的那家卸载：persona 不重启，在另一家上重扫；
// - 运行中另一家存储上线、成为选中的那家：persona 不重启，follow 先关掉挂在旧的一家上的监听，再在新的一家上重挂，
//   之后的目录变化照样被感知；
// - 初始化途中选中的存储换成另一家：等在另一家上扫完才对外（发布服务、挂钩子、登记贡献）；
// - persona 自己卸载时由 follow 的清理关掉监听。
// 真 storage-local + 真 persona。人设在存储的内容目录里（数据目录的 self/persona），目录按数据目录布局派生、不能配置。
// ════════════════════════════════════════════════════════════

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
const waitUntil = async (pred: () => boolean | Promise<boolean>, timeoutMs = 3000): Promise<boolean> => {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (await pred()) return true;
    await sleep(25);
  }
  return pred();
};

function recordingLogger(sink: string[]): Logger {
  const push =
    () =>
    (message: string, ...args: unknown[]) =>
      sink.push([message, ...args.map(a => String(a))].join(' '));
  const logger: Logger = {
    debug: push(),
    info: push(),
    warn: push(),
    error: push(),
    child: () => logger,
  } as unknown as Logger;
  return logger;
}

const writeCard = (dir: string, name: string): void => {
  writeFileSync(join(dir, `${name}.yaml`), `name: ${name}\ndescription: d\nprompt: p\n`);
};

/** 包一层存储：对 dir 下的第一次 method 调用停住，hit 落定表示已停住，release 放行 */
function held(base: StorageService, method: 'stat' | 'list', dir: string) {
  const gate = deferred();
  const hit = deferred();
  let first = true;
  const service = Object.assign(Object.create(base) as StorageService, {
    [method]: async (uri: string, ...rest: unknown[]) => {
      if (first && uri.startsWith(dir)) {
        first = false;
        hit.resolve();
        await gate.promise;
      }
      return (base[method] as (...args: unknown[]) => unknown)(uri, ...rest);
    },
  });
  return { service, hit: hit.promise, release: gate.resolve };
}

/** 让出一轮宏任务：只绕微任务的工作到这时都已做完 */
const turn = () => new Promise<void>(resolve => setImmediate(resolve));

/** 记下钩子登记表上此后登记的钩子名 */
function hookNames(app: App): string[] {
  const registry = app.bind({ services }).services.use.get(hooks);
  if (!registry) throw new Error('没有钩子登记表');
  const names: string[] = [];
  const register = registry.register.bind(registry);
  registry.register = (hook, ...rest) => {
    names.push(hook);
    return register(hook, ...rest);
  };
  return names;
}

describe('persona 的目录监听跟随 storage 提供者', () => {
  let base: string;
  let app: App;
  let logs: string[];

  const cardsDir = () => join(base, 'self', 'persona');
  const personaNames = async (): Promise<string[]> =>
    (await app.bind({ services }).services.use.get(persona)?.listModels?.()) ?? [];
  /** 「目录变化 → 重扫」日志条数 */
  const rescans = (): number => logs.filter(t => t.includes('目录变化')).length;

  /** 一起登记，persona 写在 storage-local 前面：它等 storage-local 发布存储才激活 */
  async function boot(): Promise<void> {
    app = new App({ logger: recordingLogger(logs) });
    provideHostPaths(app, base);
    await Promise.all([
      ...HUB_PLUGINS.map(definition => app.plugins.register(definition)),
      app.plugins.register(personaPlugin),
      app.plugins.register(storageLocal),
    ]);
    await pluginsSettled(app);
    await sleep(250); // 等 fs 监听就绪
  }

  beforeEach(() => {
    logs = [];
    base = mkdtempSync(join(tmpdir(), 'aalis-watch-follow-'));
    mkdirSync(cardsDir(), { recursive: true });
  });

  afterEach(async () => {
    await app?.stop();
    rmSync(base, { recursive: true, force: true });
  });

  it('storage 重启后同一目录的变化仍被感知', async () => {
    await boot();
    await app.plugins.reload(storageLocal.name);
    await pluginsSettled(app);
    await sleep(250);

    writeCard(cardsDir(), 'zzbounce');
    expect(await waitUntil(async () => (await personaNames()).includes('zzbounce'))).toBe(true);
  });

  it('另有一家存储时选中的那家卸载：persona 不重启，在另一家上重扫', async () => {
    writeCard(cardsDir(), 'zzlocal');
    app = new App({ logger: silentLogger() });
    provideHostPaths(app, base);
    // 另一家：根上提供的内存存储，优先级低于 storage-local
    const other = memoryStorage(new Map([['self:/persona/zzmem.yaml', 'name: zzmem\ndescription: d\nprompt: p\n']]));
    app.bind({ provide }).provide.use(storage, other, { priority: -10 });
    await Promise.all([
      ...HUB_PLUGINS.map(definition => app.plugins.register(definition)),
      app.plugins.register(storageLocal),
    ]);
    await app.plugins.register(personaPlugin);
    expect(await personaNames()).toContain('zzlocal');
    const host = app.bind({ services });
    const before = host.services.use.get(persona);

    await app.plugins.unload(storageLocal.name);
    expect(
      await waitUntil(async () => {
        const names = await personaNames();
        return names.includes('zzmem') && !names.includes('zzlocal');
      }),
      '人设没有换成另一家的',
    ).toBe(true);
    expect(host.services.use.get(persona), '服务换了实例：插件重启过').toBe(before);
  });

  it('运行中 storage-local 上线、成为选中的那家：persona 不重启，关掉旧的一家上的监听、在它上面重挂', async () => {
    app = new App({ logger: silentLogger() });
    provideHostPaths(app, base);
    await Promise.all(HUB_PLUGINS.map(definition => app.plugins.register(definition)));
    // 先只有根上提供的内存存储（优先级低于 storage-local），它的监听只记挂上与关掉的次数
    const watches = { on: 0, off: 0 };
    const first = Object.assign(Object.create(memoryStorage(new Map())) as StorageService, {
      watch: () => {
        watches.on++;
        return () => void watches.off++;
      },
    });
    app.bind({ provide }).provide.use(storage, first, { priority: -10 });
    await app.plugins.register(personaPlugin);
    const host = app.bind({ services });
    const before = host.services.use.get(persona);
    expect(watches).toEqual({ on: 1, off: 0 });

    await app.plugins.register(storageLocal);
    await pluginsSettled(app);
    await sleep(250); // 等 fs 监听就绪
    expect(watches, '挂在旧的一家上的监听没有关掉').toEqual({ on: 1, off: 1 });
    writeCard(cardsDir(), 'zzswitch');
    expect(await waitUntil(async () => (await personaNames()).includes('zzswitch')), '人设目录的变化没被感知').toBe(
      true,
    );
    expect(host.services.use.get(persona), '服务换了实例：插件重启过').toBe(before);
  });

  // 头一家上补建目录前的 stat 停住时，优先级更高的另一家上线、成为选中的那家，它上面的扫描停在列目录；这时放行头一家
  it('初始化途中选中的存储换成另一家：persona 等在另一家上扫完才对外', async () => {
    app = new App({ logger: silentLogger() });
    await Promise.all(HUB_PLUGINS.map(definition => app.plugins.register(definition)));
    const host = app.bind({ provide, contributions });
    const card = (name: string) => `name: ${name}\ndescription: d\nprompt: p\n`;
    const one = held(memoryStorage(new Map([['self:/persona/zzone.yaml', card('zzone')]])), 'stat', 'self:/persona');
    host.provide.use(storage, one.service, { entryId: 'one' });
    const hooked = hookNames(app);
    const published: Array<Promise<string[]> | undefined> = [];
    app.bind({ persona }).persona.follow(service => void published.push(service.listModels?.()));
    const contributed = () =>
      host.contributions.use.collect('memory:clear-type').some(({ spec }) => spec.id === 'persona');
    const registering = app.plugins.register(personaPlugin);
    await one.hit;
    const other = held(
      memoryStorage(new Map([['self:/persona/zzother.yaml', card('zzother')]])),
      'list',
      'self:/persona',
    );
    host.provide.use(storage, other.service, { entryId: 'other', priority: 10 });
    await other.hit;
    one.release();
    await turn();
    const early = { published: published.length, contributed: contributed(), hooked: [...hooked] };
    other.release();
    await registering;
    expect(early, '另一家上还没扫完就对外了').toEqual({ published: 0, contributed: false, hooked: [] });
    expect(hooked).toEqual(expect.arrayContaining(['memory:clear', 'agent:turn:before', 'agent:reply:before']));
    expect(published).toHaveLength(1);
    const names = await published[0];
    expect(names).toContain('zzother');
    expect(names).not.toContain('zzone');
    expect(contributed()).toBe(true);
  });

  it('初始化的任何一步上选中的存储换成另一家：换的那一刻 persona 还没对外的，等在另一家上扫完才对外', async () => {
    const early: number[] = [];
    // 逐步后移换的时刻，直到它落在发布之后：发布之前的每一步都试到。头一家不停住，另一家的扫描停在列目录
    for (let steps = 0, published = false; !published; steps++) {
      if (steps > 500) throw new Error('服务一直没有发布');
      app = new App({ logger: silentLogger() });
      await Promise.all(HUB_PLUGINS.map(definition => app.plugins.register(definition)));
      const host = app.bind({ provide, services });
      host.provide.use(storage, memoryStorage(new Map()), { entryId: 'one' });
      const registering = app.plugins.register(personaPlugin);
      for (let i = 0; i < steps; i++) await Promise.resolve();
      published = host.services.use.get(persona) !== undefined;
      const other = held(memoryStorage(new Map()), 'list', 'self:/persona');
      host.provide.use(storage, other.service, { entryId: 'other', priority: 10 });
      await turn();
      if (!published && host.services.use.get(persona) !== undefined) early.push(steps);
      other.release();
      await registering;
      await app.stop();
    }
    expect(early, '在这几步上换成另一家之后，没等它扫完就对外了').toEqual([]);
  });

  it('persona 自己卸载后，它挂的监听随之关闭', async () => {
    await boot();
    await app.plugins.unload(personaPlugin.name);
    await sleep(300); // 让卸载前的重扫与迟到的 fs 事件落定，之后只数增量

    const before = rescans();
    writeCard(cardsDir(), 'zzunload');
    await sleep(800);
    expect(rescans() - before, '卸载后的监听仍在触发重扫').toBe(0);
  });

  it('storage 先上线：persona 激活完，已有的人设已载入', async () => {
    writeCard(cardsDir(), 'zzpre');
    app = new App({ logger: silentLogger() });
    provideHostPaths(app, base);
    await Promise.all([
      ...HUB_PLUGINS.map(definition => app.plugins.register(definition)),
      app.plugins.register(storageLocal),
    ]);
    await app.plugins.register(personaPlugin);
    expect(await personaNames()).toContain('zzpre');
  });

  it('首启目录不存在：补建后监听生效', async () => {
    rmSync(cardsDir(), { recursive: true, force: true });
    await boot();
    expect(existsSync(cardsDir())).toBe(true);

    writeCard(cardsDir(), 'zzfirstboot');
    expect(await waitUntil(async () => (await personaNames()).includes('zzfirstboot'))).toBe(true);
  });
});
