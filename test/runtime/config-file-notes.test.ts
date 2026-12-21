import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parse, stringify } from 'yaml';
import { describeConfig } from '../../packages/core/src/config-notes.js';
import type { ConfigNotes } from '../../packages/core/src/config-store.js';
import { createConfigStore } from '../../packages/core/src/config-store.js';
import { alignConfigFile, installConfigHotReload, withPluginConfigSync } from '../../packages/core/src/config-sync.js';
import { installHostConfig } from '../../packages/core/src/host-config.js';
import {
  App,
  type ConfigDocument,
  definePlugin,
  hostConfig,
  hostConfigNotes,
  type Logger,
  provide,
} from '../../packages/core/src/index.js';
import { createFsSecretsProvider, createFsYamlConfigProvider } from '../../packages/runtime/src/providers.js';
import { localize, resolveText, type TextRef } from '../../packages/schema-i18n/src/index.js';
import { NO_NOTES } from '../fixtures/app.js';
import { atomicWrite, quiet, settle, waitFor } from '../helpers/fs-watch.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 主配置文件什么时候写、写成什么
//
// 写出的文本带各键的说明，行尾注释与键的次序照文件里的。写盘的时机：经 host-config 保存；配置同步改了值；说明与上一次
// 写盘用的不同（装了插件、换了语言）；加载完一批插件之后对齐一次。生成的文本与盘上相同时不重写文件；手改只动了注释的不回写。
// ════════════════════════════════════════════════════════════

const dirs: string[] = [];
const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const plugin = definePlugin({
  name: 'zz-p',
  configSchema: { a: { type: 'number', label: '甲', default: 1 }, b: { type: 'string', label: '乙' } },
  apply() {},
});

function tempFile(name: string, content: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'aalis-config-notes-'));
  dirs.push(dir);
  const path = join(dir, name);
  writeFileSync(path, content);
  return path;
}

/** 与 start 同一装配：文件 → 文档 → App → host-config */
function world(yaml: string) {
  const path = tempFile('aalis.config.yaml', yaml);
  const warnings: string[] = [];
  const logger: Logger = {
    debug() {},
    info() {},
    warn: (...args: unknown[]) => void warnings.push(args.map(String).join(' ')),
    error() {},
    child: () => logger,
  };
  const { config, provider } = createFsYamlConfigProvider(path, silentLogger());
  const store = createConfigStore(config, provider);
  const app = new App({ logger });
  apps.push(app);
  installHostConfig(app, store);
  return {
    app,
    store,
    path,
    warnings,
    text: () => readFileSync(path, 'utf-8'),
    /** 文件被重写就换一个 inode（写临时文件再 rename） */
    inode: () => statSync(path).ino,
    register: (definition = plugin) =>
      app.plugins.register(definition, store.getPluginConfig(definition.name), definition.name),
  };
}

/** 落盘是异步发起的：等它的微任务走完 */
const flushed = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

