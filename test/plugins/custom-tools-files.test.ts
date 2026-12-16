import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { parse } from 'yaml';
import custom from '../../packages/plugin-custom-tools/src/index.js';
import { deferred } from '../helpers/deferred.js';
import { silentLogger } from '../helpers/silent-logger.js';

const base = { name: 'demo', description: '原说明', command: 'echo one' };
async function boot(initial: object = base, beforeWrite?: (text: string) => Promise<void>) {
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
    delete: (path: string) => rm(path, { recursive: true }),
    async writeFile(path: string, content: string, opt?: { exclusive?: boolean }) {
      await beforeWrite?.(content);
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

const growth = vi.hoisted(() => ({ enabled: false }));
vi.mock('node:fs/promises', async original => {
  const fs = await original<typeof import('node:fs/promises')>();
  return {
    ...fs,
    async stat(path: string) {
      const info = await fs.stat(path);
      if (growth.enabled && path.endsWith(join('demo', 'tool.yaml'))) {
        growth.enabled = false;
        await fs.appendFile(path, `\n#${'字'.repeat(70000)}`);
      }
      return info;
    },
  };
});

it('量过大小后定义增长到超过字节上限，即使字符数未超限也不登记', async () => {
  growth.enabled = true;
  onTestFinished(() => {
    growth.enabled = false;
  });
  const { registry, file } = await boot();
  expect((await readFile(file)).length).toBeGreaterThan(200000);
  expect(registry.has('demo')).toBe(false);
});

async function pauseWrite(marker: string) {
  const waiting = deferred();
  const resume = deferred();
  const tools = await boot(base, async text => {
    if (!text.includes(marker)) return;
    waiting.resolve();
    await resume.promise;
  });
  async function resumeAfterOther() {
    const other = await tools.call('create', { ...base, name: 'other', files: [{ relPath: 'data', content: 'ok' }] });
    resume.resolve();
    expect(other.ok).toBe(true);
  }
  return { ...tools, waiting: waiting.promise, resumeAfterOther };
}

it('同名并发新建只写入先到的定义和附件，其他目录不用等待', async () => {
  const { call, dir, waiting, resumeAfterOther } = await pauseWrite('first');
  const create = (content: string) =>
    call('create', { ...base, name: 'extra', description: content, files: [{ relPath: 'data', content }] });
  const first = create('first');
  await waiting;
  const second = create('second');
  await resumeAfterOther();
  expect((await first).ok).toBe(true);
  expect((await second).error).toBeDefined();
  expect(parse(await readFile(join(dir, 'extra/tool.yaml'), 'utf8')).description).toBe('first');
  expect(await readFile(join(dir, 'extra/data'), 'utf8')).toBe('first');
});

it.each(['update', 'delete'])('同一目录更新尚未写完时，后到的 %s 按先后次序执行', async action => {
  const { call, file, waiting, resumeAfterOther } = await pauseWrite('先写');
  const first = call('update', { name: 'demo', description: '先写' });
  await waiting;
  const next = call(action, { name: 'demo', command: 'echo two' });
  await resumeAfterOther();
  expect((await first).ok).toBe(true);
  expect((await next).ok).toBe(true);
  if (action === 'delete') await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
  else expect(parse(await readFile(file, 'utf8'))).toMatchObject({ description: '先写', command: 'echo two' });
});

it('队首完成后，第三次修改仍要等正在写入的队尾', async () => {
  const { call, file, waiting, resumeAfterOther } = await pauseWrite('echo two');
  const update = (fields: object) => call('update', { name: 'demo', ...fields });
  const first = update({ description: '先写' });
  const second = update({ command: 'echo two' });
  await first;
  await waiting;
  const third = update({ description: '最后' });
  await resumeAfterOther();
  expect((await second).ok).toBe(true);
  expect((await third).ok).toBe(true);
  expect(parse(await readFile(file, 'utf8'))).toMatchObject({ description: '最后', command: 'echo two' });
});

it('删除未完成时同名新建报撞名，删除完成后可重新创建', async () => {
  const { call, file } = await boot();
  const removed = call('delete', { name: 'demo' });
  expect((await call('create', base)).error).toContain('已有同名的工具 demo');
  expect((await removed).ok).toBe(true);
  expect((await call('create', { ...base, description: '重建' })).ok).toBe(true);
  expect(parse(await readFile(file, 'utf8')).description).toBe('重建');
});

it('前一项被拒后，排在同一目录的合法修改仍然执行', async () => {
  const { call, file } = await boot();
  const results = await Promise.all([
    call('update', { name: 'demo', parameters: { type: 'string' } }),
    call('update', { name: 'demo', description: '后写' }),
  ]);
  expect(results[0].error).toContain('parameters');
  expect(results[1].ok).toBe(true);
  expect(parse(await readFile(file, 'utf8')).description).toBe('后写');
});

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

it('同名新建遇到目录内已有定义时不覆盖附件，即使登记名与目录名不同', async () => {
  const { call, dir } = await boot({ ...base, name: 'other' });
  const path = join(dir, 'demo/data');
  await writeFile(path, 'first');
  expect((await call('create', { ...base, files: [{ relPath: 'data', content: 'second' }] })).error).toBeDefined();
  expect(await readFile(path, 'utf8')).toBe('first');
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
  expect(result.error).toContain(state === '缺失' ? '工具已不在' : '工具定义已变化');
  await expect(readFile(join(dir, 'demo/data'))).rejects.toMatchObject({ code: 'ENOENT' });
});
