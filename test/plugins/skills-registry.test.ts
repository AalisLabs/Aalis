import { existsSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hashedName } from '../../packages/api-authority/src/index.js';
import { commands } from '../../packages/api-commands/src/index.js';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { gateway } from '../../packages/api-gateway/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { type ReachService, reach } from '../../packages/api-reach/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { parseSkillMd, type SkillDir, type SkillInfo, skills } from '../../packages/api-skills/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { webuiServer } from '../../packages/api-webui/src/index.js';
import { App, type Logger, logger, provide, services } from '../../packages/core/src/index.js';
import type { PromptAssemblyCaps } from '../../packages/plugin-agent/src/prompt-assembly.js';
import type { CommandRegistry } from '../../packages/plugin-commands/src/commands.js';
import commandsPlugin from '../../packages/plugin-commands/src/index.js';
import skillsPlugin from '../../packages/plugin-skills/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import type { Message } from '../../packages/schema-message/src/index.js';
import { idleGateway } from '../fixtures/gateway.js';
import { registerHubs } from '../fixtures/hubs.js';
import { type PageHost, pageHost } from '../fixtures/page-host.js';
import { readPages } from '../fixtures/paging.js';
import { assemblePromptContributions } from '../fixtures/prompt-assembly.js';
import { passingReach } from '../fixtures/reach.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { removeTemp, skillCommand, skillSource, tempDir, turn, writeSkill } from '../fixtures/skill-dirs.js';
import { toolRequest } from '../fixtures/tool-call.js';
import { makeToolRegistry } from '../fixtures/tool-registry.js';
import { deferred } from '../helpers/deferred.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 技能注册表：技能经贡献点 skills:source 由来源交来，注册表只管读目录、跟着变动重读、按同名规则算露出的名字与注入。
// - 插件交包里的目录，停用后它的技能当场不再出现；限场所的技能只在场所是它的会话里；
// - 同名时让位的、位次在后的以名字加短 hash 露出，两种写法都能加载，排前的撤掉后回原名；enabledSkills 两种写法都认；
// - 每个目录先挂监听再扫，变了只重读这一个；每回合再比对一次，目录建出来后读到并挂上监听；读目录失败保留上一版；
// - 每回合重取各来源的目录；设置页列全部登记、标来源，来源给了删除的行才有删除；处处可见的目录登记成给命令只读的根。
// 监听换成替身（记下挂在哪些目录上，用例手动发变动；refuse 里的目录挂不上）；读目录记次数、可以停住；目录是临时目录里的
// 真实文件。
// ════════════════════════════════════════════════════════════

const watched = vi.hoisted(() => new Map<string, { change: () => void; fail: (err: unknown) => void }>());
const refuse = vi.hoisted(() => new Set<string>());
/** 注册表读各目录的次数（每读一遍目录一次）、停住某个目录的读或快照，与挂上过监听的目录（挂一次记一次） */
const reads = vi.hoisted(() => ({
  count: new Map<string, number>(),
  hold: new Map<string, Promise<void>>(),
  holdSnapshot: new Map<string, Promise<void>>(),
  opened: [] as string[],
}));
vi.mock('../../packages/util-node-content-dirs/src/files.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../../packages/util-node-content-dirs/src/files.ts')>();
  const { existsSync } = await import('node:fs');
  return {
    ...actual,
    watchDir(dir: string, change: () => void, fail: (err: unknown) => void) {
      if (!existsSync(dir) || refuse.has(dir))
        throw Object.assign(new Error(`ENOENT: watch ${dir}`), { code: 'ENOENT' });
      watched.set(dir, { change, fail });
      reads.opened.push(dir);
      return () => watched.delete(dir);
    },
    async snapshot(dir: string, file: string, includeFiles?: boolean) {
      await reads.holdSnapshot.get(dir);
      return actual.snapshot(dir, file, includeFiles);
    },
    async listFolders(dir: string) {
      reads.count.set(dir, (reads.count.get(dir) ?? 0) + 1);
      await reads.hold.get(dir);
      return actual.listFolders(dir);
    },
  };
});

const apps: App[] = [];
const temps: string[] = [];
let pages: PageHost | undefined;
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  pages?.dispose();
  removeTemp(temps);
  watched.clear();
  refuse.clear();
  reads.count.clear();
  reads.hold.clear();
  reads.holdSnapshot.clear();
  reads.opened.length = 0;
});

/** 让出几轮宏任务：停住的读放行之后，后面排着的读都已做完 */
const settle = () => new Promise<void>(resolve => setTimeout(resolve, 20));

const temp = () => {
  const dir = tempDir('zz-skills-registry-');
  temps.push(dir);
  return dir;
};

interface BootOptions {
  /** 来源插件：插件名与它交的 skills:source（局部 id 为 skills） */
  sources?: Array<[string, Parameters<typeof skillSource>[1]]>;
  /** 会话的场所键，缺省是默认工作区 */
  places?: Record<string, string>;
  /** 各会话自己那一层的设置值 */
  values?: Record<string, Record<string, unknown>>;
  reach?: ReachService;
  /** 注册表的插件配置 */
  config?: Record<string, unknown>;
}

