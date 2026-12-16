import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { parse } from 'yaml';
import custom from '../../packages/plugin-custom-tools/src/index.js';
import { deferred } from '../helpers/deferred.js';
import { silentLogger } from '../helpers/silent-logger.js';

const base = { name: 'demo', description: '原说明', command: 'echo one' };
async function boot(
  initial: object = base,
  beforeWrite?: (text: string) => Promise<void>,
  beforeMove?: () => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), 'custom-tools-'));
  const dispose: Array<() => void> = [];
  onTestFinished(async () => {
    for (const fn of dispose) fn();
    await rm(dir, { recursive: true, force: true });
  });
  const listWorkspaces = () => ['p', 'q'].map(id => ({ id, root: join(dir, id) }));
  const file = beforeMove ? join(dir, 'p/.aalis/tools/folder/tool.yaml') : join(dir, 'demo/tool.yaml');
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(initial));
  type Entry = {
    place?: string;
    definition: { function: { name: string } };
    handler: (args: object, ctx: object) => Promise<string>;
  };
  const registry = new Map<string, Entry>();
  const local = () => ({
    async stat(path: string) {
      return { isDirectory: (await stat(path)).isDirectory() };
    },
    async move(source: string, target: string) {
      await beforeMove?.();
      await rename(source, target);
    },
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
      return () => {
        if (registry.get(name) === entry) registry.delete(name);
      };
    },
    getAll: () =>
      Array.from(registry, ([name, entry]) => ({ name, alias: name, place: entry.place, pluginName: custom.name })),
  };
  await custom.apply({
    lifecycle: { use: { id: custom.name, onDispose: (fn: () => void) => dispose.push(fn) } },
    config: { use: {} },
    logger: { use: silentLogger() },
    storage: { use: { content: { mkdir: async () => {}, resolveLocalPath: async () => dir }, local } },
    reach: { use: { shareReadRoot() {}, forCall: async () => ({ require: async () => ({ allowed: true }) }) } },
    sessionManager: {
      present: !!beforeMove,
      use: { listWorkspaces, placeOf: (id: string) => ({ key: `workspace:${id}` }) },
    },
    hooks: { use: { middleware() {} } },
    tools: { use: tools },
    webui: { use: { notify: () => ({ clear() {} }) } },
  } as never);
  const call = async (name: string, args: object, sessionId = 's') =>
    JSON.parse(await registry.get(`custom_tool_${name}`)!.handler(args, { sessionId }));
  return { call, registry, file, dir };
}

const growth = vi.hoisted(() => ({ enabled: false, bytes: 0, path: '' }));
vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>();
  return {
    ...fs,
    createReadStream(path: string, options: Parameters<typeof fs.createReadStream>[1]) {
      const stream = fs.createReadStream(path, options);
      if (path === growth.path)
        stream.on('data', chunk => {
          growth.bytes += chunk.length;
        });
      return stream;
    },
  };
});
vi.mock('node:fs/promises', async original => {
  const fs = await original<typeof import('node:fs/promises')>();
  return {
    ...fs,
    async stat(path: string) {
      const info = await fs.stat(path);
      if (growth.enabled && path.endsWith(join('demo', 'tool.yaml'))) {
        growth.enabled = false;
        growth.path = path;
        await fs.appendFile(path, `\n#${'字'.repeat(150000)}`);
      }
      return info;
    },
  };
});