describe('写出的文本', () => {
  it('文件开头那句讲整行注释与行尾留言的说明由写 YAML 的 provider 交出，带英文', () => {
    const { provider } = createFsYamlConfigProvider(tempFile('aalis.config.yaml', 'plugins: {}\n'), silentLogger());
    expect(resolveText(provider.header as TextRef, ['en'])).toMatch(
      /^Whole-line comments .* \(key: value {2}# note\)$/,
    );
  });

  it('经 host-config 保存：键上方写说明，行尾注释与键的次序照文件里的', async () => {
    const w = world('plugins:\n  zz-p:\n    b: x   # 我的话\n    a: 5\n# 我写的整行注释\nlogLevel: error\n');
    await w.register();
    await w.app.bind({ hostConfig }).hostConfig.use.save();
    const text = w.text();
    expect(text.split('\n')[0]).toBe(
      '# 两行配置之间的整行注释由系统按各项的说明生成，写盘时会改写；要留话请写在行尾（键: 值  # 留言）',
    );
    expect(text).toContain(
      '\n# 插件配置：每个插件实例一段，段名是实例 id\nplugins:\n  zz-p:\n    # 乙\n    b: x # 我的话\n    # 甲\n    a: 5\n',
    );
    expect(text).toContain('\n# 停用的插件：列在这里的实例登记但不激活\ndisabledPlugins: []\n');
    expect(text).toContain('\n# 日志等级：日志输出等级\nlogLevel: error\n');
    expect(text).toMatch(/（留空用默认值 30）\n# stopTimeoutSeconds:\n/);
    expect(text).not.toContain('我写的整行注释');
    expect(Object.keys(parse(text))).toEqual(['plugins', 'disabledPlugins', 'logLevel']);
  });

  it('值为空集合的顶层键不写，plugins 与 disabledPlugins 总写', async () => {
    const path = tempFile('aalis.config.yaml', 'logLevel: info\n');
    const { provider } = createFsYamlConfigProvider(path, silentLogger());
    await provider.save?.(
      {
        logLevel: 'info',
        plugins: {},
        servicePreferences: {},
        pluginServicePreferences: {},
        owners: [],
        extra: {},
        kept: null,
        dropped: undefined,
      },
      NO_NOTES,
    );
    expect(readFileSync(path, 'utf-8')).toBe('logLevel: info\n\nplugins: {}\n\nkept:\n\ndisabledPlugins: []\n');
  });

  // 改动前的写法：固定次序、省略规则都照抄，用来比对读回来的值
  function before(config: ConfigDocument): string {
    const core = new Set(['logLevel', 'plugins', 'disabledPlugins', 'servicePreferences', 'pluginServicePreferences']);
    const obj: Record<string, unknown> = { logLevel: config.logLevel };
    obj.plugins = config.plugins;
    obj.disabledPlugins = config.disabledPlugins ?? [];
    const prefs = config.servicePreferences ?? {};
    if (Object.keys(prefs).length > 0) obj.servicePreferences = prefs;
    const pluginPrefs = config.pluginServicePreferences ?? {};
    if (Object.keys(pluginPrefs).length > 0) obj.pluginServicePreferences = pluginPrefs;
    for (const [key, value] of Object.entries(config)) {
      if (core.has(key)) continue;
      if (value === undefined) continue;
      if (Array.isArray(value)) {
        if (value.length > 0) obj[key] = value;
      } else if (value && typeof value === 'object') {
        if (Object.keys(value as Record<string, unknown>).length > 0) obj[key] = value;
      } else {
        obj[key] = value;
      }
    }
    return stringify(obj, { lineWidth: 0 });
  }

  it('随机比对：各种文档写出来，读回的值与改动前的写法相同', async () => {
    let seed = 20261204;
    const next = (): number => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
    const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)];
    const value = (depth: number): unknown => {
      const kind = pick(['string', 'number', 'null', 'bool', 'emptyList', 'emptyMap', 'list', 'map', 'map']);
      if (kind === 'string') return pick(['x', '', 'a # b', '多行\n文字', '1']);
      if (kind === 'number') return Math.floor(next() * 100);
      if (kind === 'null') return null;
      if (kind === 'bool') return next() < 0.5;
      if (kind === 'emptyList') return [];
      if (kind === 'emptyMap') return {};
      if (depth > 2) return 'leaf';
      if (kind === 'list') return Array.from({ length: 1 + Math.floor(next() * 3) }, () => value(depth + 1));
      return Object.fromEntries(
        Array.from({ length: 1 + Math.floor(next() * 3) }, (_, i) => [`k${i}`, value(depth + 1)]),
      );
    };
    const path = tempFile('aalis.config.yaml', 'logLevel: info\n');
    const { provider } = createFsYamlConfigProvider(path, silentLogger());
    for (let round = 0; round < 300; round++) {
      const config: ConfigDocument = { logLevel: pick(['info', 'debug']), plugins: {} };
      for (const id of ['p1', 'p2', 'p3']) if (next() < 0.6) config.plugins[id] = value(1) as Record<string, unknown>;
      if (next() < 0.7) config.disabledPlugins = next() < 0.5 ? [] : ['p1'];
      if (next() < 0.5) config.servicePreferences = next() < 0.5 ? {} : { llm: 'p1' };
      if (next() < 0.5) config.pluginServicePreferences = next() < 0.5 ? {} : { p1: { llm: 'p2' } };
      for (const key of ['owners', 'sessionConfig', 'extra', 'stopTimeoutSeconds'])
        if (next() < 0.5) config[key] = next() < 0.15 ? undefined : value(0);
      // 插件段读入时空值即空映射，这里只比文件层：段是映射、空映射或别的值都原样写
      await provider.save?.(config, NO_NOTES);
      expect(parse(readFileSync(path, 'utf-8')), `第 ${round} 轮`).toEqual(parse(before(config)));
    }
  });
});