async function boot(opts: BootOptions = {}) {
  /** 各处记的告警 */
  const warns: string[] = [];
  const log: Logger = { ...silentLogger(), warn: (...args) => void warns.push(args.join(' ')), child: () => log };
  const app = new App({ logger: log });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, services, contributions, logger, hooks, commands });
  const registry = makeToolRegistry(host.logger.use, () => ({ groups: ['*'], switches: {} }));
  host.provide.use(tools, registry);
  host.provide.use(sessionManager, {
    placeOf: (id: string) => ({ kind: 'workspace', key: opts.places?.[id] ?? 'workspace:default' }),
  } as never);
  host.provide.use(reach, opts.reach ?? passingReach);
  host.provide.use(gateway, idleGateway);
  pages = pageHost();
  host.provide.use(webuiServer, pages.service);
  await app.plugins.register(commandsPlugin, {});
  await app.plugins.register(sessionValuesPlugin(opts.values ?? {}), {});
  for (const [name, source] of opts.sources ?? []) await app.plugins.register(skillSource(name, source));
  await app.plugins.register(skillsPlugin, opts.config ?? {});
  const service = host.services.use.get(skills);
  if (!service) throw new Error('skills 服务没有发布');
  const call = async (tool: string, args: Record<string, unknown>, sessionId = 's-1', resultMaxTokens?: number) =>
    JSON.parse((await registry.execute(tool, args, toolRequest({ sessionId, resultMaxTokens }))).content);
  const commandRegistry = host.commands.use as unknown as CommandRegistry;
  const run = skillCommand(commandRegistry);
  const assembly: PromptAssemblyCaps = { contributions: host.contributions, logger: host.logger };
  const assemble = async (sessionId: string) => {
    const messages: Message[] = [
      { role: 'system', content: '<人设>' },
      { role: 'user', content: '<提问>' },
    ];
    await assemblePromptContributions(assembly, { messages, sessionId }, []);
    return messages;
  };
  /** 这个会话组装出的技能清单的各行（不含首行说明） */
  const catalog = async (sessionId = 's-1') => {
    const msg = (await assemble(sessionId)).find(m => String(m.metadata?.injector ?? '').endsWith('/skills-discovery'));
    return msg ? String(msg.content).split('\n').slice(1) : [];
  };
  /** 这个会话组装出的已激活正文 */
  const activated = async (sessionId = 's-1') => {
    return (await assemble(sessionId))
      .filter(m => String(m.metadata?.injector ?? '').includes('/skills-activation:'))
      .map(m => String(m.content));
  };
  const names = () => service.list().map(info => info.exposed);
  return { app, host, service, call, run, catalog, activated, names, warns, hooks: host.hooks };
}

it('list_skills 的一页放不进单条结果的上限时少给几个，照 next_offset 翻到底每一个各给一次；一个也放不下时给一个', async () => {
  const pack = temp();
  const names = Array.from({ length: 45 }, (_, i) => `zz-${String(i).padStart(2, '0')}`);
  for (const name of names) writeSkill(pack, name, { description: '说'.repeat(200) });
  const s = await boot({ sources: [['zz-pack', { dirs: () => [{ dir: pack }] }]] });
  // 32K 的窗口
  const list = async (offset: number) => JSON.stringify(await s.call('list_skills', { offset }, 's-1', 4_800));
  const seen = await readPages<{ name: string }>(list, 'skills', 4_800);
  expect(seen.map(({ name }) => name)).toEqual(names);
  expect(await s.call('list_skills', { offset: 3 }, 's-1', 10)).toMatchObject({ returned: 1, next_offset: 4 });
  expect(await s.call('list_skills', {})).toMatchObject({ returned: 30, next_offset: 30 });
  expect(await s.call('list_skills', { offset: 99 }, 's-1', 10)).toMatchObject({ returned: 0, has_more: false });
});

it('没有前置块时保留正文，数组不算前置对象', () => {
  expect(parseSkillMd('正文')).toEqual({ fm: null, body: '正文' });
  expect(parseSkillMd('---\n- 元素\n---\n正文').fm).toBeNull();
});

it('同场所的同名项只有第一项露出原名', async () => {
  const sources: NonNullable<BootOptions['sources']> = [];
  for (const id of ['zz-p31', 'zz-p38']) {
    const dir = temp();
    writeSkill(dir, 'alpha');
    writeSkill(dir, 'same');
    sources.push([id, { dirs: () => [{ dir, place: 'workspace:p1' }] }]);
  }
  const s = await boot({ sources });
  const scope = 'zz-p38/skills\u0000workspace:p1';
  expect(s.names()).toEqual(['alpha', 'same', hashedName('alpha', scope), hashedName('same', scope)]);
});

it('同名技能的短哈希碰撞时仅登记一项', async () => {
  const dir = temp();
  writeSkill(dir, 'same');
  expect(hashedName('same', 'zz-p31/skills')).toBe(hashedName('same', 'zz-pak5gz0r/skills'));
  const s = await boot({
    sources: [
      ['zz-p31', { dirs: () => [{ dir }] }],
      ['zz-pak5gz0r', { dirs: () => [{ dir }] }],
    ],
  });
  expect(s.service.list().map(r => r.source)).toEqual(['zz-p31/skills']);
});

