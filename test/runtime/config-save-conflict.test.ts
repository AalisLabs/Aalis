import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
// 用户手改（含刚填的密钥）被静默丢弃。窗口有四种：写完还没读进来、解析失败的草稿、
// 启动期监听未武装、另一个进程写过。
// 契约：盘上内容 ≠ 本进程最后读入或写出的那份即拒写，盘上原样保留、错误只带路径；
// 监听武装后立即核对一次。
// ════════════════════════════════════════════════════════════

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

  it('写完还没读进来（经 ConfigStore）：persist 拒绝，之后手改照样进入文档', async () => {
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

  it('解析失败的草稿读过之后仍受保护', async () => {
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

  it('拒写之后换回来的恰好还是原来那一份：同样按文件核对，被拒的改动不会随下一次保存写出去', async () => {
    const data = join(dir, 'data');
    mkdirSync(data);
    mkdirSync(join(dir, 'other'));
    const file = join(data, 'aalis.config.yaml');
    writeFileSync(file, A);
    writeFileSync(join(dir, 'other', 'aalis.config.yaml'), B);
    const { config, provider } = createFsYamlConfigProvider(file, configLogger);
    const store = createConfigStore(config, provider);
    let delivered = 0;
    stop = store.watch(() => void delivered++);
    await settle();
    store.setPluginConfig('zz-refused', { value: 'refused' });
    // 整个目录换成别的一份又换回来，两次看之间就做完：看到的一直是原来那一份
    renameSync(data, join(dir, 'away'));
    renameSync(join(dir, 'other'), data);
    const saving = store.persist(NO_NOTES);
    renameSync(data, join(dir, 'other'));
    renameSync(join(dir, 'away'), data);
    await expect(saving).rejects.toBeInstanceOf(ConfigSaveRefusedError);
    expect(await waitFor(() => delivered === 1)).toBe(true);
    await store.persist(NO_NOTES);
    expect(readFileSync(file, 'utf-8')).not.toContain('refused');
  });

  it('武装即核对：武装前的外部修改在武装后投递，之后 save 不再拒写', async () => {
    writeFileSync(path, A);
    const { provider } = createFsYamlConfigProvider(path, configLogger);
    writeFileSync(path, B);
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
