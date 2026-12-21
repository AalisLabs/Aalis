import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type ConfigProvider, createConfigStore } from '../../packages/core/src/config-store.js';
import { type ConfigDocument, ConfigSaveRefusedError } from '../../packages/core/src/index.js';
import { createFsYamlConfigProvider } from '../../packages/runtime/src/providers.js';
import { DefaultLogger, LogHub } from '../../packages/schema-log/src/index.js';
import { NO_NOTES } from '../fixtures/app.js';
import { quiet, settle, sleep, waitFor } from '../helpers/fs-watch.js';

const hub = new LogHub();
const configLogger = new DefaultLogger('aalis:config', 'info', hub);

// ════════════════════════════════════════════════════════════
// 配置落盘的读-改-写竞态：save 此前不看盘上实况，整份覆写进程内的旧文档，
// 用户手改（含刚填的密钥）被静默丢弃。窗口有四种：去抖窗口内、解析失败的草稿、
// 启动期监听未武装、另一个进程写过。
// 契约：盘上内容 ≠ 本进程最后读入或写出的那份即拒写，盘上原样保留、错误只带路径；
// 监听武装后立即核对一次；fs.watch 不可用时告警。
// ════════════════════════════════════════════════════════════

// fs.watch 不可用的平台 / 挂载无法在测试机上造出来：只在打开开关时让它抛错，其余用例走真实实现。
// 监听出错（Windows 上被监听的目录被删）同样造不出来：记下最近一个 watcher，用例自己让它发 error
const watchFault = vi.hoisted(() => ({ fail: false, last: undefined as import('node:fs').FSWatcher | undefined }));
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    watch: (...args: Parameters<typeof fs.watch>) => {
      if (watchFault.fail) throw new Error('ENOSYS: watch unavailable');
      watchFault.last = fs.watch(...args);
      return watchFault.last;
    },
  };
});

const A = 'logLevel: info\nplugins:\n  llm-openai:\n    model: x\n  cli: {}\n';
const B = A.replace('model: x\n', 'model: x\n    apiKey: sk-PLACEHOLDER\n');

/** `ConfigProvider.save` 在契约上可选；缺失时立刻抛，免得用例退化成恒真。 */
function saveOf(provider: ConfigProvider): (config: ConfigDocument) => void {
  const save = provider.save;
  if (!save) throw new Error('createFsYamlConfigProvider 必须提供 save');
  return config => void save(config, NO_NOTES);
}

let dir: string;
let path: string;
let stop: (() => void) | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aalis-cfg-conflict-'));
  path = join(dir, 'aalis.config.yaml');
  stop = undefined;
});

afterEach(() => {
  stop?.();
  watchFault.fail = false;
  watchFault.last = undefined;
  rmSync(dir, { recursive: true, force: true });
});