describe('插件经 skills:source 交技能目录', () => {
  it('技能出现在清单里，来源是贡献的全局键；插件停用后当场不再出现', async () => {
    const pack = temp();
    writeSkill(pack, 'zz-alpha', { description: '甲' });
    const s = await boot({ sources: [['zz-pack', { dirs: () => [{ dir: pack }] }]] });
    expect(s.service.list()).toEqual<SkillInfo[]>([
      {
        name: 'zz-alpha',
        alias: hashedName('zz-alpha', 'zz-pack/skills'),
        exposed: 'zz-alpha',
        description: '甲',
        dir: join(pack, 'zz-alpha'),
        source: 'zz-pack/skills',
      },
    ]);
    expect((await s.call('list_skills', {})).skills).toEqual([
      expect.objectContaining({ name: 'zz-alpha', source: 'zz-pack/skills' }),
    ]);
    expect(await s.catalog()).toEqual(['zz-alpha：甲']);
    await s.app.plugins.unload('zz-pack');
    expect(s.names()).toEqual([]);
    expect(await s.catalog()).toEqual([]);
  });

  it('符号链接的子目录不收；附属文件经符号链接落到技能文件夹外的读不出，也不在附属文件里', async () => {
    const pack = temp();
    const outside = temp();
    writeSkill(outside, 'zz-linked');
    writeFileSync(join(outside, 'secret.md'), '外面的');
    const real = writeSkill(pack, 'zz-real', {}, { 'references/in.md': '里面的' });
    symlinkSync(join(outside, 'zz-linked'), join(pack, 'zz-linked'));
    symlinkSync(join(outside, 'secret.md'), join(real, 'references', 'out.md'));
    const s = await boot({ sources: [['zz-pack', { dirs: () => [{ dir: pack }] }]] });
    expect(s.names()).toEqual(['zz-real']);
    expect((await s.call('skill_read_file', { name: 'zz-real', relPath: 'references/in.md' })).content).toBe('里面的');
    expect((await s.call('skill_list_files', { name: 'zz-real' })).files, '列了 SKILL.md 或符号链接').toEqual([
      'references/in.md',
    ]);
    const out = await s.call('skill_read_file', { name: 'zz-real', relPath: 'references/out.md' });
    expect(out.content).toBeUndefined();
    expect(out.error).toBeDefined();
  });
});

describe('读目录', () => {
  it('frontmatter 缺 name、SKILL.md 超过上限、点开头的文件夹不收，别的不限个数', async () => {
    const one = temp();
    const two = temp();
    const three = temp();
    writeSkill(one, 'zz-a');
    writeSkill(one, 'zz-b');
    writeSkill(two, '.zz-hidden');
    writeSkill(two, 'zz-big', { body: 'x'.repeat(300) });
    writeSkill(two, 'zz-c');
    writeFileSync(join(writeSkill(three, 'zz-0noname'), 'SKILL.md'), '---\ndescription: d\n---\n\n正文\n');
    writeSkill(three, 'zz-d');
    const s = await boot({
      sources: [['zz-pack', { dirs: () => [{ dir: one }, { dir: two }, { dir: three }] }]],
      config: { maxSkillBytes: 200 },
    });
    expect(s.names()).toEqual(['zz-a', 'zz-b', 'zz-c', 'zz-d']);
  });

  it('同一来源同一场所里同名的只收先读到的', async () => {
    const one = temp();
    const two = temp();
    writeSkill(one, 'dup');
    writeSkill(two, 'dup');
    const s = await boot({ sources: [['zz-pack', { dirs: () => [{ dir: one }, { dir: two }] }]] });
    expect(s.service.list().map(info => info.dir)).toEqual([join(one, 'dup')]);
  });

  it('来源换了一份贡献（同一个局部 id 重交）：按新的那份取目录', async () => {
    const one = temp();
    const two = temp();
    writeSkill(one, 'zz-one');
    writeSkill(two, 'zz-two');
    const s = await boot();
    s.host.contributions.use.contribute('skills:source', { id: 'zz-swap', dirs: () => [{ dir: one }] });
    await turn(s.hooks, 's-1');
    expect(s.names()).toEqual(['zz-one']);
    s.host.contributions.use.contribute('skills:source', { id: 'zz-swap', dirs: () => [{ dir: two }] });
    await turn(s.hooks, 's-1');
    expect(s.names()).toEqual(['zz-two']);
  });
});

describe('限场所的技能', () => {
  it('只在场所是它的会话的清单、/skills 与 load_skill 里', async () => {
    const project = temp();
    writeSkill(project, 'zz-proj', { description: '项目的' });
    const s = await boot({
      sources: [['zz-files', { dirs: () => [{ dir: project, place: 'workspace:p1' }] }]],
      places: { 's-p': 'workspace:p1' },
    });
    expect(await s.catalog('s-p')).toEqual(['zz-proj：项目的']);
    expect(await s.catalog('s-d')).toEqual([]);
    expect(await s.run('/skills', 's-p')).toContain('zz-proj');
    expect(await s.run('/skills', 's-d')).not.toContain('zz-proj');
    expect((await s.call('load_skill', { name: 'zz-proj' }, 's-p')).ok).toBe(true);
    expect((await s.call('load_skill', { name: 'zz-proj' }, 's-d')).ok).toBeUndefined();
    const alias = hashedName('zz-proj', 'zz-files/skills\u0000workspace:p1');
    expect(s.service.list()[0]).toMatchObject({ alias, exposed: 'zz-proj', place: 'workspace:p1' });
    expect((await s.call('load_skill', { name: alias }, 's-d')).ok).toBeUndefined();
    expect(s.service.find('zz-proj', 's-p')?.place).toBe('workspace:p1');
    expect(s.service.find('zz-proj', 's-d')).toBeUndefined();
  });
});

