import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { storage } from '../../packages/api-storage/src/index.js';
import { tools as toolsService } from '../../packages/api-tools/src/index.js';
import { App, services } from '../../packages/core/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { type PageHost, pageHost } from '../fixtures/page-host.js';
import { toolRequest } from '../fixtures/tool-call.js';
import { registerWorkflow } from '../fixtures/workflow.js';
import { holdStep } from '../helpers/hold-step.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 工作流定义的当场校验。
// 一、新定义的 id 是新定义文件的文件名（<id>.yaml），只收各种文字的字母（含组合符号）、数字、下划线与连字符，不收看不见的
//    韩文填充字母：带 ../ 的 id 把写与删引到定义目录之外。新定义不合规的报错、不保存；要写的 <id>.yaml
//    已经存在、存的是另一个 id 的定义（另一条定义的文件，或不分大小写与字形的卷上另一个 id 的文件）的同样拒收。定义目录里的定义
//    按文件载入，只拒空 id 与带 / \ NUL 的；改写与删除对的都是载入时的文件，不按 id 拼路径；删除只对已载入的定义动存储，
//    别的 id 回 false、不碰文件。
// 二、启用的定义触发器写错的当场拒收、不保存：cron 交 cron-engine 校验；interval 的 seconds 要是大于 0、不超过上限（约 24.8 天）
//    的数，超过的交给 setInterval 会溢出成每毫秒触发；once 的 runAt 要写明年月日。停用的不注册触发器，不校验它，启用时再校验。
//    定义目录里触发器写错的照常载入，按同一条规则不注册、不触发（间隔超上限、是负数、是 0、写成字符串的都一样），工作流页上
//    写触发源不可用与原因。
// 三、wait 节点的 seconds 与 agent 节点的 timeoutSeconds 同样交给定时器，不超过同一个上限，超过的报错、不保存。
// 真 storage-local（数据目录是临时目录）、真 tools 与 cron-engine；工具调用经放行一切的执行守卫。
// ════════════════════════════════════════════════════════════

const yamlOf = (id?: string, trigger = '  type: manual') => `${id === undefined ? '' : `id: ${JSON.stringify(id)}`}
trigger:
${trigger}
nodes:
  - id: w
    type: wait
    seconds: 0
`;
const badId = (id: string) => `工作流 id 只能用字母、数字、下划线与连字符（它是定义文件的文件名）：${id}`;
const fileTaken = (file: string, other: string, id: string) =>
  `定义文件 ${file} 已被工作流 ${other} 占用，请给工作流 ${id} 换一个 id（文件系统不分大小写或字形时，看着不同的 id 也会落到同一个文件）`;
/** 临时目录所在的卷不分大小写（macOS 默认的 APFS）：不同的 id 会落到同一个定义文件 */
const caseInsensitive = (() => {
  const dir = mkdtempSync(join(tmpdir(), 'aalis-wf-case-'));
  try {
    writeFileSync(join(dir, 'a'), '');
    return existsSync(join(dir, 'A'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
})();
const badInterval = (value: string) => `间隔须大于 0 且不超过 2,147,483 秒（约 24.8 天）：${value}`;
const badRunAt = (runAt: string) =>
  `once 触发器的 runAt 读不成时间：${runAt}。要写成 2026-12-24T08:00 这样：年月日写全、有这一天，带 T 的月、日、时、分各两位、用连字符`;

let base: string;
let app: App;
let pages: PageHost;

/** 本插件的内容目录 self:/subagent/ 下的文件：定义目录在它下面的 workflows/ */
const contentFile = (...path: string[]) => join(base, 'self', 'subagent', ...path);
const defsDir = () => contentFile('workflows');

async function boot(): Promise<void> {
  app = new App({ logger: silentLogger() });
  await registerHubs(app);
  pages = pageHost();
  await registerWorkflow(app, pages, base);
  app.bind({ tools: toolsService }).tools.use.setExecutionGuard(async () => ({ ok: true }));
}

/** 调一个工具，结果按 JSON 读 */
async function tool(
  name: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const result = await app
    .bind({ tools: toolsService })
    .tools.use.execute(
      name,
      args,
      toolRequest({ sessionId: 'internal', platform: 'webui', userId: 'console', signal }),
    );
  return JSON.parse(result.content);
}

/** 载入着的定义 */
const listed = async () => (await tool('workflow_list', {})).workflows as Array<{ id: string; enabled: boolean }>;
const ids = async () => (await listed()).map(def => def.id).sort();
/** 经 workflow_remove 删，回删没删掉 */
const remove = async (id: string) => 'ok' in (await tool('workflow_remove', { id }));
/** 跑过的运行 */
const runs = async () => (await tool('workflow_get_runs', {})).runs as unknown[];

const defineOnPage = async (yaml: string) =>
  toSource(await pages.act('workflows', 'defineWorkflow', { input: { yaml, persist: true } }));

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'aalis-wf-checks-'));
  mkdirSync(defsDir(), { recursive: true });
  writeFileSync(contentFile('notes.yaml'), 'keep: true\n');
});

