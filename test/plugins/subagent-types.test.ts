import { afterEach, describe, expect, it, vi } from 'vitest';
import { storage } from '../../packages/api-storage/src/index.js';
import { webuiServer } from '../../packages/api-webui/src/index.js';
import { type App, definePlugin, provide } from '../../packages/core/src/index.js';
import subagent from '../../packages/plugin-subagent/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { pageHost } from '../fixtures/page-host.js';
import { type SubagentHubOptions, startSubagentHub, typeFile } from '../fixtures/subagent.js';

// ════════════════════════════════════════════════════════════
// 子代理类型：内容目录 types/<名字>.md，前置块写说明（必填）、工具分组与模型（可选），正文是这个类型的提示词。没有文件时只有内置
// 的 general，general.md 覆盖它；写坏的跳过并告警；目录变了重读，subagent_create 的说明跟着变。按类型建的子代理：工具分组取父会话
// 此刻生效的与类型的交集，模型取类型的、没写时取父会话的子代理模型；类型提示词只给这个类型的子代理会话，类型不在了按 general。
// ════════════════════════════════════════════════════════════

const ROOM = 'onebot:10000:group:20001';
const WINDOW = 'onebot:group:20001';
const CTX = { sessionId: ROOM, platform: 'onebot', userId: '30001' };

const CODER = typeFile(['description: <写代码的>', 'groups: [web, browser]', 'model: p-coder/m-1'], '<写代码的提示词>');

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

async function setup(opts: SubagentHubOptions = {}) {
  const hub = await startSubagentHub({ rooms: { [ROOM]: '群' }, ...opts });
  apps.push(hub.app);
  /** subagent_create 的说明里列出的类型行 */
  const listed = () =>
    (hub.registered.get('subagent_create')?.definition.function.description ?? '')
      .split('\n')
      .filter(line => line.startsWith('- '));
  const create = async (args: Record<string, unknown>) => {
    const created = await hub.call('subagent_create', { task: '<任务>', ...args }, CTX);
    if (!created.id) throw new Error(`没建成：${created.error}`);
    return created.id as string;
  };
  return { hub, listed, create };
}