describe('生成的文本与盘上相同', () => {
  it('拒写过之后文件被原样改回：这次保存不写盘，也不再按文件核对', async () => {
    const w = world('logLevel: error\nplugins: {}\n');
    const host = w.app.bind({ hostConfig }).hostConfig.use;
    await host.save();
    const aligned = w.text();
    writeFileSync(w.path, `${aligned}# 外面改的\n`);
    await expect(host.save()).rejects.toThrow(/外部修改/);
    writeFileSync(w.path, aligned);
    await host.save();
    // 核对已经不需要：之后文件上一次与读入内容相同的变更不再投递
    let delivered = 0;
    const unwatch = w.store.watch(() => void delivered++);
    await settle();
    unwatch();
    expect(delivered).toBe(0);
  });

  it.runIf(process.platform !== 'win32')('密钥文件照样重写：权限位收回 0600', async () => {
    const path = tempFile('secrets.yaml', 'a: 1\n');
    chmodSync(path, 0o644);
    const { provider } = createFsSecretsProvider(path, silentLogger());
    await provider.save?.({ a: 1 });
    expect(readFileSync(path, 'utf-8')).toBe('a: 1\n');
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });
});

describe('加载完一批插件之后对齐', () => {
  it('文件对齐到现在的说明；再对齐一次不重写', async () => {
    const w = world('logLevel: error\nplugins:\n  zz-p:\n    a: 1\n');
    await w.register();
    alignConfigFile(w.app, w.store);
    await flushed();
    expect(w.text()).toContain('    # 甲\n    a: 1\n    # 乙\n    # b:\n');
    const first = w.inode();
    alignConfigFile(w.app, w.store);
    await flushed();
    expect(w.inode()).toBe(first);
    expect(w.warnings).toEqual([]);
  });

  it('文件有尚未生效的外部修改时不写，记一条告警', async () => {
    const w = world('logLevel: error\nplugins: {}\n');
    writeFileSync(w.path, 'logLevel: debug\nplugins: {}\n');
    alignConfigFile(w.app, w.store);
    await flushed();
    expect(w.text()).toBe('logLevel: debug\nplugins: {}\n');
    expect(w.warnings.filter(line => line.includes('未落盘'))).toHaveLength(1);
  });
});

describe('登记插件时同步配置，这一批登记完', () => {
  const fresh = definePlugin({
    name: 'zz-new',
    configSchema: { a: { type: 'number', label: '新来的甲', default: 1 } },
    apply() {},
  });
  /** 登记 fresh：与发现驱动同一先后，先同步、再登记、这一批都登记完再收尾 */
  function load(w: ReturnType<typeof world>) {
    const sync = withPluginConfigSync(w.app, w.store);
    sync.prepare(fresh, 'zz-new')();
    w.register(fresh);
    sync.settle();
    return sync;
  }

  it('这一批改了值：当批写盘，带这一批定义的说明', async () => {
    const w = world('logLevel: error\nplugins: {}\n');
    load(w);
    await flushed();
    expect(w.text()).toContain('  zz-new:\n    # 新来的甲\n    a: 1\n');
  });

  it('还没对齐过（启动时）、这一批没改值：不为说明写盘', async () => {
    const yaml = 'logLevel: error\nplugins:\n  zz-new:\n    a: 1\n';
    const w = world(yaml);
    load(w);
    await flushed();
    expect(w.text()).toBe(yaml);
  });

  it('对齐过之后装进来的插件：值没变，它的说明也写出', async () => {
    const w = world('logLevel: error\nplugins:\n  zz-new:\n    a: 1 # 留下的\n');
    alignConfigFile(w.app, w.store);
    await flushed();
    expect(w.text()).toContain('  zz-new:\n    a: 1 # 留下的\n');
    const sync = load(w);
    await flushed();
    expect(w.text()).toContain('  zz-new:\n    # 新来的甲\n    a: 1 # 留下的\n');
    // 值与说明都没再变：再收尾一次不重写
    const written = w.inode();
    sync.settle();
    await flushed();
    expect(w.inode()).toBe(written);
  });
});