describe('同名技能', () => {
  async function sameName() {
    const yielding = temp();
    const plain = temp();
    writeSkill(yielding, 'same', { body: '让位的正文' });
    writeSkill(plain, 'same', { body: '插件的正文' });
    const s = await boot({
      sources: [
        ['zz-a', { dirs: () => [{ dir: yielding }], yields: true }],
        ['zz-b', { dirs: () => [{ dir: plain }] }],
      ],
    });
    const alias = hashedName('same', 'zz-a/skills');
    return { s, alias };
  }

  it('让位的以 alias 露出（位次在前也让），load_skill 两种写法都能加载；排前的撤掉后回原名', async () => {
    const { s, alias } = await sameName();
    expect(s.service.list().map(({ source, exposed }) => [source, exposed])).toEqual([
      ['zz-b/skills', 'same'],
      ['zz-a/skills', alias],
    ]);
    expect(await s.catalog()).toEqual(['same：same 的说明', `${alias}：same 的说明`]);
    expect((await s.call('load_skill', { name: alias })).ok).toBe(true);
    expect((await s.activated()).join('\n')).toContain('让位的正文');
    expect((await s.call('load_skill', { name: 'same' }, 's-2')).ok).toBe(true);
    expect((await s.activated('s-2')).join('\n')).toContain('插件的正文');
    expect((await s.activated('s-2')).join('\n')).not.toContain('让位的正文');
    await s.app.plugins.unload('zz-b');
    expect(s.service.list().map(({ source, exposed }) => [source, exposed])).toEqual([['zz-a/skills', 'same']]);
    expect((await s.call('load_skill', { name: alias }, 's-3')).ok).toBe(true);
  });

  it('/skills 名字_hash 加载被压住的那一个，原名加载露出原名的那一个，它的名字_hash 也认', async () => {
    const { s, alias } = await sameName();
    expect(await s.run(`/skills ${alias}`)).toContain(alias);
    expect((await s.activated()).join('\n')).toContain('让位的正文');
    expect((await s.activated()).join('\n')).not.toContain('插件的正文');
    await s.run('/skills same', 's-2');
    expect((await s.activated('s-2')).join('\n')).toContain('插件的正文');
    expect((await s.activated('s-2')).join('\n')).not.toContain('让位的正文');
    await s.run(`/skills ${hashedName('same', 'zz-b/skills')}`, 's-3');
    expect((await s.activated('s-3')).join('\n')).toContain('插件的正文');
  });

  it('先比场所再比让位：处处可见的一条声明让位，限场所的同名的仍以 alias 露出', async () => {
    const global = temp();
    const project = temp();
    writeSkill(global, 'same');
    writeSkill(project, 'same', { body: '项目正文' });
    const s = await boot({
      sources: [
        ['zz-user', { dirs: () => [{ dir: global }], yields: true }],
        ['zz-proj', { dirs: () => [{ dir: project, place: 'workspace:p1' }] }],
      ],
      places: { 's-p': 'workspace:p1' },
    });
    expect(s.service.list().map(({ source, exposed }) => [source, exposed])).toEqual([
      ['zz-user/skills', 'same'],
      ['zz-proj/skills', hashedName('same', 'zz-proj/skills\u0000workspace:p1')],
    ]);
    expect(s.service.find('same', 's-p')?.source).toBe('zz-user/skills');
    const name = s.service.list()[1].exposed;
    expect((await s.call('load_skill', { name }, 's-p')).ok).toBe(true);
    expect((await s.activated('s-p')).join('\n')).toContain(`已激活：${name} ═══\n项目正文`);
  });

  it('enabledSkills 写原名管所有同名的，写 alias 只管那一个；下拉的可选项每条登记一项，值是 alias', async () => {
    const one = temp();
    const two = temp();
    writeSkill(one, 'same', { description: '一' });
    writeSkill(two, 'same', { description: '二' });
    const first = hashedName('same', 'zz-a/skills');
    const second = hashedName('same', 'zz-b/skills');
    const s = await boot({
      sources: [
        ['zz-a', { dirs: () => [{ dir: one }] }],
        ['zz-b', { dirs: () => [{ dir: two }] }],
      ],
      values: { 's-name': { enabledSkills: ['same'] }, 's-alias': { enabledSkills: [second] } },
    });
    expect(await s.catalog('s-name')).toEqual(['same：一', `${second}：二`]);
    expect(await s.catalog('s-alias')).toEqual([`${second}：二`]);
    expect((await s.call('load_skill', { name: 'same' }, 's-alias')).ok).toBeUndefined();
    const options = s.host.contributions.use.collect('webui:options').find(({ spec }) => spec.id === 'skills');
    if (!options) throw new Error('没有来源 skills');
    expect(
      toSource(await options.spec.list()).map((o: { value: string; label: string }) => [o.value, o.label]),
    ).toEqual([
      ['*', '全部技能'],
      [first, 'same'],
      [second, 'same'],
    ]);
  });
});