describe('类型的读法', () => {
  it('多行类型说明里的缩进分隔线和后续文字不进入提示正文', async () => {
    const { hub, create } = await setup({
      files: { 'types/sample.md': typeFile(['description: |-', '  前段', '  ---', '  后段'], '正文') },
    });
    expect(await hub.typePrompt(await create({ type: 'sample' }))).toBe('正文');
  });

  it('没有类型目录：只有内置的 general，subagent_create 的说明列出它', async () => {
    const { listed } = await setup();
    expect(listed()).toEqual(['- general：通用子代理：工具与派它的会话相同']);
  });

  it('读出说明、分组、模型与提示词；写坏的跳过并告警、写明原因，不是 .md 的与目录不看', async () => {
    const { hub, listed } = await setup({
      files: {
        'types/coder.md': CODER,
        'types/bare.md': '<没有前置块>',
        'types/yaml.md': typeFile(['description: <说明>: 冒号没加引号'], '<正文>'),
        'types/alias.md': typeFile(['description: *重要*'], '<正文>'),
        'types/list.md': typeFile(['- description'], '<正文>'),
        'types/empty.md': typeFile([''], '<正文>'),
        'types/word.md': typeFile(['<一句话>'], '<正文>'),
        'types/nodesc.md': typeFile(['groups: [web]'], '<正文>'),
        'types/blank.md': typeFile(['description: "  "'], '<正文>'),
        'types/badgroups.md': typeFile(['description: <说明>', 'groups: web'], '<正文>'),
        'types/badmodel.md': typeFile(['description: <说明>', 'model: no-slash'], '<正文>'),
        'types/a.b.md': typeFile(['description: <说明>'], '<正文>'),
        'types/\u3164.md': typeFile(['description: <说明>'], '<正文>'),
        'types/notes.txt': '<不是类型>',
        'types/dir.md/inner.md': typeFile(['description: <说明>'], '<正文>'),
      },
    });
    expect(listed()).toEqual(['- general：通用子代理：工具与派它的会话相同', '- coder：<写代码的>']);
    for (const [file, reason] of [
      ['bare.md', '没有 --- 包起来的前置块，或前置块超过 8192 个字符'],
      ['yaml.md', '前置块不是普通的 YAML 键值'],
      ['alias.md', '）：不收锚点、引用、标签与 % 指令'],
      ['list.md', '前置块不是映射'],
      ['empty.md', '前置块不是映射'],
      ['word.md', '前置块不是映射'],
      ['nodesc.md', '缺少 description'],
      ['blank.md', '缺少 description'],
      ['badgroups.md', 'groups 要是分组名的列表'],
      ['badmodel.md', 'model 要写成'],
      ['a.b.md', '名字只能用字母、数字、下划线与连字符'],
      ['\u3164.md', '名字只能用字母、数字、下划线与连字符'],
    ]) {
      expect(
        hub.warns.some(line => line.includes(`子代理类型 ${file}`) && line.includes(reason)),
        file,
      ).toBe(true);
    }
    expect(hub.warns.some(line => line.includes('notes.txt') || line.includes('dir.md'))).toBe(false);
  });

  it('general.md 覆盖内置的：说明与提示词以文件为准', async () => {
    const { hub, listed, create } = await setup({
      files: { 'types/general.md': typeFile(['description: <自己的通用>'], '<自己的提示词>') },
    });
    expect(listed()).toEqual(['- general：<自己的通用>']);
    expect(await hub.typePrompt(await create({}))).toBe('<自己的提示词>');
  });

  it('目录变了重读：说明跟着变；删掉的类型不能再派，按它建的子代理改按 general 的提示词', async () => {
    const { hub, listed, create } = await setup({ files: { 'types/coder.md': CODER } });
    const coder = await create({ type: 'coder' });
    expect(await hub.typePrompt(coder)).toBe('<写代码的提示词>');

    hub.touch({ 'types/reviewer.md': typeFile(['description: <审代码的>'], '<审代码的提示词>') });
    await vi.waitFor(() => expect(listed()).toContain('- reviewer：<审代码的>'));

    hub.touch({ 'types/coder.md': undefined });
    await vi.waitFor(() => expect(listed()).not.toContain('- coder：<写代码的>'));
    expect(await hub.typePrompt(coder)).toContain('你是派来做一件事的子代理');
    const refused = await hub.call('subagent_create', { task: '<任务>', type: 'coder' }, CTX);
    expect(refused.error).toBe('没有类型 coder，可用的类型：general、reviewer');
  });

  it('读着的时候目录又变了：读完再读一遍，先开始的一遍慢，也盖不掉后来的', async () => {
    const { hub, listed } = await setup();
    const settled = () => new Promise(resolve => setTimeout(resolve, 20));
    const releaseFirst = hub.holdReads();
    hub.touch({ 'types/one.md': typeFile(['description: <一>'], '<正文>') });
    await settled();
    const releaseSecond = hub.holdReads();
    hub.touch({ 'types/two.md': typeFile(['description: <二>'], '<正文>') });
    await settled();
    releaseSecond();
    await settled();
    releaseFirst();
    await settled();
    expect(listed()).toEqual(expect.arrayContaining(['- one：<一>', '- two：<二>']));
  });

  it('类型目录还不存在时监听不了的存储：先补建，之后放进去的类型读得到', async () => {
    const { hub, listed } = await setup();
    const store = hub.host.services.use.get(storage)!;
    const { mkdir, watch } = store;
    const made = new Set<string>();
    Object.assign(store, {
      mkdir: async (uri: string) => {
        made.add(uri);
        await mkdir(uri);
      },
      watch: (...[uri, listener]: Parameters<NonNullable<typeof watch>>) => {
        if (!made.has(uri)) throw new Error('<目录不存在>');
        return watch!(uri, listener);
      },
    });
    await hub.app.plugins.reload(subagent.name);
    hub.touch({ 'types/coder.md': CODER });
    await vi.waitFor(() => expect(listed()).toContain('- coder：<写代码的>'));
  });

  it('开始停用时还在读的一遍，读完不再登记 subagent_create', async () => {
    const { hub } = await setup();
    const release = hub.holdReads();
    hub.touch({ 'types/late.md': typeFile(['description: <晚到的>'], '<正文>') });
    await hub.app.plugins.disable(subagent.name);
    release();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(hub.registered.has('subagent_create')).toBe(false);
  });
});