describe('save 写前比对磁盘实况', () => {
  it('未武装监听时的外部修改：save 拒写，盘上原样，错误不带内容', () => {
    writeFileSync(path, A);
    const { provider } = createFsYamlConfigProvider(path, configLogger);
    writeFileSync(path, B);
    let err: unknown;
    try {
      saveOf(provider)({ logLevel: 'info', plugins: {} });
    } catch (e) {
      err = e;
    }
    expect(String(err)).toMatch(/外部修改/);
    expect(String(err)).toContain(path);
    expect(String(err)).not.toContain('sk-PLACEHOLDER');
    expect(readFileSync(path, 'utf-8')).toBe(B);
  });

  // Windows 没有这样的权限位，root 不受它管
  it.runIf(process.platform !== 'win32' && process.getuid?.() !== 0)(
    '写前读不了盘上的文件（没有读权限）：save 抛出，不当成没有文件去盖掉它',
    () => {
      writeFileSync(path, A);
      const { provider } = createFsYamlConfigProvider(path, configLogger);
      writeFileSync(path, B);
      chmodSync(path, 0o200);
      expect(() => saveOf(provider)({ logLevel: 'info', plugins: {} })).toThrow('EACCES');
      chmodSync(path, 0o600);
      expect(readFileSync(path, 'utf-8')).toBe(B);
    },
  );

  it('去抖窗口内（经 ConfigStore）：persist 拒绝，去抖到期后手改进入文档', async () => {
    writeFileSync(path, A);
    const { config, provider } = createFsYamlConfigProvider(path, configLogger);
    const store = createConfigStore(config, provider);
    let changes = 0;
    stop = store.watch(() => changes++);
    await settle();

    writeFileSync(path, B);
    store.setPluginConfig('cli', { lastView: 'logs' });
    await expect(store.persist(NO_NOTES)).rejects.toThrow(/外部修改/);
    expect(await waitFor(() => changes >= 1)).toBe(true);
    expect(store.getPluginConfig('llm-openai').apiKey).toBe('sk-PLACEHOLDER');
    expect(readFileSync(path, 'utf-8')).toBe(B);
  });

  it('解析失败的草稿在去抖之后仍受保护', async () => {
    writeFileSync(path, A);
    const { provider } = createFsYamlConfigProvider(path, configLogger);
    stop = provider.watch?.(() => {});
    await settle();

    const draft = 'logLevel: info\nplugins:\n  a:\n    x: 1\n   apiKey: sk-PLACEHOLDER\n';
    writeFileSync(path, draft);
    await sleep(900);
    expect(() => saveOf(provider)({ logLevel: 'info', plugins: {} })).toThrow(/外部修改/);
    expect(readFileSync(path, 'utf-8')).toBe(draft);
  });

  // 配置只收纯数据：递归别名解出的成环数组、带 !! 标签的值、非有限数让整份文档被拒，不论在插件配置段、别的顶层键还是根节点，
  // 文档与运行态都不动，之后的保存同解析失败一样拒写，不把这份手改整份盖掉
  it.each([
    ['插件配置段里成环', A.replace('model: x\n', 'model: y\n    rows: &r [1, *r]\n')],
    ['别的顶层键里成环', `${A.replace('model: x\n', 'model: y\n')}extra: &r [1, *r]\n`],
    ['插件配置段里带 !!timestamp 标签的值', A.replace('model: x\n', 'model: y\n    since: !!timestamp 2020-01-01\n')],
    ['别的顶层键里带 !!set 标签的值', `${A.replace('model: x\n', 'model: y\n')}extra: !!set { a, b }\n`],
    ['别的顶层键写成 .inf', `${A.replace('model: x\n', 'model: y\n')}extra: .inf\n`],
    ['服务偏好里写成 .inf', `${A.replace('model: x\n', 'model: y\n')}servicePreferences:\n  llm: .inf\n`],
    ['整份文件的根节点带 !!set 标签', '!!set { a, b }\n'],
    ['整份文件是一个列表', '- a\n'],
  ])('收不下的配置（%s）：本次变更不生效，之后的保存拒写、盘上原样', async (_where, edited) => {
    writeFileSync(path, A);
    const { config, provider } = createFsYamlConfigProvider(path, configLogger);
    const store = createConfigStore(config, provider);
    let changes = 0;
    stop = store.watch(() => changes++);
    await settle();

    writeFileSync(path, edited);
    await quiet();
    expect(changes).toBe(0);
    expect(store.getPluginConfig('llm-openai').model).toBe('x');
    expect(Object.hasOwn(store.getAll(), 'extra')).toBe(false);
    store.setPluginConfig('cli', { lastView: 'logs' });
    await expect(store.persist(NO_NOTES)).rejects.toThrow(/外部修改/);
    expect(readFileSync(path, 'utf-8')).toBe(edited);
  });

  it('拒写之后把文件原样改回：这次变更照样投递，宿主据此按文件核对；核对后恢复去重', async () => {
    writeFileSync(path, A);
    const { provider } = createFsYamlConfigProvider(path, configLogger);
    const seen: Partial<ConfigDocument>[] = [];
    stop = provider.watch?.(c => seen.push(c));
    await settle();

    writeFileSync(path, `${A}  broken: [\n`);
    await quiet(); // 解析失败，本次变更被搁置
    // 调用方的文档已改（logLevel: debug），落盘被拒：文档从此领先于文件
    expect(() => saveOf(provider)({ logLevel: 'debug', plugins: {} })).toThrow(ConfigSaveRefusedError);
    writeFileSync(path, A); // 原样恢复：内容与最后生效的那份逐字节相同
    expect(await waitFor(() => seen.length >= 1), '原样恢复被当成空变更跳过，文档与运行态不会回到文件').toBe(true);
    expect(seen[0].logLevel).toBe('info');

    writeFileSync(path, A);
    await quiet();
    expect(seen, '核对之后同内容的事件照常去重').toHaveLength(1);
  });

  it('拒写之后改成处理器收不下的内容、再原样改回：改回的这次照样投递', async () => {
    writeFileSync(path, A);
    const { provider } = createFsYamlConfigProvider(path, configLogger);
    let tries = 0;
    const seen: Partial<ConfigDocument>[] = [];
    stop = provider.watch?.(c => {
      tries++;
      if (c.logLevel === 'warn') throw new Error('zz-rejected');
      seen.push(c);
    });
    await settle();

    writeFileSync(path, A.replace('info', 'warn'));
    expect(() => saveOf(provider)({ logLevel: 'debug', plugins: {} })).toThrow(ConfigSaveRefusedError);
    expect(await waitFor(() => tries === 1)).toBe(true);
    writeFileSync(path, A);
    expect(await waitFor(() => seen.length === 1), '文档还领先于文件，要按文件核对').toBe(true);
  });

  it('武装即核对：武装前的外部修改在武装后投递，之后 save 不再拒写', async () => {
    writeFileSync(path, A);
    const { provider } = createFsYamlConfigProvider(path, configLogger);
    writeFileSync(path, B);
    // macOS 的 FSEvents 会补报武装前一瞬的写入；隔开一段再武装，测到的才是核对本身。
    await sleep(200);
    const seen: Partial<ConfigDocument>[] = [];
    stop = provider.watch?.(c => seen.push(c));
    expect(await waitFor(() => seen.length >= 1, 2000)).toBe(true);
    expect(seen[0]?.plugins?.['llm-openai']?.apiKey).toBe('sk-PLACEHOLDER');
    expect(() => saveOf(provider)(seen[0] as ConfigDocument)).not.toThrow();
  });

  it('守卫：连续自写回不误拒；外部修改生效后恢复保存；文件不存在照写', async () => {
    writeFileSync(path, A);
    const { provider } = createFsYamlConfigProvider(path, configLogger);
    const save = saveOf(provider);
    save({ logLevel: 'debug', plugins: {} });
    save({ logLevel: 'warn', plugins: {} });

    const seen: Partial<ConfigDocument>[] = [];
    stop = provider.watch?.(c => seen.push(c));
    await settle();
    writeFileSync(path, B);
    expect(await waitFor(() => seen.length >= 1)).toBe(true);
    save({ ...seen[0], logLevel: 'error' } as ConfigDocument);
    expect(readFileSync(path, 'utf-8')).toContain('apiKey');

    const fresh = join(dir, 'new.yaml');
    const created = createFsYamlConfigProvider(fresh, configLogger);
    saveOf(created.provider)({ logLevel: 'info', plugins: {} });
    expect(existsSync(fresh)).toBe(true);
  });
});