afterEach(async () => {
  vi.useRealTimers();
  await app.stop();
  pages.dispose();
  rmSync(base, { recursive: true, force: true });
});

describe('工作流标识、文件占用与输出名', () => {
  it('不合规的 id：workflow_define 与工作流页都报错，不写文件', async () => {
    await boot();
    expect(await tool('workflow_define', { yaml: yamlOf('../notes') })).toEqual({ error: badId('../notes') });
    expect(await defineOnPage(yamlOf('a/b'))).toEqual({ status: 500, body: { error: badId('a/b') } });
    expect(readFileSync(contentFile('notes.yaml'), 'utf-8')).toBe('keep: true\n');
    expect(readdirSync(defsDir())).toEqual([]);
    expect(await listed()).toEqual([]);

    expect(await tool('workflow_define', { yaml: yamlOf('zz-ok_1') })).toMatchObject({ ok: true, id: 'zz-ok_1' });
    expect(readdirSync(defsDir())).toEqual(['zz-ok_1.yaml']);
  });

  it('中文等各种文字的字母照收：定义目录里的照常载入，新定义照常写文件', async () => {
    writeFileSync(join(defsDir(), '每日汇总.yaml'), yamlOf('每日汇总'));
    await boot();
    expect(await ids()).toEqual(['每日汇总']);
    expect(await tool('workflow_define', { yaml: yamlOf('周报_2') })).toMatchObject({ ok: true, id: '周报_2' });
    expect(readdirSync(defsDir()).sort()).toEqual(['周报_2.yaml', '每日汇总.yaml'].sort());
  });

  it('删除只对已载入的定义动存储：借 ../ 删不到定义目录之外，载入失败的定义文件也不删，都回不存在', async () => {
    mkdirSync(contentFile('project'));
    writeFileSync(contentFile('project', 'docker-compose.yaml'), 'services: {}\n');
    // 依赖未知节点：校验不过，不载入
    writeFileSync(
      join(defsDir(), 'zz-broken.yaml'),
      'id: zz-broken\ntrigger:\n  type: manual\nnodes:\n  - id: a\n    type: wait\n    seconds: 0\n    deps: [nope]\n',
    );
    await boot();
    expect(await tool('workflow_remove', { id: '../notes' })).toEqual({ error: '工作流不存在' });
    expect(await remove('../project/docker-compose')).toBe(false);
    expect(await remove('zz-broken')).toBe(false);
    expect(existsSync(contentFile('notes.yaml'))).toBe(true);
    expect(existsSync(contentFile('project', 'docker-compose.yaml'))).toBe(true);
    expect(existsSync(join(defsDir(), 'zz-broken.yaml'))).toBe(true);
  });

  it('新定义：各种文字要用的组合符号照收；空格、点等仍不收，看不见的韩文填充字母不收', async () => {
    await boot();
    for (const id of ['สรุป', 'café'.normalize('NFD'), 'データ'.normalize('NFD')]) {
      expect(await tool('workflow_define', { yaml: yamlOf(id) }), id).toMatchObject({ ok: true, id });
    }
    for (const id of ['每日 汇总.v2', '\u3164', 'a\u115Fb', 'x\u1160', '\uFFA0周报']) {
      expect(await tool('workflow_define', { yaml: yamlOf(id) }), JSON.stringify(id)).toEqual({ error: badId(id) });
    }
    expect(await listed()).toHaveLength(3);
    expect(readdirSync(defsDir())).toHaveLength(3);
  });

  it('定义目录里新定义收不下的 id（空格、点、全角括号、间隔号、泰文、NFD）照常载入，能覆盖、停用和删除，对的是载入时的文件', async () => {
    const names = ['每日 汇总.v2', '日报（周一）', '周报·新', 'สรุป', 'データ'.normalize('NFD')];
    for (const id of names) writeFileSync(join(defsDir(), `${id}.yaml`), yamlOf(id));
    await boot();
    expect(await ids()).toEqual([...names].sort());
    for (const id of names) {
      expect(await tool('workflow_define', { yaml: yamlOf(id) }), id).toMatchObject({ ok: true, id });
      expect(toSource(await pages.act('workflows', 'disableWorkflow', { rowKey: id })), id).toEqual({
        status: 200,
        body: { message: `已停用 ${id}` },
      });
      expect(readFileSync(join(defsDir(), `${id}.yaml`), 'utf-8'), id).toContain('enabled: false');
      expect(await remove(id), id).toBe(true);
    }
    expect(readdirSync(defsDir())).toEqual([]);
  });

  it('文件名与 id 不同、.yml 的定义：改写与删除对载入时的文件，不碰恰好叫 <id>.yaml 的另一条', async () => {
    writeFileSync(join(defsDir(), 'x.yml'), yamlOf('x'));
    writeFileSync(join(defsDir(), 'a.yaml'), yamlOf('b'));
    writeFileSync(join(defsDir(), 'b.yaml'), yamlOf('c'));
    await boot();
    expect(await ids()).toEqual(['b', 'c', 'x']);

    expect(toSource(await pages.act('workflows', 'disableWorkflow', { rowKey: 'b' }))).toMatchObject({ status: 200 });
    expect(readFileSync(join(defsDir(), 'a.yaml'), 'utf-8')).toContain('enabled: false');
    expect(readFileSync(join(defsDir(), 'b.yaml'), 'utf-8')).toBe(yamlOf('c'));

    expect(await remove('x')).toBe(true);
    expect(await remove('b')).toBe(true);
    expect(readdirSync(defsDir())).toEqual(['b.yaml']);
    expect(readFileSync(join(defsDir(), 'b.yaml'), 'utf-8')).toBe(yamlOf('c'));
    expect(await ids()).toEqual(['c']);
  });

  it.each(['保存', '停用', '启用', '删除'])('文件换主时拒绝%s，注明归属并保留文件与内存', async action => {
    const path = join(defsDir(), 'draft.yml');
    const enabled = action !== '启用';
    writeFileSync(path, `${yamlOf('first')}enabled: ${enabled}\n`);
    await boot();
    const replacement = yamlOf('second');
    writeFileSync(path, replacement);
    const conflict = fileTaken('draft.yml', 'second', 'first');
    if (action === '保存')
      expect(await tool('workflow_define', { yaml: yamlOf('first') })).toEqual({ error: conflict });
    else if (action === '删除') expect(await tool('workflow_remove', { id: 'first' })).toEqual({ error: conflict });
    else {
      const result = await pages.act('workflows', enabled ? 'disableWorkflow' : 'enableWorkflow', { rowKey: 'first' });
      expect(toSource(result)).toEqual({ status: 500, body: { error: conflict } });
    }
    expect(readFileSync(path, 'utf8')).toBe(replacement);
    expect(await listed()).toMatchObject([{ id: 'first', enabled }]);
  });

  it('替换定义省略标识时按实际文件名认归属，删除原工作流不能删掉它', async () => {
    const path = join(defsDir(), 'other.yml');
    writeFileSync(path, yamlOf('first'));
    await boot();
    const replacement = yamlOf();
    writeFileSync(path, replacement);
    expect(await tool('workflow_remove', { id: 'first' })).toEqual({ error: fileTaken('other.yml', 'other', 'first') });
    expect(readFileSync(path, 'utf8')).toBe(replacement);
  });

  it.runIf(caseInsensitive)('替换文件只改了大小写且省略标识，按目录里实际的文件名判归属', async () => {
    const path = join(defsDir(), 'first.yml');
    writeFileSync(path, yamlOf('first'));
    await boot();
    rmSync(path);
    const replacement = yamlOf();
    writeFileSync(join(defsDir(), 'First.yml'), replacement);
    expect(await tool('workflow_remove', { id: 'first' })).toEqual({ error: fileTaken('first.yml', 'First', 'first') });
    expect(readFileSync(path, 'utf8')).toBe(replacement);
  });

  it('载入的文件缺失或 YAML 无法解析时仍可写回原路径和删除', async () => {
    const path = join(defsDir(), 'draft.yml');
    writeFileSync(path, yamlOf('first'));
    await boot();
    for (const damaged of [
      undefined,
      'bad: [',
      'id: other',
      yamlOf(''),
      yamlOf('../other'),
      yamlOf('other').replace('seconds: 0', 'seconds: -1'),
    ]) {
      if (damaged === undefined) rmSync(path);
      else writeFileSync(path, damaged);
      expect(await tool('workflow_define', { yaml: yamlOf('first') })).toMatchObject({ ok: true });
      expect(readFileSync(path, 'utf8')).toContain('id: first');
    }
    writeFileSync(path, 'bad: [');
    expect(await remove('first')).toBe(true);
    expect(existsSync(path)).toBe(false);
  });

  it.each([true, false])('新建时拒绝覆盖声明其他 id 的文件并写明占用者，定义完整为 %s', async complete => {
    const text = complete ? yamlOf('b') : 'id: b';
    writeFileSync(join(defsDir(), 'a.yaml'), text);
    await boot();
    expect(await tool('workflow_define', { yaml: yamlOf('a') })).toEqual({ error: fileTaken('a.yaml', 'b', 'a') });
    expect(readFileSync(join(defsDir(), 'a.yaml'), 'utf-8')).toBe(text);
    expect(await ids()).toEqual(complete ? ['b'] : []);
  });

  it.each(['zz-broken.yaml', 'draft.yml'])('无效定义 %s 仍占用声明的 id，修好或删除前不能新建', async file => {
    const yaml = yamlOf('zz-broken');
    const path = join(defsDir(), file);
    const bad = `${yaml}    deps: [nope]\n`;
    writeFileSync(path, bad);
    await boot();
    const error = `工作流 id zz-broken 已被无效的定义文件 workflows/${file} 占用，请先修好或删除该文件`;
    expect(await tool('workflow_define', { yaml })).toEqual({ error });
    expect(await defineOnPage(yaml)).toEqual({ status: 500, body: { error } });
    expect(await listed()).toEqual([]);
    expect(readdirSync(defsDir())).toEqual([file]);
    expect(readFileSync(path, 'utf-8')).toBe(bad);
  });

  it.each(['workflow_define', 'workflow_remove'])('%s 核对文件归属期间这一轮被停下：文件不动', async name => {
    const file = join(defsDir(), 'zz-job.yaml');
    const creating = name === 'workflow_define';
    if (!creating) writeFileSync(file, yamlOf('zz-job'));
    await boot();
    const backend = app.bind({ services }).services.use.get(storage)!;
    const read = backend.readFile.bind(backend);
    const checking = holdStep();
    vi.spyOn(backend, 'readFile').mockImplementation(async (uri, encoding) => {
      if (uri.endsWith('/zz-job.yaml')) await checking.wait();
      return read(uri, encoding);
    });
    const controller = new AbortController();
    const changing = tool(name, creating ? { yaml: yamlOf('zz-job') } : { id: 'zz-job' }, controller.signal);
    await checking.entered;
    controller.abort();
    checking.release();
    expect((await changing).ok).not.toBe(true);
    expect(existsSync(file)).toBe(!creating);
  });

  it('文件未通过格式校验时也不能按它的 id 新建内存定义', async () => {
    writeFileSync(join(defsDir(), 'draft.yml'), 'id: sample\nnodes: []');
    await boot();
    expect((await tool('workflow_define', { yaml: yamlOf('sample'), persist: false })).error).toContain('draft.yml');
    expect(await listed()).toEqual([]);
  });

  it('同一工作流的 out 重名时拒绝载入和保存，错误指出重复的名字', async () => {
    const yaml = (id: string) => `id: ${id}
trigger: {type: manual}
nodes:
  - {id: a, type: agent, instruction: 甲任务, out: result}
  - {id: b, type: agent, instruction: 乙任务, out: result}
`;
    writeFileSync(join(defsDir(), 'draft.yml'), yaml('draft'));
    await boot();
    expect(await listed()).toEqual([]);
    expect(await tool('workflow_define', { yaml: yaml('sample') })).toEqual({ error: '节点 out 重复：result' });
    expect(readdirSync(defsDir())).toEqual(['draft.yml']);
    expect(await listed()).toEqual([]);
  });

  // 只在不分大小写与字形的卷上成立（macOS 默认的 APFS）：分大小写的卷上这几对本来就是不同的文件
  it.runIf(caseInsensitive)('不分大小写与字形的卷上，落到同一个文件的两个 id：后来的拒收，先来的文件不动', async () => {
    await boot();
    for (const [first, second] of [
      ['daily', 'Daily'],
      ['K', '\u212A'],
      ['データ', 'データ'.normalize('NFD')],
    ]) {
      expect(await tool('workflow_define', { yaml: yamlOf(first) }), first).toMatchObject({ ok: true });
      expect(await tool('workflow_define', { yaml: yamlOf(second) }), second).toEqual({
        error: fileTaken(`${second}.yaml`, first, second),
      });
      expect(readFileSync(join(defsDir(), `${first}.yaml`), 'utf-8'), first).toContain(`id: ${first}\n`);
      expect(await remove(first), first).toBe(true);
    }
    expect(await listed()).toEqual([]);
    expect(readdirSync(defsDir())).toEqual([]);
  });

  it('定义目录里 id 不合规的定义不载入，删不到它指向的文件', async () => {
    writeFileSync(join(defsDir(), 'zz-evil.yaml'), yamlOf('../notes'));
    await boot();
    expect(await listed()).toEqual([]);
    expect(await remove('../notes')).toBe(false);
    expect(existsSync(contentFile('notes.yaml'))).toBe(true);
  });
});