describe('目录变动', () => {
  it('监听着的目录变了：下一回合清单就变；还不存在的目录，建出来后下一回合读到并挂上监听', async () => {
    const pack = temp();
    const later = join(temp(), 'not-yet');
    writeSkill(pack, 'zz-one');
    const s = await boot({ sources: [['zz-pack', { dirs: () => [{ dir: pack }, { dir: later }] }]] });
    expect([...watched.keys()]).toEqual([pack]);
    await turn(s.hooks, 's-1');
    expect(reads.count.get(pack), '监听着的目录没变也重读了').toBe(1);
    writeSkill(pack, 'zz-two');
    watched.get(pack)?.change();
    await turn(s.hooks, 's-1');
    expect(s.names()).toEqual(['zz-one', 'zz-two']);

    writeSkill(later, 'zz-late');
    await turn(s.hooks, 's-1');
    expect(s.names()).toEqual(['zz-one', 'zz-two', 'zz-late']);
    expect([...watched.keys()].sort()).toEqual([pack, later].sort());
  });

  it('监听报错的目录：之后的变动下一回合照样读到，监听重新挂上', async () => {
    const pack = temp();
    writeSkill(pack, 'zz-one');
    const s = await boot({ sources: [['zz-pack', { dirs: () => [{ dir: pack }] }]] });
    const first = watched.get(pack);
    watched.delete(pack);
    first?.fail(new Error('句柄用完'));
    writeSkill(pack, 'zz-two', {}, {});
    await turn(s.hooks, 's-1');
    expect(s.names()).toEqual(['zz-one', 'zz-two']);
    expect(reads.opened).toEqual([pack, pack]);
  });

  it('挂不上监听的目录：没变时回合开始不重读，SKILL.md 改了就重读', async () => {
    const pack = temp();
    refuse.add(pack);
    writeSkill(pack, 'zz-one', { description: '旧的说明' });
    const s = await boot({ sources: [['zz-pack', { dirs: () => [{ dir: pack }] }]] });
    await turn(s.hooks, 's-1');
    expect(reads.count.get(pack), '没变也重读了').toBe(1);
    writeSkill(pack, 'zz-one', { description: '改过的说明' });
    await turn(s.hooks, 's-1');
    expect(s.service.list()[0].description).toBe('改过的说明');
  });

  it('关掉技能清单时 /skills 名字照常加载，正文注入', async () => {
    const pack = temp();
    writeSkill(pack, 'zz-one');
    const s = await boot({
      config: { discoveryEnabled: false },
      sources: [['zz-pack', { dirs: () => [{ dir: pack }] }]],
    });
    expect(await s.run('/skills zz-one')).toContain('已加载技能 zz-one');
    expect((await s.activated()).join('\n')).toContain('zz-one 的正文');
  });

  it('挂不上监听时新增附属文件也更新激活清单', async () => {
    const pack = temp();
    refuse.add(pack);
    const folder = writeSkill(pack, 'zz-one', {}, { 'references/one': '一' });
    const s = await boot({ sources: [['zz-pack', { dirs: () => [{ dir: pack }] }]] });
    writeFileSync(join(folder, 'references/two'), '二');
    await turn(s.hooks, 's-1');
    expect((await s.call('load_skill', { name: 'zz-one' })).references).toEqual(['one', 'two']);
  });

  it.skipIf(process.platform === 'win32')('附属文件名里有反斜杠、像盘符开头的：照列出的名字读得出', async () => {
    const pack = temp();
    const files = { 'a\\b.md': '甲', 'c:note.md': '乙' };
    writeSkill(pack, 'zz-one', {}, files);
    const s = await boot({ sources: [['zz-pack', { dirs: () => [{ dir: pack }] }]] });
    expect((await s.call('skill_list_files', { name: 'zz-one' })).files).toEqual(Object.keys(files));
    for (const [relPath, content] of Object.entries(files))
      expect(await s.call('skill_read_file', { name: 'zz-one', relPath })).toMatchObject({ content });
  });

  it('已启用技能的正文不能经附属文件工具读取', async () => {
    const pack = temp();
    const folder = writeSkill(pack, 'zz-one');
    symlinkSync(join(folder, 'SKILL.md'), join(folder, 'linked.md'));
    const s = await boot({ sources: [['zz-pack', { dirs: () => [{ dir: pack }] }]] });
    for (const relPath of ['SKILL.md', './SKILL.md', 'linked.md']) {
      expect((await s.call('skill_read_file', { name: 'zz-one', relPath })).content).toBeUndefined();
    }
  });

  // Windows 上做不到不跟随
  it.skipIf(process.platform === 'win32')(
    '登记之后技能文件夹、它的上级换成了指到别处的链接：别处的不列出、读不出',
    async () => {
      for (const swapped of ['', 'zz-one']) {
        const [pack, outside] = [join(temp(), 'pack'), temp()];
        writeSkill(pack, 'zz-one', {}, { 'note.md': '里面的' });
        writeSkill(outside, 'zz-one', {}, { 'note.md': '外面的', secret: '外面的' });
        const s = await boot({ sources: [['zz-pack', { dirs: () => [{ dir: pack }] }]] });
        renameSync(join(pack, swapped), join(dirname(pack), 'aside'));
        symlinkSync(join(outside, swapped), join(pack, swapped));
        expect((await s.call('skill_list_files', { name: 'zz-one' })).files, swapped).toEqual([]);
        for (const relPath of ['note.md', 'secret'])
          expect((await s.call('skill_read_file', { name: 'zz-one', relPath })).content, swapped).toBeUndefined();
      }
    },
  );

  it('正文的文件名写成规范等价的别的字符时，仍不算附属文件：不列出、读不出', async () => {
    const pack = temp();
    const relPath = 'S\u212aILL.md';
    mkdirSync(join(pack, 'zz-one'));
    writeFileSync(join(pack, 'zz-one', relPath), '---\nname: zz-one\ndescription: 说明\n---\n正文');
    const s = await boot({ sources: [['zz-pack', { dirs: () => [{ dir: pack }] }]] });
    // 分得清这两个名字的卷上，文件夹里没有 SKILL.md，不是技能
    if (!existsSync(join(pack, 'zz-one', 'SKILL.md'))) return;
    expect((await s.call('skill_list_files', { name: 'zz-one' })).files).toEqual([]);
    expect((await s.call('skill_read_file', { name: 'zz-one', relPath })).content).toBeUndefined();
    expect((await s.call('load_skill', { name: 'zz-one' })).other).toEqual([]);
  });

  it('回合开始只比对这个会话看得见的目录', async () => {
    const project = join(temp(), 'later');
    const s = await boot({
      sources: [['zz-files', { dirs: () => [{ dir: project, place: 'workspace:p1' }] }]],
      places: { 's-p': 'workspace:p1' },
    });
    writeSkill(project, 'zz-late');
    await turn(s.hooks, 's-d');
    expect(s.service.list()).toEqual([]);
    await turn(s.hooks, 's-p');
    expect(s.names()).toEqual(['zz-late']);
  });

  it('同一目录的读串行：读着时再来几次变动，读完只再读一遍', async () => {
    const pack = temp();
    writeSkill(pack, 'zz-one');
    const s = await boot({ sources: [['zz-pack', { dirs: () => [{ dir: pack }] }]] });
    const gate = deferred();
    reads.hold.set(pack, gate.promise);
    const watcher = watched.get(pack);
    watcher?.change();
    writeSkill(pack, 'zz-two');
    for (let i = 0; i < 3; i++) watcher?.change();
    gate.resolve();
    await turn(s.hooks, 's-1');
    await settle();
    expect(reads.count.get(pack)).toBe(3);
    expect(s.names()).toEqual(['zz-one', 'zz-two']);
  });

  it('挂不上监听的目录：两个回合一起比对时只挂一个监听；比对等快照期间注册表停用，等完不挂', async () => {
    const pack = temp();
    refuse.add(pack);
    writeSkill(pack, 'zz-one');
    const s = await boot({ sources: [['zz-pack', { dirs: () => [{ dir: pack }] }]] });
    refuse.delete(pack);
    let gate = deferred();
    reads.holdSnapshot.set(pack, gate.promise);
    const both = Promise.all([turn(s.hooks, 's-1'), turn(s.hooks, 's-2')]);
    gate.resolve();
    await both;
    expect(reads.opened, '挂了两个监听').toEqual([pack]);

    watched.get(pack)?.fail(new Error('句柄用完'));
    watched.delete(pack);
    refuse.add(pack);
    gate = deferred();
    reads.holdSnapshot.set(pack, gate.promise);
    const pending = turn(s.hooks, 's-1');
    await s.app.plugins.unload(skillsPlugin.name);
    refuse.delete(pack);
    gate.resolve();
    await pending;
    expect(reads.opened, '停用之后又挂了监听').toEqual([pack]);
    expect([...watched.keys()]).toEqual([]);
  });

  it('目录整个删掉：它的技能随之不在', async () => {
    const dir = join(temp(), 'skills');
    writeSkill(dir, 'zz-gone');
    const s = await boot({ sources: [['zz-pack', { dirs: () => [{ dir }] }]] });
    rmSync(dir, { recursive: true });
    watched.get(dir)?.change();
    await turn(s.hooks, 's-1');
    expect(s.names()).toEqual([]);
  });

  it('注册表停用：关掉各目录的监听，读着的那遍读完不再推页面失效', async () => {
    const pack = temp();
    writeSkill(pack, 'zz-one');
    const s = await boot({ sources: [['zz-pack', { dirs: () => [{ dir: pack }] }]] });
    const gate = deferred();
    reads.hold.set(pack, gate.promise);
    watched.get(pack)?.change();
    await s.app.plugins.unload(skillsPlugin.name);
    expect([...watched.keys()]).toEqual([]);
    const before = pages?.invalidations.length;
    gate.resolve();
    await settle();
    expect(pages?.invalidations.length).toBe(before);
  });

  it('读目录失败时保留这个目录上一版的技能', async () => {
    const pack = temp();
    const dir = join(pack, 'skills');
    writeSkill(dir, 'zz-kept');
    const s = await boot({ sources: [['zz-pack', { dirs: () => [{ dir }] }]] });
    rmSync(dir, { recursive: true });
    writeFileSync(dir, '现在是一个文件');
    watched.get(dir)?.change();
    await turn(s.hooks, 's-1');
    expect(s.names()).toEqual(['zz-kept']);
  });

  it('各来源的目录每回合重取：新出现的接上，少了的撤下', async () => {
    const one = temp();
    const two = temp();
    writeSkill(one, 'zz-one');
    writeSkill(two, 'zz-two');
    const dirs: SkillDir[] = [{ dir: one }];
    const s = await boot({ sources: [['zz-files', { dirs: () => dirs }]] });
    dirs.push({ dir: two });
    await turn(s.hooks, 's-1');
    expect(s.names()).toEqual(['zz-one', 'zz-two']);
    dirs.shift();
    await turn(s.hooks, 's-1');
    expect(s.names()).toEqual(['zz-two']);
    expect([...watched.keys()]).toEqual([two]);
  });
});

