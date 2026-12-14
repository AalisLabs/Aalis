import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { parse } from 'yaml';
import custom from '../../packages/plugin-custom-tools/src/index.js';
import { silentLogger } from '../helpers/silent-logger.js';

const base = { name: 'demo', description: '原说明', command: 'echo one' };
async function boot(initial: object = base) {
  const dir = await mkdtemp(join(tmpdir(), 'custom-tools-'));
  const dispose: Array<() => void> = [];
  onTestFinished(async () => {
    for (const fn of dispose) fn();
    await rm(dir, { recursive: true, force: true });
  });
  const file = join(dir, 'demo/tool.yaml');
  await mkdir(dirname(file));
  await writeFile(file, JSON.stringify(initial));
  type Entry = { definition: { function: { name: string } }; handler: (args: object, ctx: object) => Promise<string> };
  const registry = new Map<string, Entry>();
  const local = () => ({
    async writeFile(path: string, content: string, opt?: { exclusive?: boolean }) {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, content, { flag: opt?.exclusive ? 'wx' : 'w' });
    },
  });
  const tools = {
    registerGroup() {},
    register(entry: Entry) {
      const name = entry.definition.function.name;
      registry.set(name, entry);
      return () => registry.delete(name);
    },
    getAll: () => Array.from(registry.keys(), name => ({ name, alias: name, pluginName: custom.name })),
  };
  await custom.apply({
    lifecycle: { use: { id: custom.name, onDispose: (fn: () => void) => dispose.push(fn) } },
    config: { use: {} },
    logger: { use: silentLogger() },
    storage: { use: { content: { mkdir: async () => {}, resolveLocalPath: async () => dir }, local } },
    reach: { use: { shareReadRoot() {}, forCall: async () => ({ require: async () => ({ allowed: true }) }) } },
    sessionManager: { present: false },
    hooks: { use: { middleware() {} } },
    tools: { use: tools },
    webui: { use: { notify: () => ({ clear() {} }) } },
  } as never);
  const call = async (name: string, args: object) =>
    JSON.parse(await registry.get(`custom_tool_${name}`)!.handler(args, { sessionId: 's' }));
  return { call, registry, file, dir };
}

it('连续两次各改一个字段时保留前一次已经写下的说明', async () => {
  const { call, file } = await boot();
  expect(await call('update', { name: 'demo', description: '新说明' })).toMatchObject({ ok: true });
  expect(parse(await readFile(file, 'utf8')).description).toBe('新说明');
  expect(await call('update', { name: 'demo', command: 'echo two' })).toMatchObject({ ok: true });
  expect(parse(await readFile(file, 'utf8'))).toMatchObject({ description: '新说明', command: 'echo two' });
});

it('附件之间有文件和目录冲突时新建失败不留下生效的工具', async () => {
  const { call, dir } = await boot();
  const result = await call('create', {
    ...base,
    name: 'other',
    files: [
      { relPath: 'data', content: 'x' },
      { relPath: 'data/list', content: 'y' },
    ],
  });
  expect(result.error).toContain('冲突');
  await expect(readFile(join(dir, 'other/data'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(readFile(join(dir, 'other/tool.yaml'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
});

it.each([{ required: 42 }, { required: [3] }])('参数表的必填项声明无效时不登记工具 %j', async ({ required }) => {
  const { registry } = await boot({ ...base, parameters: { type: 'object', properties: {}, required } });
  expect(registry.has('demo')).toBe(false);
});

it('定义被同目录其他工具替换后不以原名写回', async () => {
  const { call, file } = await boot();
  const text = JSON.stringify({ ...base, name: 'other' });
  await writeFile(file, text);
  expect((await call('update', { name: 'demo', description: '新说明' })).error).toBeDefined();
  expect(await readFile(file, 'utf8')).toBe(text);
});

it('刚创建的工具尚未登记时重名新建不覆盖其附件', async () => {
  const { call, dir } = await boot();
  const create = (content: string) => call('create', { ...base, name: 'extra', files: [{ relPath: 'data', content }] });
  expect(await create('first')).toMatchObject({ ok: true });
  expect((await create('second')).error).toBeDefined();
  expect(await readFile(join(dir, 'extra/data'), 'utf8')).toBe('first');
});

it.each([
  {},
  { content: null },
  { content: 1 },
  { relPath: 1, content: 'x' },
])('附件字段缺失或不是字符串时整批拒绝，保留定义与原文件 %j', async fields => {
  const { call, file, dir } = await boot();
  const data = join(dir, 'demo/data');
  await writeFile(data, 'keep');
  const result = await call('update', {
    name: 'demo',
    description: '新说明',
    files: [{ relPath: 'data', ...fields }],
  });
  expect(result.error).toContain('字符串');
  expect(await readFile(data, 'utf8')).toBe('keep');
  expect(parse(await readFile(file, 'utf8'))).toEqual(base);
});

it.each([
  [['data', 'data/item'], []],
  [['data/part/item', 'data'], []],
  [['data', 'data'], []],
  [['data', 'Data/item'], []],
  [['data', 'data\\x'], []],
  [['data', 'tool.yaml/item'], []],
  [['data'], ['data/item']],
  [['data/item'], ['data']],
  [['data'], ['data']],
] as const)('更新前拒绝冲突的附件路径，写 %j，删 %j', async (writes, removeFiles) => {
  const { call, dir } = await boot();
  const file = join(dir, 'demo/data');
  await writeFile(file, 'keep');
  const result = await call('update', {
    name: 'demo',
    files: writes.map(relPath => ({ relPath, content: 'changed' })),
    removeFiles,
  });
  expect(result.error).toContain('冲突');
  expect(await readFile(file, 'utf8')).toBe('keep');
});

it('允许同一子目录下的不同文件与空字符串内容', async () => {
  const { call, dir } = await boot();
  const files = ['a/x', 'a/y', 'ab'].map(relPath => ({ relPath, content: '' }));
  expect(await call('update', { name: 'demo', files })).toMatchObject({ ok: true });
  for (const file of files) expect(await readFile(join(dir, 'demo', file.relPath), 'utf8')).toBe('');
});

it.each([{ files: null }, { removeFiles: 'x' }])('附件清单不是数组时不写定义 %j', async args => {
  const { call, file } = await boot();
  const result = await call('update', { name: 'demo', description: '新说明', ...args });
  expect(result.error).toContain('数组');
  expect(parse(await readFile(file, 'utf8'))).toEqual(base);
});

it.each(['缺失', '无效'])('更新时目录中的定义%s，不创建附件', async state => {
  const { call, file, dir } = await boot();
  if (state === '缺失') await rm(file);
  else await writeFile(file, '{}');
  const result = await call('update', { name: 'demo', files: [{ relPath: 'data', content: 'x' }] });
  expect(result.error).toContain('工具定义已变化');
  await expect(readFile(join(dir, 'demo/data'))).rejects.toMatchObject({ code: 'ENOENT' });
});