describe('手改文件之后的热重载', () => {
  async function watched(language?: () => string) {
    const w = world('logLevel: error\nplugins:\n  zz-p:\n    a: 1\n');
    if (language) {
      w.app.bind({ provide }).provide.use(hostConfigNotes, {
        render: value => localize(value, text => resolveText(text, [language()])),
      });
    }
    await w.register();
    alignConfigFile(w.app, w.store);
    await flushed();
    installConfigHotReload(w.app, w.store, { registerConfiguredInstances: async () => {} });
    await settle();
    return w;
  }

  it('只动了注释：不回写，文件保持手改的样子', async () => {
    const w = await watched();
    const edited = w.text().replace('    # 甲\n', '').replace('logLevel: error', 'logLevel: error # 调低了');
    expect(edited).not.toBe(w.text());
    atomicWrite(w.path, edited);
    await quiet();
    expect(w.text()).toBe(edited);
    expect(w.warnings).toEqual([]);
  });

  it('同步改了值：回写，说明一并对齐', async () => {
    const w = await watched();
    atomicWrite(w.path, 'logLevel: error\nplugins:\n  zz-p:\n    b: y\n');
    expect(await waitFor(() => /a: 1/.test(w.text()))).toBe(true);
    expect(w.text()).toContain('  zz-p:\n    # 甲\n    a: 1\n    # 乙\n    b: y\n');
  });

  it('说明变了（换了语言）：回写一次，说明换成新语言', async () => {
    let language = 'zh-CN';
    const w = await watched(() => language);
    expect(w.text()).toContain('# 日志等级：日志输出等级\n');
    language = 'en';
    atomicWrite(w.path, w.text().replace('    # 甲\n', ''));
    expect(await waitFor(() => w.text().includes('# Log level: Log output level\n'))).toBe(true);
    // 值没变、说明也不再变：之后手改注释不再回写
    const edited = w.text().replace('# Log level: Log output level\n', '');
    atomicWrite(w.path, edited);
    await quiet();
    expect(w.text()).toBe(edited);
  });
});

describe('配置文档的落盘', () => {
  const zh = (app: App, store: ReturnType<typeof createConfigStore>) => describeConfig(app, store);

  it('persist 把说明原样交给 provider', async () => {
    const seen: ConfigNotes[] = [];
    const store = createConfigStore({}, { save: (_config, notes) => void seen.push(notes) });
    const notes: ConfigNotes = { header: ['头'], keys: [{ key: 'logLevel', lines: ['等级'] }] };
    await store.persist(notes);
    expect(seen).toEqual([notes]);
  });

  it('notesChanged：还没写成过时为 false；写成之后与那一次用的说明不同才为 true', async () => {
    let fail = false;
    const store = createConfigStore(
      {},
      {
        save: () => {
          if (fail) throw new Error('写盘失败');
        },
      },
    );
    const app = new App({ logger: silentLogger() });
    apps.push(app);
    const notes = zh(app, store);
    const other: ConfigNotes = { ...notes, header: ['另一份'] };
    expect(store.notesChanged(notes)).toBe(false);
    fail = true;
    await expect(store.persist(notes)).rejects.toThrow('写盘失败');
    expect(store.notesChanged(other)).toBe(false);
    fail = false;
    await store.persist(notes);
    expect(store.notesChanged(zh(app, store))).toBe(false);
    expect(store.notesChanged(other)).toBe(true);
    await store.persist(other);
    expect(store.notesChanged(other)).toBe(false);
    expect(store.notesChanged(notes)).toBe(true);
  });

  it('notesChanged：配置不落盘的宿主（只有密钥存储落盘）没有写成过的那一份，一直为 false', async () => {
    const store = createConfigStore({}, undefined, { values: {}, provider: { save() {} } });
    await store.persist({ header: ['头'], keys: [] });
    expect(store.notesChanged({ header: ['另一份'], keys: [] })).toBe(false);
  });
});