describe('坏的 SKILL.md', () => {
  /** 用户技能的来源：给了删除，使用者改得了它的文件 */
  const remove = async () => {};
  const notices = () => toSource(pages?.notices() ?? []);
  /** 监听着的目录变了：排一次重读 */
  const change = (dir: string) => watched.get(dir)?.change();

  it('一份一条「需要处理」，写明文件、原因与修法；改好或删掉的当场撤回，没变的不重发', async () => {
    const user = temp();
    const outside = temp();
    writeSkill(user, 'zz-good');
    writeSkill(user, 'zz-big', { body: 'x'.repeat(300) });
    writeFileSync(join(writeSkill(user, 'zz-nohead'), 'SKILL.md'), '只有正文\n');
    writeSkill(user, 'zz-yaml', { description: 'Use when: 冒号没加引号' });
    writeFileSync(join(writeSkill(user, 'zz-nodesc'), 'SKILL.md'), '---\nname: zz-nodesc\n---\n\n正文\n');
    writeSkill(user, 'zz-alias', { description: '*重要* 的' });
    writeSkill(user, 'zz-braces', { extra: 'template: {{title}}\n' });
    writeFileSync(join(outside, 'SKILL.md'), '---\nname: zz-out\ndescription: d\n---\n');
    mkdirSync(join(user, 'zz-out'));
    symlinkSync(join(outside, 'SKILL.md'), join(user, 'zz-out', 'SKILL.md'));
    mkdirSync(join(user, 'zz-not-a-skill'));
    const s = await boot({
      sources: [['zz-user', { dirs: () => [{ dir: user }], remove }]],
      config: { maxSkillBytes: 200 },
    });
    expect(s.names()).toEqual(['zz-braces', 'zz-good']);
    const noFrontmatter =
      '开头没有 --- 包起来的文件头，或文件头超过 8192 个字符、不是普通的 YAML 键值（值里有冒号加空格、或以 & * ! % 开头的要用引号包起来）';
    const missingFields = '文件头里要写 name 与 description，都是非空的文字';
    const notice = (folder: string, reason: unknown) => ({
      instance: skillsPlugin.name,
      id: `invalid:${join(user, folder)}`,
      level: 'action',
      title: `技能 ${join(user, folder, 'SKILL.md')} 没有登记`,
      detail: expect.stringMatching(/^改好这个文件，下一回合重读后登记。原因：/),
      reason,
    });
    const listed = () =>
      notices().map(({ detail, ...rest }) => ({ ...rest, detail, reason: String(detail).split('原因：')[1] }));
    expect(listed()).toEqual([
      notice('zz-alias', noFrontmatter),
      notice('zz-big', expect.stringContaining('超出大小上限')),
      notice('zz-nodesc', missingFields),
      notice('zz-nohead', noFrontmatter),
      notice('zz-out', expect.stringContaining('落在')),
      notice('zz-yaml', noFrontmatter),
    ]);
    const file = join(user, 'zz-nodesc', 'SKILL.md');
    expect(s.warns).toContain(`技能 ${file} 没有登记。改好这个文件，下一回合重读后登记。原因：${missingFields}`);

    if (!pages) throw new Error('没有界面服务');
    const sent = vi.spyOn(pages.service, 'addNotice');
    writeSkill(user, 'zz-yaml', { description: '改好了' });
    writeFileSync(join(user, 'zz-nohead', 'SKILL.md'), '---\nname: zz-nohead\n---\n');
    rmSync(join(user, 'zz-big'), { recursive: true });
    writeSkill(user, 'zz-alias');
    change(user);
    await vi.waitFor(() =>
      expect(listed()).toEqual([
        notice('zz-nodesc', missingFields),
        notice('zz-out', expect.stringContaining('落在')),
        notice('zz-nohead', missingFields),
      ]),
    );
    expect(
      sent.mock.calls.map(([{ id }]) => id),
      '没变的重发了',
    ).toEqual([`invalid:${join(user, 'zz-nohead')}`]);
    expect(s.names()).toEqual(['zz-alias', 'zz-braces', 'zz-good', 'zz-yaml']);

    writeSkill(user, 'zz-yaml', { description: 'Use when: 冒号没加引号' });
    change(user);
    await vi.waitFor(() =>
      expect(listed().at(-1), '撤回过的又写坏，没有再发').toEqual(notice('zz-yaml', noFrontmatter)),
    );
  });

  it('文件头太长的不解析、不登记，原因写明上限', async () => {
    const user = temp();
    const keys = Array.from({ length: 1200 }, (_, i) => `k${i}: 1`).join('\n');
    writeFileSync(
      join(writeSkill(user, 'zz-long'), 'SKILL.md'),
      `---\nname: zz-long\ndescription: d\n${keys}\n---\n正文\n`,
    );
    const s = await boot({ sources: [['zz-user', { dirs: () => [{ dir: user }], remove }]] });
    expect(s.names()).toEqual([]);
    expect(notices()).toMatchObject([{ detail: expect.stringContaining('文件头超过 8192 个字符') }]);
  });

  it('来源没给删除（插件包里带的）：写明是哪个插件，让更新插件，不让改文件；插件停用后随下一回合撤回', async () => {
    const pack = temp();
    writeSkill(pack, 'zz-bad', { description: '""' });
    const s = await boot({ sources: [['@zz/pack', { dirs: () => [{ dir: pack }] }]] });
    expect(notices()).toEqual([
      {
        instance: skillsPlugin.name,
        id: `invalid:${join(pack, 'zz-bad')}`,
        level: 'action',
        title: `技能 ${join(pack, 'zz-bad', 'SKILL.md')} 没有登记`,
        detail:
          '它是插件 @zz/pack 带的：更新这个插件，或把原因告诉它的作者。原因：文件头里要写 name 与 description，都是非空的文字',
      },
    ]);
    await s.app.plugins.unload('@zz/pack');
    await turn(s.hooks, 's-1');
    expect(notices()).toEqual([]);
  });

  it('同一个文件夹经几个场所、几个会话读到时只有一条；还有一处交着它时留着，都撤下了才撤回', async () => {
    const shared = temp();
    writeSkill(shared, 'zz-bad', { description: '""' });
    const dirs: SkillDir[] = [
      { dir: shared, place: 'workspace:p1' },
      { dir: shared, place: 'workspace:p2' },
    ];
    const s = await boot({
      sources: [['zz-user', { dirs: () => dirs, remove }]],
      places: { 's-1': 'workspace:p1', 's-2': 'workspace:p2', 's-3': 'workspace:p2' },
    });
    for (const id of ['s-1', 's-2', 's-3']) await turn(s.hooks, id);
    expect(notices()).toHaveLength(1);
    dirs.pop();
    await turn(s.hooks, 's-1');
    expect(notices(), '另一处还交着它').toHaveLength(1);
    dirs.pop();
    await turn(s.hooks, 's-1');
    expect(notices()).toEqual([]);
  });

  it('名字已被用了的（同一来源同一场所的同名、与别的技能的 alias 相同）也发，写明与哪一个相同；换了名字当场撤回', async () => {
    const one = temp();
    const two = temp();
    writeSkill(one, 'dup');
    writeSkill(two, 'dup');
    writeSkill(one, 'zz-other');
    const alias = hashedName('zz-other', 'zz-user/skills');
    writeSkill(two, 'zz-alias', { name: alias });
    const s = await boot({ sources: [['zz-user', { dirs: () => [{ dir: one }, { dir: two }], remove }]] });
    expect(notices().map(({ id, detail }) => [id, String(detail).split('原因：')[1]])).toEqual([
      [`invalid:${join(two, 'dup')}`, `名字 dup 与 ${join(one, 'dup')} 的名字或 alias 相同，换一个名字`],
      [`invalid:${join(two, 'zz-alias')}`, `名字 ${alias} 与 ${join(one, 'zz-other')} 的名字或 alias 相同，换一个名字`],
    ]);
    writeSkill(two, 'dup', { name: 'other' });
    writeSkill(two, 'zz-alias');
    change(two);
    await vi.waitFor(() => expect(notices()).toEqual([]));
    expect(s.names()).toEqual(['dup', 'zz-other', 'other', 'zz-alias']);
  });

  it('读目录失败时保留上一版的提示；注册表停用时全部撤回', async () => {
    const pack = temp();
    const dir = join(pack, 'skills');
    writeSkill(dir, 'zz-bad', { description: '""' });
    const s = await boot({ sources: [['zz-user', { dirs: () => [{ dir }], remove }]] });
    rmSync(dir, { recursive: true });
    writeFileSync(dir, '现在是一个文件');
    change(dir);
    await vi.waitFor(() =>
      expect(s.warns.some(line => line.startsWith(`读技能目录失败，保留上一版的技能 ${dir}`))).toBe(true),
    );
    expect(notices()).toHaveLength(1);
    await s.app.plugins.unload(skillsPlugin.name);
    expect(notices()).toEqual([]);
  });
});

