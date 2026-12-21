import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type FlowControlService, flowControl } from '../../packages/api-flow-control/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { webuiServer } from '../../packages/api-webui/src/index.js';
import { App, definePlugin, lifecycle, optional, provide, services } from '../../packages/core/src/index.js';
import flowControlPlugin from '../../packages/plugin-flow-control/src/index.js';
import gatewayPlugin from '../../packages/plugin-gateway/src/index.js';
import storageLocalPlugin from '../../packages/plugin-storage-local/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { DefaultLogger, LogHub } from '../../packages/schema-log/src/index.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-storage.js';
import { pageHost } from '../fixtures/page-host.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 禁言表持久化：storage 是 required，激活时读回整表，禁言改动整表写回；storage 下线时本插件随之停下，重新上线后重新读回。
// 真 storage-local，禁言表落在 data 根（数据目录的 state/）。
// ════════════════════════════════════════════════════════════

const MUTES = 'flow-control-mutes.json';

describe('flow-control 禁言表持久化', () => {
  let base: string;
  let app: App;

  const storageLocal = () => app.plugins.register(storageLocalPlugin);

  const readMutes = (): Record<string, { mutedUntil: number }> =>
    JSON.parse(readFileSync(join(base, 'state', MUTES), 'utf-8'));

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'aalis-flow-mute-'));
    mkdirSync(join(base, 'state'), { recursive: true });
    mkdirSync(join(base, 'workspace'), { recursive: true });
  });

  afterEach(async () => {
    await app?.stop();
    rmSync(base, { recursive: true, force: true });
  });

  const svcOf = (): FlowControlService => {
    const svc = app.bind({ services }).services.use.get(flowControl);
    if (!svc) throw new Error('flow-control 服务未注册');
    return svc;
  };

  /** storage-local 的实例：用例替换它的 writeFile 来控制写盘的快慢 */
  const storageOf = () => {
    const local = app.bind({ services }).services.use.get(storage);
    if (!local) throw new Error('storage 未登记');
    return local;
  };

  const URI = `data:/${MUTES}`;
  /** 内存 storage，禁言表初始为空表：hold 写时阻塞，entered 通知写已到达 */
  const provider = () => {
    const mem = memoryStorage({ [URI]: '{}' });
    const hold = { write: undefined as Promise<void> | undefined };
    const entered = { write: () => {} };
    const service = {
      ...mem.service,
      async writeFile(uri: string, data: string | Buffer) {
        if (hold.write) {
          entered.write();
          await hold.write;
        }
        return mem.service.writeFile(uri, data);
      },
    };
    return { service, files: mem.files, hold, entered };
  };
  const gate = () => {
    let open!: () => void;
    const promise = new Promise<void>(r => (open = r));
    return { promise, open };
  };

  it('storage 先上线：apply 返回时禁言表已读回，激活后立即可判禁言', async () => {
    writeFileSync(
      join(base, 'state', MUTES),
      JSON.stringify({ 'zz-old': { platform: 'onebot', mutedUntil: Date.now() + 3600_000 } }),
    );

    app = new App({ logger: silentLogger() });
    await registerHubs(app);
    provideHostPaths(app, base);
    await storageLocal();
    await Promise.all([app.plugins.register(gatewayPlugin, {}), app.plugins.register(flowControlPlugin, {})]);
    expect(svcOf().isMuted('zz-old')).toBe(true);
  });

  it('storage 下线：本插件随之停下、不再提供服务；重新上线后重新激活，从文件读回禁言', async () => {
    app = new App({ logger: silentLogger() });
    await registerHubs(app);
    provideHostPaths(app, base);
    await Promise.all([storageLocal(), app.plugins.register(gatewayPlugin, {})]);
    await app.plugins.register(flowControlPlugin, {});
    svcOf().setMuted('zz-a', 600, 'onebot');

    await app.plugins.disable('@aalis/plugin-storage-local');
    await pluginsSettled(app);
    expect(app.plugins.getPlugin('@aalis/plugin-flow-control')?.state).toBe('pending');
    expect(app.bind({ services }).services.use.get(flowControl), 'storage 下线后流控仍在提供服务').toBeUndefined();

    await app.plugins.enable('@aalis/plugin-storage-local');
    await pluginsSettled(app);
    expect(app.plugins.getPlugin('@aalis/plugin-flow-control')?.state).toBe('active');
    expect(svcOf().isMuted('zz-a'), '重新激活后没有从文件读回禁言').toBe(true);
  });

  it('拆卸时仍有写在排队：等写链落完，磁盘保留全部会话', async () => {
    writeFileSync(
      join(base, 'state', MUTES),
      JSON.stringify({ 'zz-old': { platform: 'onebot', mutedUntil: Date.now() + 3600_000 } }),
    );

    app = new App({ logger: silentLogger() });
    await registerHubs(app);
    provideHostPaths(app, base);
    await Promise.all([storageLocal(), app.plugins.register(gatewayPlugin, {})]);
    await app.plugins.register(flowControlPlugin, {});
    const svc = svcOf();
    // 让第一次写变慢，第二次写就排在写链上
    const local = storageOf();
    const write = local.writeFile.bind(local);
    let delayed = false;
    local.writeFile = async (...args: Parameters<typeof write>) => {
      if (!delayed) {
        delayed = true;
        await new Promise(resolve => setTimeout(resolve, 200));
      }
      return write(...args);
    };

    svc.setMuted('zz-a', 600, 'onebot');
    svc.setMuted('zz-b', 600, 'onebot');
    await app.plugins.unload('@aalis/plugin-flow-control');
    expect(Object.keys(readMutes()).sort()).toEqual(['zz-a', 'zz-b', 'zz-old']);
  });

  // required flow-control 的插件关完它才开始关：那些插件关的时候服务照常可调，这时排上的写由清理等完（storage 等本插件
  // 关完才开始关）
  it('被定下要关之后、开始关之前排上的写：清理等它落完，停机返回时已写进 storage', async () => {
    const p = provider();
    app = new App({ logger: silentLogger() });
    await registerHubs(app);
    await app.plugins.register(
      definePlugin({
        name: 'zz-storage',
        uses: { provide },
        apply({ provide }) {
          provide.use(storage, p.service as never);
        },
      }),
    );
    await Promise.all([app.plugins.register(gatewayPlugin, {}), app.plugins.register(flowControlPlugin, {})]);
    await app.plugins.register(
      definePlugin({
        name: 'zz-late-caller',
        uses: { lifecycle, fc: flowControl },
        apply({ lifecycle, fc }) {
          lifecycle.use.onDispose(() => fc.use.setMuted('zz-late', 600, 'onebot'));
        },
      }),
    );
    expect(app.plugins.getPlugin('zz-late-caller')?.state).toBe('active');

    const g = gate();
    p.hold.write = g.promise;
    const entered = new Promise<void>(r => (p.entered.write = r));
    let stopped = false;
    const stopping = app.stop().then(() => {
      stopped = true;
    });
    await entered;
    for (let i = 0; i < 3; i++) await new Promise(r => setImmediate(r));
    expect(stopped, '这笔写还没落定，停机就返回了').toBe(false);
    g.open();
    await stopping;
    expect(Object.keys(JSON.parse(p.files.get(URI) ?? '{}'))).toEqual(['zz-late']);
  });

  // storage 的提供者经 optional 依赖又用到 flow-control（如 optional 用 storage 与 flow-control 的平台适配器）时两者成环：
  // 关闭的先后只看 required，flow-control 照样整个关完 storage 才开始关
  it('storage 提供者与 flow-control 经 optional 依赖成环：停机前排着的禁言照样写进 storage', async () => {
    const p = provider();
    app = new App({ logger: silentLogger() });
    await registerHubs(app);
    await app.plugins.register(flowControlPlugin, {});
    await app.plugins.register(
      definePlugin({
        name: 'zz-storage-cycle',
        uses: { provide, flow: optional(flowControl) },
        apply(caps) {
          caps.provide.use(storage, p.service as never);
        },
      }),
    );
    await pluginsSettled(app);
    const svc = svcOf();
    const write = gate();
    const entered = gate();
    p.hold.write = write.promise;
    p.entered.write = entered.open;
    svc.setMuted('zz-a', 600, 'onebot');
    await entered.promise; // 第一笔写在飞，第二笔排在写链上
    svc.setMuted('zz-b', 600, 'onebot');

    const stopping = app.stop();
    // 关停只在 Promise 上推进：让出一轮宏任务，微任务清空时它已推进到等这笔写盘的那一步
    await new Promise(resolve => setImmediate(resolve));
    write.open();
    await stopping;
    expect(Object.keys(JSON.parse(p.files.get(URI) ?? '{}')).sort()).toEqual(['zz-a', 'zz-b']);
  });

  it('按字母序连着登记（flow-control 先于 storage-local）：禁言能恢复，setMuted 后磁盘保留原有会话', async () => {
    const until = Date.now() + 3600_000;
    writeFileSync(join(base, 'state', MUTES), JSON.stringify({ 'zz-old': { platform: 'onebot', mutedUntil: until } }));

    app = new App({ logger: silentLogger() });
    await registerHubs(app);
    provideHostPaths(app, base);
    await Promise.all([
      app.plugins.register(flowControlPlugin, {}),
      app.plugins.register(gatewayPlugin, {}),
      storageLocal(),
    ]);
    await pluginsSettled(app);
    const svc = svcOf();

    expect(svc.isMuted('zz-old')).toBe(true);

    svc.setMuted('zz-new', 600, 'onebot');
    await expect.poll(() => Object.keys(readMutes()).sort(), { timeout: 2000 }).toEqual(['zz-new', 'zz-old']);
    expect(readMutes()['zz-old'].mutedUntil).toBe(until);
  });

  // ════════════════════════════════════════════════════════════
  // 禁言表读不懂（不是「文件不存在」的读失败、坏 JSON、结构不对）曾被当成空表，
  // 下一次 setMuted 整表写回，原有禁言全丢——被禁言的群重启后静默解禁。
  // 契约：只有文件不存在算全新；其它失败本次运行拒写，原文件一字不动。
  // ════════════════════════════════════════════════════════════
  describe('禁言表读失败不回写', () => {
    /** 被拒的写不会有任何可等的信号：给一次本地落盘足够的时间再读 */
    const settle = () => new Promise(r => setTimeout(r, 150));
    const mutesPath = () => join(base, 'state', MUTES);
    const bootStorageFirst = async () => {
      app = new App({ logger: silentLogger() });
      await registerHubs(app);
      provideHostPaths(app, base);
      await Promise.all([
        storageLocal(),
        app.plugins.register(gatewayPlugin, {}),
        app.plugins.register(flowControlPlugin, {}),
      ]);
      await pluginsSettled(app);
    };

    it.each([
      ['截断 JSON', '{"zz-old":{"platform":"onebot","mutedUntil":9999999999999'],
      ['null', 'null'],
      ['数组', '[]'],
      ['数字', '42'],
    ])('%s：setMuted 不覆盖原文件', async (_label, seeded) => {
      writeFileSync(mutesPath(), seeded);
      await bootStorageFirst();

      svcOf().setMuted('zz-new', 600, 'onebot');
      await settle();

      expect(readFileSync(mutesPath(), 'utf-8')).toBe(seeded);
    });

    it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
      '文件读不出（EACCES）：setMuted 不覆盖原文件',
      async () => {
        const seeded = JSON.stringify({ 'zz-old': { platform: 'onebot', mutedUntil: Date.now() + 3600_000 } });
        writeFileSync(mutesPath(), seeded);
        chmodSync(mutesPath(), 0o000);
        try {
          await bootStorageFirst();
          svcOf().setMuted('zz-new', 600, 'onebot');
          await settle();
        } finally {
          chmodSync(mutesPath(), 0o644);
        }
        expect(readFileSync(mutesPath(), 'utf-8')).toBe(seeded);
      },
    );

    it('拒写期间的禁言改动不逐次告警：读不懂只在激活时告警一次', async () => {
      writeFileSync(mutesPath(), '{"zz-old":');
      const logHub = new LogHub();
      const warnings: string[] = [];
      logHub.onEntry(entry => {
        if (entry.level === 'warn' && entry.scope.includes('plugin-flow-control')) warnings.push(entry.message);
      });
      app = new App({ logger: new DefaultLogger('app', 'warn', logHub) });
      await registerHubs(app);
      provideHostPaths(app, base);
      await Promise.all([
        storageLocal(),
        app.plugins.register(gatewayPlugin, {}),
        app.plugins.register(flowControlPlugin, {}),
      ]);
      await pluginsSettled(app);
      expect(warnings.filter(line => line.includes('解析禁言表失败'))).toHaveLength(1);
      const loaded = warnings.length;

      svcOf().setMuted('zz-a', 600, 'onebot');
      svcOf().setMuted('zz-b', 600, 'onebot');
      await settle();
      expect(warnings.slice(loaded)).toEqual([]);
    });

    it('读失败后 storage 重载、重读成功：恢复落盘', async () => {
      const broken = '{"zz-old":';
      writeFileSync(mutesPath(), broken);
      await bootStorageFirst();

      svcOf().setMuted('zz-a', 600, 'onebot');
      await settle();
      expect(readFileSync(mutesPath(), 'utf-8')).toBe(broken);

      // 修好文件后 storage 重载：本插件随之重新激活、重读，失败标记按这次读取重新判定
      writeFileSync(
        mutesPath(),
        JSON.stringify({ 'zz-old': { platform: 'onebot', mutedUntil: Date.now() + 3600_000 } }),
      );
      await app.plugins.disable('@aalis/plugin-storage-local');
      await app.plugins.enable('@aalis/plugin-storage-local');
      await pluginsSettled(app);

      svcOf().setMuted('zz-b', 600, 'onebot');
      await expect
        .poll(() => {
          try {
            return Object.keys(readMutes());
          } catch {
            return [];
          }
        })
        .toContain('zz-b');
    });

    /** 页面与提示的登记台，和提供它的插件 */
    const webui = () => {
      const pages = pageHost();
      const plugin = definePlugin({
        name: 'zz-webui',
        uses: { provide },
        apply: ({ provide }) => void provide.use(webuiServer, pages.service),
      });
      return { pages, plugin };
    };
    const NOTICE = {
      instance: '@aalis/plugin-flow-control',
      id: 'mutes-load',
      level: 'error',
      title: `禁言表 ${URI} 读不出来，里面的禁言没有生效`,
    };
    const DETAIL =
      '修好这个文件（能读取、内容是完好的 JSON）后重载本插件；不要里面的禁言就把它移走再重载。' +
      '修好之前设与解除的禁言只在本次运行生效。原因：';

    it('读不懂时发「需要处理」，写明文件、后果、修法与原因；界面服务晚到、重载后提示都在，修好后重载撤回', async () => {
      writeFileSync(mutesPath(), 'null');
      await bootStorageFirst();
      const { pages, plugin } = webui();
      await app.plugins.register(plugin);
      expect(toSource(pages.notices())).toEqual([{ ...NOTICE, detail: `${DETAIL}禁言表顶层不是 JSON 对象` }]);
      await app.plugins.disable(plugin.name);
      expect(pages.notices()).toEqual([]);
      await app.plugins.enable(plugin.name);
      expect(pages.notices().map(notice => notice.id)).toEqual(['mutes-load']);

      writeFileSync(mutesPath(), '{}');
      await app.plugins.disable(flowControlPlugin.name);
      expect(pages.notices(), '停用后提示还在').toEqual([]);
      await app.plugins.enable(flowControlPlugin.name);
      expect(app.plugins.getPlugin(flowControlPlugin.name)?.state).toBe('active');
      expect(pages.notices()).toEqual([]);
      pages.dispose();
    });

    it('文件读不到（不是不存在）：同样发「需要处理」', async () => {
      mkdirSync(mutesPath());
      await bootStorageFirst();
      const { pages, plugin } = webui();
      await app.plugins.register(plugin);
      expect(toSource(pages.notices())).toEqual([{ ...NOTICE, detail: `${DETAIL}不能读取目录` }]);
      pages.dispose();
    });

    it('文件不存在：按全新照常落盘，不发提示', async () => {
      await bootStorageFirst();
      const { pages, plugin } = webui();
      await app.plugins.register(plugin);
      expect(pages.notices()).toEqual([]);
      pages.dispose();
      svcOf().setMuted('zz-new', 600, 'onebot');
      await expect
        .poll(() => {
          try {
            return Object.keys(readMutes());
          } catch {
            return [];
          }
        })
        .toEqual(['zz-new']);
    });
  });
});