describe('写坏的类型文件', () => {
  async function withPages(files: Record<string, string>) {
    const pages = pageHost();
    const webui = definePlugin({
      name: 'zz-webui',
      uses: { provide },
      apply: ({ provide }) => void provide.use(webuiServer, pages.service),
    });
    const { hub, listed } = await setup({ files, plugins: [webui] });
    return { hub, listed, notices: () => toSource(pages.notices()) };
  }
  const notice = (file: string, reason: string) => ({
    instance: subagent.name,
    id: `invalid-type:${file}`,
    level: 'action',
    title: `子代理类型 self:/subagent/types/${file} 没有载入`,
    detail: `改好这个文件，保存后自动重读。原因：${reason}`,
  });

  it('一份一条「需要处理」，写明文件、原因与修法；改好、改了名或删掉的撤回，原因变了的换掉', async () => {
    const { hub, listed, notices } = await withPages({
      'types/coder.md': CODER,
      'types/bare.md': '<没有前置块>',
      'types/a.b.md': typeFile(['description: <说明>'], '<正文>'),
      'types/nodesc.md': typeFile(['groups: [web]'], '<正文>'),
      'types/gone.md': typeFile(['- description'], '<正文>'),
      'types/notes.txt': '<不是类型>',
    });
    expect(notices()).toEqual([
      notice('bare.md', '没有 --- 包起来的前置块，或前置块超过 8192 个字符'),
      notice('a.b.md', '名字只能用字母、数字、下划线与连字符'),
      notice('nodesc.md', '缺少 description'),
      notice('gone.md', '前置块不是映射'),
    ]);
    const warned = hub.warns.length;
    hub.touch({
      'types/bare.md': typeFile(['description: <改好了>'], '<正文>'),
      'types/nodesc.md': typeFile(['description: <说明>', 'groups: web'], '<正文>'),
      'types/gone.md': undefined,
    });
    await vi.waitFor(() => expect(listed()).toContain('- bare：<改好了>'));
    expect(notices()).toEqual([
      notice('a.b.md', '名字只能用字母、数字、下划线与连字符'),
      notice('nodesc.md', 'groups 要是分组名的列表'),
    ]);
    expect(
      hub.warns.slice(warned).filter(line => line.includes('子代理类型')),
      '没变的又告警了一遍',
    ).toHaveLength(1);
    hub.touch({ 'types/bare.md': '<没有前置块>' });
    await vi.waitFor(() =>
      expect(notices(), '撤回过的又写坏，没有再发').toContainEqual(
        notice('bare.md', '没有 --- 包起来的前置块，或前置块超过 8192 个字符'),
      ),
    );
    await hub.app.plugins.disable(subagent.name);
    expect(notices()).toEqual([]);
  });

  it('目录这一遍列不出时保留上一遍的提示；目录删掉的撤回', async () => {
    const { hub, notices } = await withPages({ 'types/bare.md': '<没有前置块>' });
    hub.failList(new Error('<列不出>'));
    hub.touch({});
    await vi.waitFor(() => expect(hub.warns.some(line => line.includes('<列不出>'))).toBe(true));
    expect(notices()).toHaveLength(1);
    hub.failList();
    hub.touch({ 'types/bare.md': undefined });
    await vi.waitFor(() => expect(notices()).toEqual([]));
  });
});