describe('设置页', () => {
  it('列全部登记、标来源；来源给了删除的行才有删除，删除交技能文件夹的真实路径给来源', async () => {
    const pack = temp();
    const user = temp();
    writeSkill(pack, 'zz-bundled');
    const own = writeSkill(user, 'zz-mine');
    const removed: string[] = [];
    await boot({
      sources: [
        ['zz-pack', { dirs: () => [{ dir: pack }] }],
        [
          'zz-user',
          {
            dirs: () => [{ dir: user }],
            yields: true,
            remove: async dir => {
              removed.push(dir);
              rmSync(dir, { recursive: true });
            },
          },
        ],
      ],
    });
    const rows = toSource(await pages?.data<Array<Record<string, unknown>>>('skills', 'skills'));
    expect(rows?.map(row => [row.name, row.source, row.removable])).toEqual([
      ['zz-bundled', 'zz-pack/skills', false],
      ['zz-mine', 'zz-user/skills', true],
    ]);
    expect(pages?.view('skills')).toMatchObject({
      content: [
        expect.objectContaining({
          rowActions: [
            { action: 'deleteSkill', visibleWhen: 'removable' },
            { action: 'promoteSkill', visibleWhen: 'promotable' },
          ],
        }),
      ],
    });
    const key = rows?.[1].dir as string;
    expect((await pages?.act('skills', 'deleteSkill', { rowKey: key }))?.status).toBe(200);
    expect(removed).toEqual([own]);
    expect(toSource(await pages?.data<Array<Record<string, unknown>>>('skills', 'skills'))?.map(r => r.name)).toEqual([
      'zz-bundled',
    ]);
    const bundled = rows?.[0].dir as string;
    expect((await pages?.act('skills', 'deleteSkill', { rowKey: bundled }))?.status).toBe(500);
  });
});

