import { afterEach, describe, expect, it } from 'vitest';
import { persona } from '../../packages/api-persona/src/index.js';
import {
  type StorageEntry,
  type StorageListResult,
  type StorageWatchListener,
  storage,
} from '../../packages/api-storage/src/index.js';
import { App, type Logger, provide, services } from '../../packages/core/src/index.js';
import personaPlugin from '../../packages/plugin-persona/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { deferred } from '../helpers/deferred.js';

// ════════════════════════════════════════════════════════════
// persona 的 refresh 串行化：同一时刻只跑一次扫描，进行中再触发只排一次尾随重扫。
// storage 层的去抖只按路径，不同文件的变化会各触发一次重扫；以前这些重扫并发执行，先列目录、后收尾的那次按自己的旧清单
// 剔掉另一次刚载入的卡，新卡要等下一次改动才出现。
// 根目录列不出（读错误，不是「不存在」）时整次扫描失败：以前按空目录处理，剔掉全部非主卡，且不留日志。
// 内存 storage 提供者：能卡住下一次对某目录的 list（目录清单在卡住前取好），能手动触发 watch 回调，
// 并记录每个目录被 list 的次数，用来数实际跑了几次扫描。
// ════════════════════════════════════════════════════════════

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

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

/** 单个 self 根的内存 storage（人设与技能都在内容目录里）：键为完整 URI，目录由文件路径隐含；本机路径是 /mem/ 接 URI */
function gatedStorage(seed: Record<string, string>) {
  const files = new Map<string, string>(Object.entries(seed));
  const listCalls = new Map<string, number>();
  const listeners = new Set<StorageWatchListener>();
  let hold: { uri: string; gate: ReturnType<typeof deferred<StorageListResult | undefined>> } | undefined;
  const children = (uri: string): StorageEntry[] => {
    const prefix = `${uri}/`;
    const seen = new Map<string, StorageEntry>();
    for (const [key, text] of files) {
      if (!key.startsWith(prefix)) continue;
      const rest = key.slice(prefix.length);
      const name = rest.split('/')[0];
      const isDirectory = rest.includes('/');
      if (!seen.has(name)) {
        seen.set(name, {
          name,
          path: `${uri.slice('data:/'.length)}/${name}`,
          uri: `${prefix}${name}`,
          isDirectory,
          size: isDirectory ? 0 : text.length,
          mtime: '',
          ext: '',
        });
      }
    }
    return [...seen.values()];
  };

  const service = {
    async list(uri: string): Promise<StorageListResult> {
      listCalls.set(uri, (listCalls.get(uri) ?? 0) + 1);
      const entries = children(uri);
      if (entries.length === 0) throw Object.assign(new Error(`ENOENT: ${uri}`), { code: 'ENOENT' });
      const result: StorageListResult = { path: uri.slice('data:/'.length), entries };
      if (hold?.uri === uri) {
        const { gate } = hold;
        hold = undefined;
        // 目录清单已在卡住前取好：放行后按旧清单继续，与真实 readdir 先返回、后续读取再慢的情形一致
        return (await gate.promise) ?? result;
      }
      return result;
    },
    async stat(uri: string) {
      const text = files.get(uri);
      const isDirectory = text === undefined && children(uri).length > 0;
      if (text === undefined && !isDirectory) throw Object.assign(new Error(`ENOENT: ${uri}`), { code: 'ENOENT' });
      const name = uri.split('/').pop() ?? '';
      return { name, path: uri.slice('data:/'.length), uri, isDirectory, size: text?.length ?? 0, mtime: '' };
    },
    async readFile(uri: string) {
      const text = files.get(uri);
      if (text === undefined) throw Object.assign(new Error(`ENOENT: ${uri}`), { code: 'ENOENT' });
      return text;
    },
    async writeFile(uri: string, data: string) {
      files.set(uri, data);
    },
    async mkdir(uri: string) {
      return uri;
    },
    async resolveLocalPath(uri: string) {
      return `/mem/${uri}`;
    },
    watch(_uri: string, listener: StorageWatchListener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };

  return {
    files,
    service,
    listCount: (uri: string): number => listCalls.get(uri) ?? 0,
    /** 卡住下一次对 uri 的 list；resolve 时可给一个结果替换原清单 */
    holdNextList(uri: string) {
      const gate = deferred<StorageListResult | undefined>();
      hold = { uri, gate };
      return gate;
    },
    /** 触发 watch 回调（相当于 storage 层去抖后投递一次变化） */
    fire(uri: string): void {
      for (const l of listeners) l({ uri, path: uri.slice('data:/'.length) });
    },
  };
}

const cardYaml = (name: string) => `name: ${name}\ndescription: d\nprompt: p\n`;

describe('persona 的目录重扫', () => {
  let app: App;
  let logs: string[];

  afterEach(async () => {
    await app?.stop();
  });

  async function bootWith(fake: ReturnType<typeof gatedStorage>): Promise<void> {
    logs = [];
    app = new App({ logger: recordingLogger(logs) });
    await registerHubs(app);
    app.bind({ provide }).provide.use(storage, fake.service as never);
    // persona 的必需依赖：会话设置的替身，各会话没有自己的值
    await app.plugins.register(sessionValuesPlugin({}));
  }

  it('persona：扫描进行中的多次目录变化只排一次尾随重扫，新卡不被进行中那次的旧清单剔掉', async () => {
    const DIR = 'self:/persona';
    const fake = gatedStorage({ [`${DIR}/default.yaml`]: cardYaml('Main'), [`${DIR}/a.yaml`]: cardYaml('A') });
    await bootWith(fake);
    await app.plugins.register(personaPlugin, { timeInjection: false });
    const svc = app.bind({ services }).services.use.get(persona);
    if (!svc?.listModels) throw new Error('persona 服务未就绪');
    expect((await svc.listModels()).sort()).toEqual(['a', 'default']);

    const before = fake.listCount(DIR);
    const gate = fake.holdNextList(DIR);
    fake.fire(`${DIR}/a.yaml`); // 扫描 A：清单里还没有 b，卡在 list 上
    fake.files.set(`${DIR}/b.yaml`, cardYaml('B'));
    fake.fire(`${DIR}/b.yaml`);
    fake.fire(`${DIR}/b.yaml`);
    fake.fire(`${DIR}/b.yaml`);
    await sleep(20); // 不串行化时，这三次重扫在此各自执行完毕并载入 b
    gate.resolve(undefined);
    await sleep(50);

    expect((await svc.listModels()).sort(), 'b 被旧清单剔掉').toEqual(['a', 'b', 'default']);
    expect(fake.listCount(DIR) - before, '进行中的一次加一次尾随').toBe(2);
  });

  it('persona：目录列不出（不是不存在）时扫描失败并记 warn，已载入的卡不被剔掉', async () => {
    const DIR = 'self:/persona';
    const fake = gatedStorage({ [`${DIR}/default.yaml`]: cardYaml('Main'), [`${DIR}/a.yaml`]: cardYaml('A') });
    await bootWith(fake);
    await app.plugins.register(personaPlugin, { timeInjection: false });
    const svc = app.bind({ services }).services.use.get(persona);
    if (!svc?.listModels) throw new Error('persona 服务未就绪');
    expect((await svc.listModels()).sort()).toEqual(['a', 'default']);

    const gate = fake.holdNextList(DIR);
    fake.fire(`${DIR}/a.yaml`);
    gate.reject(new Error('未知存储根: self'));
    await sleep(20);

    expect((await svc.listModels()).sort(), '按空目录处理会剔掉 a').toEqual(['a', 'default']);
    expect(logs.some(t => t.includes('persona 扫描失败') && t.includes('未知存储根'))).toBe(true);
  });
});