describe('监听不了', () => {
  it.each([
    ['fs.watch 不可用', () => path, true, 'ENOSYS'],
    ['文件所在的目录不存在', () => join(dir, 'missing', 'aalis.config.yaml'), false, 'ENOENT'],
  ] as const)('%s：告警一次，点名原因，说明手改需重启才生效', (_case, file, fail, reason) => {
    const { provider } = createFsYamlConfigProvider(file(), configLogger);
    const warns: string[] = [];
    const offHub = hub.onEntry(e => {
      if (e.level === 'warn' && e.scope === 'aalis:config') warns.push(e.message);
    });
    try {
      watchFault.fail = fail;
      stop = provider.watch?.(() => {});
      expect(warns).toHaveLength(1);
      expect(warns[0]).toMatch(/无法监听配置文件变更.*重启/);
      expect(warns[0]).toContain(reason);
    } finally {
      offHub();
    }
  });
});

describe('fs.watch 出错', () => {
  it('告警并停止监听，不成为未捕获异常（未接 error 的 watcher 发 error 会带倒进程）', () => {
    const warns: string[] = [];
    const offHub = hub.onEntry(e => {
      if (e.level === 'warn' && e.scope === 'aalis:config') warns.push(e.message);
    });
    try {
      writeFileSync(path, A);
      const { provider } = createFsYamlConfigProvider(path, configLogger);
      stop = provider.watch?.(() => {});
      const watcher = watchFault.last;
      expect(watcher).toBeDefined();
      const close = vi.spyOn(watcher as import('node:fs').FSWatcher, 'close');
      expect(() => watcher?.emit('error', new Error('EPERM: operation not permitted'))).not.toThrow();
      // 「已停止监听」属实：出错的 watcher 当场关掉
      expect(close).toHaveBeenCalledTimes(1);
      expect(warns).toHaveLength(1);
      expect(warns[0]).toMatch(/^配置文件监听出错，已停止监听（EPERM: operation not permitted）：.*重启/);
    } finally {
      offHub();
    }
  });
});