describe('写错的触发器当场拒收', () => {
  it.each([
    ['once', 'runAt', '一次性@?'],
    ['interval', 'seconds', '每 ?s'],
    ['cron', 'expr', 'cron ?'],
    ['event', 'event', 'event:?'],
  ])('%s 的 %s 误填对象时保留定义并标明原因，其他工作流和子代理工具可用', async (type, key, trigger) => {
    const yaml = yamlOf('bad', `  type: ${type}\n  ${key}: {toString: 23}`);
    writeFileSync(join(defsDir(), 'bad.yaml'), yaml);
    writeFileSync(join(defsDir(), 'good.yaml'), yamlOf('good'));
    await boot();
    expect(await ids()).toEqual(['bad', 'good']);
    const tools = app.bind({ tools: toolsService }).tools.use.getAll();
    expect(tools.some(tool => tool.name === 'subagent_create')).toBe(true);
    const { error } = await tool('workflow_define', { yaml });
    expect(error).toBeTruthy();
    expect(toSource(await pages.data('workflows', 'workflows'))).toContainEqual(
      expect.objectContaining({ id: 'bad', trigger, status: { text: `触发源不可用：${error}`, state: 'attention' } }),
    );
    expect((await tool('workflow_run', { id: 'good' })).status).toBe('success');
  });

  it('触发器摘要保留未知的类型名，缺少表达式时只显示 cron', async () => {
    writeFileSync(join(defsDir(), 'a.yaml'), yamlOf('a', '  type: other'));
    writeFileSync(join(defsDir(), 'b.yaml'), yamlOf('b', '  type: cron'));
    await boot();
    expect(toSource(await pages.data('workflows', 'workflows'))).toMatchObject([
      { id: 'a', trigger: 'other' },
      { id: 'b', trigger: 'cron' },
    ]);
  });

  it('cron、interval、once 写错：workflow_define 与工作流页都报原因，不保存；写对的照收', async () => {
    await boot();
    const bad: Array<[string, string, string]> = [
      ['cron 字段越界', '  type: cron\n  expr: "61 * * * *"', 'cron 第 1 字段里有一项写错或超出范围：「61」'],
      ['cron 没写表达式', '  type: cron', '表达式为空'],
      ['interval 写成字符串', '  type: interval\n  seconds: abc', badInterval('abc')],
      ['interval 是负数', '  type: interval\n  seconds: -5', badInterval('-5')],
      ['interval 超过上限', '  type: interval\n  seconds: 2592000', badInterval('2592000')],
      ['once 解析不了', '  type: once\n  runAt: 明天', badRunAt('明天')],
      ['once 没写年份', '  type: once\n  runAt: 12/31 18:00', badRunAt('12/31 18:00')],
      [
        'once 写了没有的那一天',
        '  type: once\n  runAt: "2027-02-30T09:00:00+08:00"',
        badRunAt('2027-02-30T09:00:00+08:00'),
      ],
      ['once 的小时只写了一位', '  type: once\n  runAt: "2027-12-22T8:00"', badRunAt('2027-12-22T8:00')],
      ['once 的年月日用了斜杠', '  type: once\n  runAt: "2027/12/22T08:00"', badRunAt('2027/12/22T08:00')],
    ];
    for (const [label, trigger, error] of bad) {
      expect(await tool('workflow_define', { yaml: yamlOf('zz-bad', trigger) }), label).toEqual({ error });
    }
    expect(await defineOnPage(yamlOf('zz-bad', '  type: interval\n  seconds: 2592000'))).toEqual({
      status: 500,
      body: { error: badInterval('2592000') },
    });
    expect(await listed()).toEqual([]);
    expect(readdirSync(defsDir())).toEqual([]);

    const runAt = new Date(Date.now() + 86_400_000).toISOString();
    const good = [
      '  type: cron\n  expr: "0 9 * * *"',
      '  type: interval\n  seconds: 2147483',
      `  type: once\n  runAt: "${runAt}"`,
    ];
    for (const [i, trigger] of good.entries()) {
      expect(await tool('workflow_define', { yaml: yamlOf(`zz-good-${i}`, trigger) }), trigger).toMatchObject({
        ok: true,
      });
    }
  });

  it('触发器写错的定义能停用：停用的不注册触发器、不校验它，启用时再报原因', async () => {
    writeFileSync(join(defsDir(), 'zz-month.yaml'), yamlOf('zz-month', '  type: interval\n  seconds: 2592000'));
    writeFileSync(join(defsDir(), 'zz-cron.yaml'), yamlOf('zz-cron', '  type: cron\n  expr: "61 * * * *"'));
    await boot();
    for (const id of ['zz-month', 'zz-cron']) {
      expect(toSource(await pages.act('workflows', 'disableWorkflow', { rowKey: id })), id).toEqual({
        status: 200,
        body: { message: `已停用 ${id}` },
      });
      expect(readFileSync(join(defsDir(), `${id}.yaml`), 'utf-8'), id).toContain('enabled: false');
    }
    expect(toSource(await pages.act('workflows', 'enableWorkflow', { rowKey: 'zz-month' }))).toEqual({
      status: 500,
      body: { error: badInterval('2592000') },
    });
    expect((await listed()).find(def => def.id === 'zz-month')?.enabled).toBe(false);
    const off = `${yamlOf('zz-off', '  type: interval\n  seconds: 2592000')}enabled: false\n`;
    for (const persist of [true, false]) {
      expect(await tool('workflow_define', { yaml: off, persist })).toMatchObject({ ok: true });
      expect(toSource(await pages.act('workflows', 'enableWorkflow', { rowKey: 'zz-off' })), `${persist}`).toEqual({
        status: 500,
        body: { error: badInterval('2592000') },
      });
      expect((await listed()).find(def => def.id === 'zz-off')?.enabled).toBe(false);
    }
  });

  it('定义目录里触发器写错的：工作流页的状态写触发源不可用与原因，行上不出启用、停用，停用了的同样', async () => {
    writeFileSync(join(defsDir(), 'zz-cron.yaml'), yamlOf('zz-cron', '  type: cron\n  expr: "61 * * * *"'));
    await boot();
    const unavailable = {
      status: { text: '触发源不可用：cron 第 1 字段里有一项写错或超出范围：「61」', state: 'attention' },
      enabled: false,
      disabled: false,
    };
    expect(toSource(await pages.data('workflows', 'workflows'))).toMatchObject([unavailable]);
    await pages.act('workflows', 'disableWorkflow', { rowKey: 'zz-cron' });
    expect(toSource(await pages.data('workflows', 'workflows'))).toMatchObject([unavailable]);
  });

  // 假时钟同 Node：setInterval 的延时超过 2^31-1 毫秒按 1 毫秒处理；只假 setInterval（interval 触发器经 cron-engine 的 @every 用它）
  it('定义目录里超过上限的 interval：照常载入，触发器订阅不上、不触发', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    writeFileSync(join(defsDir(), 'zz-month.yaml'), yamlOf('zz-month', '  type: interval\n  seconds: 2592000'));
    await boot();
    expect(await ids()).toEqual(['zz-month']);
    await vi.advanceTimersByTimeAsync(50);
    expect(await runs(), '溢出的话 50 毫秒里会启动 50 次运行').toEqual([]);
  });

  /** 定义目录里放进这些 interval 定义、载入，推进 ms 毫秒，交回跑过的运行 */
  async function startedWithin(ms: number, intervals: Array<[string, string]>): Promise<unknown[]> {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    for (const [id, seconds] of intervals) {
      writeFileSync(join(defsDir(), `${id}.yaml`), yamlOf(id, `  type: interval\n  seconds: ${seconds}`));
    }
    await boot();
    expect(await ids()).toEqual(intervals.map(([id]) => id).sort());
    await vi.advanceTimersByTimeAsync(ms);
    return await runs();
  }

  it('定义目录里间隔是负数或 0 的 interval：照常载入，不注册、不触发', async () => {
    const started = await startedWithin(3_000, [
      ['zz-neg', '-5'],
      ['zz-zero', '0'],
    ]);
    expect(started, '注册了的话按每秒一次触发').toEqual([]);
  });

  it('定义目录里间隔写成字符串的 interval：照常载入，不注册、不触发', async () => {
    const started = await startedWithin(61_000, [['zz-str', '"60"']]);
    expect(started, '注册了的话按 60 秒一次触发').toEqual([]);
  });

  it('定义目录里 runAt 没写年份的 once：照常载入，不触发、不记成触发过，工作流页写明原因', async () => {
    writeFileSync(join(defsDir(), 'zz-new-year.yaml'), yamlOf('zz-new-year', '  type: once\n  runAt: 12/31 18:00'));
    writeFileSync(join(defsDir(), 'zz-past.yaml'), yamlOf('zz-past', '  type: once\n  runAt: 2020/12/31 18:00'));
    await boot();
    // 写明年份、已过的补触发一次；没写年份的被读成 2001 年的话，会在它之前触发
    await expect.poll(runs).toMatchObject([{ workflowId: 'zz-past', status: 'success' }]);
    expect(toSource(await pages.data('workflows', 'workflows'))).toContainEqual(
      expect.objectContaining({
        id: 'zz-new-year',
        status: {
          text: `触发源不可用：${badRunAt('12/31 18:00')}`,
          state: 'attention',
        },
      }),
    );
    await app.stop();
    const history = JSON.parse(readFileSync(join(base, 'state', 'plugins', 'subagent', 'workflow-runs.json'), 'utf-8'));
    expect(Object.keys(history.onceFired)).toEqual(['zz-past']);
  });
});