it('量过大小后定义增长到超过字节上限，即使字符数未超限也不登记', async () => {
  growth.enabled = true;
  onTestFinished(() => {
    growth.enabled = false;
    growth.path = '';
  });
  const { registry, file } = await boot();
  expect(growth.bytes).toBe(200001);
  expect((await readFile(file, 'utf8')).length).toBeLessThan(200000);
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
  return { ...tools, waiting: waiting.promise, resume: resume.resolve };
}

it('工具名与目录名不同时，提升完成后另一项目的同名新建被拒绝', async () => {
  const started = deferred();
  const gate = deferred();
  const write = vi.fn(async () => {});
  const { call, dir, registry } = await boot(base, write, async () => {
    started.resolve();
    await gate.promise;
  });
  const promote = call('promote', { name: 'demo' }, 'p');
  await started.promise;
  const create = call('create', base, 'q');
  const other = call('create', { ...base, name: 'other' }, 'q');
  await new Promise(resolve => setImmediate(resolve));
  expect.soft(write).not.toHaveBeenCalled();
  gate.resolve();
  expect((await promote).ok).toBe(true);
  expect([(await other).ok, registry.get('other')?.place]).toEqual([true, 'workspace:q']);
  expect((await create).error).toContain('已有同名的工具 demo');
  expect(parse(await readFile(join(dir, 'folder/tool.yaml'), 'utf8'))).toEqual(base);
  await expect(readFile(join(dir, 'q/.aalis/tools/demo/tool.yaml'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('同名并发新建只写入先到的定义和附件', async () => {
  const { call, dir, waiting, resume } = await pauseWrite('first');
  const create = (content: string) =>
    call('create', { ...base, name: 'extra', description: content, files: [{ relPath: 'data', content }] });
  const first = create('first');
  await waiting;
  const second = create('second');
  resume();
  expect((await first).ok).toBe(true);
  expect((await second).error).toBeDefined();
  expect(parse(await readFile(join(dir, 'extra/tool.yaml'), 'utf8')).description).toBe('first');
  expect(await readFile(join(dir, 'extra/data'), 'utf8')).toBe('first');
});

it.each(['update', 'delete'])('同一目录更新尚未写完时，后到的 %s 按先后次序执行', async action => {
  const { call, file, waiting, resume } = await pauseWrite('先写');
  const first = call('update', { name: 'demo', description: '先写' });
  await waiting;
  const next = call(action, { name: 'demo', command: 'echo two' });
  resume();
  expect((await first).ok).toBe(true);
  expect((await next).ok).toBe(true);
  if (action === 'delete') await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
  else expect(parse(await readFile(file, 'utf8'))).toMatchObject({ description: '先写', command: 'echo two' });
});

it('队首完成后，第三次修改仍要等正在写入的队尾', async () => {
  const { call, file, waiting, resume } = await pauseWrite('echo two');
  const update = (fields: object) => call('update', { name: 'demo', ...fields });
  const first = update({ description: '先写' });
  const second = update({ command: 'echo two' });
  await first;
  await waiting;
  const third = update({ description: '最后' });
  resume();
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

it.each([
  [{ properties: [] }, 'properties'],
  [{ required: 42 }, 'required'],
  [{ properties: { 1: {} }, required: [1] }, 'required'],
  [{ required: ['missing'] }, 'required'],
  [{ properties: { valid: {} }, required: ['valid', 'constructor'] }, 'required'],
  [{ items: [{ type: 'string' }] }, 'items'],
  [{ items: { type: 'strnig' } }, 'items'],
] as const)('新建与修改拒绝内层参数 %j，指出位置且不写文件', async (schema, field) => {
  const { call, dir, file } = await boot();
  const parameters = { type: 'object', properties: { options: { items: schema } } };
  const path = `parameters.options.items.${field}`;
  expect((await call('create', { ...base, name: 'other', parameters })).error).toContain(path);
  expect((await call('update', { name: 'demo', parameters })).error).toContain(path);
  expect(await readFile(file, 'utf8')).toBe(JSON.stringify(base));
  await expect(readFile(join(dir, 'other/tool.yaml'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('必填项只匹配本层的属性，嵌套属性不受环境变量命名限制', async () => {
  const { call, file } = await boot();
  const child = { properties: { 'a-b': {} }, required: ['a-b'] };
  const parameters = { type: 'object', properties: { options: child }, required: ['a-b'] };
  expect((await call('update', { name: 'demo', parameters })).error).toContain('parameters.required');
  parameters.required = ['options'];
  expect((await call('update', { name: 'demo', parameters })).ok).toBe(true);
  expect(parse(await readFile(file, 'utf8')).parameters).toEqual(parameters);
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
  const { call, dir, file: yaml } = await boot();
  const file = join(dir, 'demo/data');
  await writeFile(file, 'keep');
  const result = await call('update', {
    name: 'demo',
    description: '新说明',
    files: writes.map(relPath => ({ relPath, content: 'changed' })),
    removeFiles,
  });
  expect(result.error).toContain('冲突');
  expect(parse(await readFile(yaml, 'utf8'))).toEqual(base);
  expect(await readFile(file, 'utf8')).toBe('keep');
});

it('待写的第二个附件是已有目录时，首个附件和定义都不写入', async () => {
  const { call, file } = await boot();
  const first = join(dirname(file), 'first');
  await writeFile(first, 'keep');
  await mkdir(join(dirname(file), 'taken'));
  const result = await call('update', {
    name: 'demo',
    description: '新说明',
    files: [
      { relPath: 'first', content: 'new' },
      { relPath: 'taken', content: 'second' },
    ],
  });
  expect(result.error).toMatch(/附件路径 \S+\/demo\/taken 是目录/);
  expect(await readFile(first, 'utf8')).toBe('keep');
  expect(parse(await readFile(file, 'utf8'))).toEqual(base);
});

it('允许同一子目录下的不同文件与空字符串内容，可覆盖已有普通文件', async () => {
  const { call, dir } = await boot();
  await writeFile(join(dir, 'demo/ab'), 'keep');
  const files = ['a/x', 'a/y', 'ab'].map(relPath => ({ relPath, content: '' }));
  expect(await call('update', { name: 'demo', files })).toMatchObject({ ok: true });
  for (const file of files) expect(await readFile(join(dir, 'demo', file.relPath), 'utf8')).toBe('');
});

it.each(['缺失', '无效'])('更新时目录中的定义%s，不创建附件', async state => {
  const { call, file, dir } = await boot();
  if (state === '缺失') await rm(file);
  else await writeFile(file, '{}');
  const result = await call('update', { name: 'demo', files: [{ relPath: 'data', content: 'x' }] });
  expect(result.error).toContain(state === '缺失' ? '工具已不在' : '工具定义已变化');
  await expect(readFile(join(dir, 'demo/data'))).rejects.toMatchObject({ code: 'ENOENT' });
});