describe('按类型建子代理', () => {
  const setGroups = (hub: Awaited<ReturnType<typeof setup>>['hub'], value: string[]) =>
    hub.admin.update({ sessionId: ROOM }, { plugin: 'zz-tools', key: 'enabledToolGroups', value });

  it.each([0, 1, 2, 3])('建档后已写入 %i 项设置时中止，不派发任务、不留子会话', async count => {
    const { hub } = await setup({ files: { 'types/coder.md': CODER } });
    const controller = new AbortController();
    let writes = 0;
    hub.host.events.use.on('session:created', () => {
      if (!count) controller.abort();
    });
    hub.host.events.use.on('session:updated', session => {
      if (session.parentId === ROOM && ++writes === count) controller.abort();
    });
    const result = await hub.call(
      'subagent_create',
      { task: '整理', type: 'coder' },
      {
        ...CTX,
        signal: controller.signal,
      },
    );
    expect(result).toEqual({ error: '运行已取消' });
    expect(hub.sm.getChildren(ROOM)).toEqual([]);
    expect(hub.delivered).toEqual([]);
  });

  it('工具分组：父会话此刻生效的与类型的取交集；父会话全开时就是类型的；类型没写分组时与父会话相同', async () => {
    const { hub, create } = await setup({ files: { 'types/coder.md': CODER } });
    const groupsOf = (id: string) => hub.fieldsOf.tools().get(id).enabledToolGroups;

    expect(groupsOf(await create({ type: 'coder' }))).toEqual(['web', 'browser']);
    await setGroups(hub, ['web', 'system']);
    expect(groupsOf(await create({ type: 'coder' }))).toEqual(['web']);
    expect(groupsOf(await create({}))).toEqual(['web', 'system']);
  });

  it('单个工具的开关：类型写了分组时，单独关的照抄；单独开的只留在类型分组里的登记，写成各条的 alias；类型没写分组时与父会话相同', async () => {
    const entry = (name: string, alias: string, groups: string[]) =>
      ({
        name,
        alias,
        exposed: name,
        groups,
        description: '',
        pluginName: 'zz-p',
        policy: { level: 0, confirm: false },
      }) as const;
    const listed = [
      entry('zz_fetch', 'zz_fetch_0001', ['web']),
      entry('zz_shell', 'zz_shell_0002', ['system']),
      entry('zz_twin', 'zz_twin_0003', ['browser']),
      entry('zz_twin', 'zz_twin_0004', ['system']),
      entry('zz_twin', 'zz_twin_0005', ['web']),
    ];
    const { hub, create } = await setup({ files: { 'types/coder.md': CODER }, listed });
    // 只指一条的 off 写在原名那一项之前：展开原名时不能盖掉它
    const switches = {
      zz_twin_0005: 'off',
      zz_fetch: 'on',
      zz_shell: 'on',
      zz_twin: 'on',
      zz_gone: 'on',
      zz_off: 'off',
    };
    await hub.admin.update({ sessionId: ROOM }, { plugin: 'zz-tools', key: 'toolSwitches', value: switches });
    const switchesOf = (id: string) => hub.fieldsOf.tools().get(id).toolSwitches;

    expect(switchesOf(await create({ type: 'coder' }))).toEqual({
      zz_fetch_0001: 'on',
      zz_twin_0003: 'on',
      zz_twin_0005: 'off',
      zz_off: 'off',
    });
    expect(switchesOf(await create({}))).toEqual(switches);
  });

  it('单个工具的开关：没有分组的登记（随别的工具一起给）不受类型分组收窄，原名关、其中一条单独开时子会话照样看得见那一条', async () => {
    const entry = (alias: string) =>
      ({
        name: 'zz_solo',
        alias,
        exposed: 'zz_solo',
        description: '',
        pluginName: 'zz-p',
        policy: { level: 0, confirm: false },
        groups: [],
      }) as const;
    const { hub, create } = await setup({
      files: { 'types/coder.md': CODER },
      listed: [entry('zz_solo_0006'), entry('zz_solo_0007')],
    });
    const switches = { zz_solo: 'off', zz_solo_0007: 'on' };
    await hub.admin.update({ sessionId: ROOM }, { plugin: 'zz-tools', key: 'toolSwitches', value: switches });

    expect(hub.fieldsOf.tools().get(await create({ type: 'coder' })).toolSwitches).toEqual(switches);
  });

  it('模型：类型写了的用它，没写的用父会话的子代理模型，都没有时不指定；指定在送出任务之前', async () => {
    const { hub, create } = await setup({ files: { 'types/coder.md': CODER } });
    const modelOf = (id: string) => hub.fieldsOf.agent().get(id).llm;

    const plain = await create({});
    expect(hub.order).toEqual([`deliver ${plain}`]);

    await hub.admin.update(
      { layer: { scope: 'place', key: WINDOW } },
      { plugin: subagent.name, key: 'model', value: { provider: 'p-cheap', model: 'm' } },
    );
    const coder = await create({ type: 'coder' });
    expect(modelOf(coder)).toEqual({ provider: 'p-coder', model: 'm-1' });
    const general = await create({});
    expect(modelOf(general)).toEqual({ provider: 'p-cheap', model: 'm' });
    expect(hub.order.slice(1)).toEqual([
      `assign ${coder}`,
      `deliver ${coder}`,
      `assign ${general}`,
      `deliver ${general}`,
    ]);
  });

  it('类型提示词只给这个类型的子代理会话，派它的会话没有', async () => {
    const { hub, create } = await setup({ files: { 'types/coder.md': CODER } });
    const coder = await create({ type: 'coder' });
    expect(await hub.typePrompt(coder)).toBe('<写代码的提示词>');
    expect(await hub.typePrompt(ROOM)).toBeNull();
    expect(hub.sm.getSession(coder)?.metadata?.subagent).toEqual({ type: 'coder' });
  });
});