describe('节点的等待与时限', () => {
  // 等待与 agent 节点的时限同样交给 setTimeout：超过 2^31-1 毫秒按 1 毫秒处理，等待立刻结束、agent 节点立刻超时
  it('wait 的 seconds、agent 的 timeoutSeconds 超过上限：当场拒收、不保存；上限本身照收', async () => {
    await boot();
    const tooLong = (node: string, type: string, field: string) =>
      `节点「${node}」(${type}) 的 ${field} 不能超过 2,147,483 秒（约 24.8 天）：2592000`;
    const withNodes = (nodes: string) => `id: zz-long\ntrigger:\n  type: manual\nnodes:\n${nodes}`;
    const wait = (seconds: number) => `  - id: w\n    type: wait\n    seconds: ${seconds}\n`;
    const agent = (timeoutSeconds: number) =>
      `  - id: a\n    type: agent\n    instruction: 汇总\n    timeoutSeconds: ${timeoutSeconds}\n`;
    expect(await tool('workflow_define', { yaml: withNodes(wait(2592000)) })).toEqual({
      error: tooLong('w', 'wait', 'seconds'),
    });
    expect(await tool('workflow_define', { yaml: withNodes(agent(2592000)) })).toEqual({
      error: tooLong('a', 'agent', 'timeoutSeconds'),
    });
    expect(await listed()).toEqual([]);
    expect(readdirSync(defsDir())).toEqual([]);
    expect(await tool('workflow_define', { yaml: withNodes(wait(2147483) + agent(2147483)) })).toMatchObject({
      ok: true,
    });
  });
});