describe('给命令只读的根', () => {
  it('处处可见的来源目录各登记一次，来源撤掉时撤回；只在某个场所可见的不登记', async () => {
    const one = temp();
    const two = temp();
    const local = temp();
    const shared: string[] = [];
    const s = await boot({
      reach: {
        ...passingReach,
        shareReadRoot(path: string) {
          shared.push(path);
          return () => shared.splice(shared.indexOf(path), 1);
        },
      },
      sources: [['zz-a', { dirs: () => [{ dir: one }, { dir: two }, { dir: local, place: 'workspace:w' }] }]],
    });
    expect([...shared].sort()).toEqual([one, two].sort());
    await s.app.plugins.unload('zz-a');
    s.service.list();
    expect(shared).toEqual([]);
  });
});

it('专用别名不启用也不选中原名与它重合的技能', async () => {
  const pack = temp();
  const alias = hashedName('alpha', 'zz-pack/skills');
  writeSkill(pack, 'first', { name: alias });
  writeSkill(pack, 'second', { name: 'alpha' });
  const s = await boot({
    sources: [['zz-pack', { dirs: () => [{ dir: pack }] }]],
    values: { 's-1': { enabledSkills: [alias] } },
  });
  expect((await s.call('list_skills', {})).skills).toMatchObject([{ name: 'alpha' }]);
  expect(s.service.find(alias, 's-1')?.name).toBe('alpha');
});
it('名称与描述要求非空文字，坏字段不影响同目录的有效技能', async () => {
  const pack = temp();
  writeSkill(pack, 'valid');
  writeSkill(pack, 'wrong', { description: '42' });
  writeSkill(pack, 'empty', { name: '""' });
  writeSkill(pack, 'spaces', { description: '" "' });
  const s = await boot({ sources: [['zz-pack', { dirs: () => [{ dir: pack }] }]] });
  expect(s.names()).toEqual(['valid']);
});
it('会话未启用的技能既不列附属文件也不交出内容', async () => {
  const pack = temp();
  writeSkill(pack, 'alpha', {}, { 'references/one': '一' });
  const s = await boot({
    sources: [['zz-pack', { dirs: () => [{ dir: pack }] }]],
    values: { 's-1': { enabledSkills: [] } },
  });
  expect((await s.call('skill_list_files', { name: 'alpha' })).files).toEqual([]);
  for (const relPath of ['references/one', 'SKILL.md']) {
    expect((await s.call('skill_read_file', { name: 'alpha', relPath })).content).toBeUndefined();
  }
});
