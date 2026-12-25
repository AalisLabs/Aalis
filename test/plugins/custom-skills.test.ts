import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hashedName, type Judgment } from '../../packages/api-authority/src/index.js';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { sessionSettings } from '../../packages/api-session-settings/src/index.js';
import { parseSkillMd, skillAlias, skills } from '../../packages/api-skills/src/index.js';
import { type RegisteredTool, tools } from '../../packages/api-tools/src/index.js';
import { type App, type Logger, services } from '../../packages/core/src/index.js';
import customSkillsPlugin from '../../packages/plugin-custom-skills/src/index.js';
import reachPlugin from '../../packages/plugin-reach/src/index.js';
import skillsPlugin from '../../packages/plugin-skills/src/index.js';
import { dir, ownerTurn, type ReachDirs, reachDirs, removeDirs, startReach } from '../fixtures/reach-host.js';
import { removeTemp, skillSource, tempDir, turn, writeSkill } from '../fixtures/skill-dirs.js';
import { deferred } from '../helpers/deferred.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 用户技能：全局目录（数据目录的 self/custom-skills）与各项目里的 .aalis/skills 交给技能注册表（让位），写技能的六个工具在
// 「技能编写」组：会话在项目工作区里时新建落这个项目，别的落全局；写之前按要写的每个文件交判定（都在只有写要批的路径里）；新建与提升的撞名
// 报错；改、删只认自己目录里的，插件带的只读。起真的触及、本地存储与会话管理；工具表是记下登记的替身，处理函数直接调：写不成的
// 抛错（执行器把它转成交给模型的错误结果）。监听默认挂不上，注册表每回合比对目录，写完跑一次回合开始的钩子就读到。
// ════════════════════════════════════════════════════════════

vi.mock('../../packages/util-node-content-dirs/src/files.ts', async importOriginal => ({
  ...(await importOriginal<typeof import('../../packages/util-node-content-dirs/src/files.ts')>()),
  watchDir() {
    if (watching) return () => {};
    throw Object.assign(new Error('测试里不挂监听'), { code: 'ENOSYS' });
  },
}));

const AUTHORING = [
  'skill_create',
  'skill_update',
  'skill_delete',
  'skill_add_file',
  'skill_remove_file',
  'skill_promote',
];

let watching: boolean;
let dirs: ReachDirs;
let savedHome: string | undefined;
const apps: App[] = [];
const temps: string[] = [];

beforeEach(() => {
  watching = false;
  dirs = reachDirs();
  savedHome = process.env.HOME;
  process.env.HOME = dirs.user;
});

afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  process.env.HOME = savedHome;
  removeDirs(dirs);
  removeTemp(temps);
});

type Spec = Omit<RegisteredTool, 'pluginName'>;

/**
 * 起触及、技能注册表、一个带技能的插件（zz-pack，带 zz-pkg）与用户技能；登记两个项目工作区 p、q，各建一个 owner 的会话，
 * 另有一个默认工作区的会话。seed 在启动前往全局目录与两个项目里写技能
 */
async function start(seed?: (at: { global: string; p: string; q: string }) => void, config = {}, logger?: Logger) {
  const pack = tempDir('zz-custom-skills-pack-');
  temps.push(pack);
  writeSkill(pack, 'zz-pkg');
  const p = dir(join(dirs.base, 'proj-p'));
  const q = dir(join(dirs.base, 'proj-q'));
  const global = join(dirs.data, 'self', 'custom-skills');
  seed?.({ global, p: join(p, '.aalis', 'skills'), q: join(q, '.aalis', 'skills') });
  const { app, host } = await startReach(dirs, { logger });
  apps.push(app);
  const registered = new Map<string, Spec>();
  host.provide.use(tools, {
    register: (tool: Spec) => {
      registered.set(tool.definition.function.name, tool);
      return () => registered.delete(tool.definition.function.name);
    },
    registerGroup: () => () => {},
    selectionOf: () => ({ groups: ['skills'], switches: {} }),
    getDefinitions: () => Array.from(registered.values(), tool => tool.definition),
  } as never);
  const sm = host.sessionManager.use;
  const project = async (root: string) => {
    const { workspace } = sm.addWorkspace(root);
    return (await sm.createSession({ name: root }, { createdFrom: 'webui', workspace: workspace.id })).id;
  };
  const sessions = {
    p: await project(p),
    q: await project(q),
    plain: (await sm.createSession({}, { createdFrom: 'webui' })).id,
  };
  await app.plugins.register(skillSource('zz-pack', { dirs: () => [{ dir: pack }] }));
  await app.plugins.register(skillsPlugin, config);
  await app.plugins.register(customSkillsPlugin, {});
  const bound = app.bind({ hooks, sessionSettings, contributions, services });
  for (const id of Object.values(sessions)) await turn(bound.hooks, id);
  const cards: Judgment[][] = [];
  let grant = true;
  const call = async (
    name: string,
    args: Record<string, unknown>,
    sessionId: string,
    approve?: () => Promise<void>,
  ) => {
    const tool = registered.get(name);
    if (!tool) throw new Error(`没有登记 ${name}`);
    try {
      const out = await tool.handler(args, {
        ...ownerTurn(sessionId),
        approveFor: async judgments => {
          cards.push([...judgments]);
          await approve?.();
          const asked = judgments.find(each => each.ok && each.ask !== undefined);
          return grant || !asked ? { ok: true } : { ok: false, reason: '没批' };
        },
      });
      return JSON.parse(out as string);
    } finally {
      await turn(bound.hooks, sessionId);
    }
  };
  const asksOf = (card: Judgment[] | undefined) =>
    (card ?? []).flatMap(each => (each.ok && each.ask ? [String(each.ask)] : []));
  return {
    app,
    registered,
    sessions,
    roots: { p, q, global },
    skills: bound.services.use.get(skills)!,
    call,
    cards,
    asksOf,
    deny: () => {
      grant = false;
    },
    tier: (sessionId: string, value: string) =>
      bound.sessionSettings.use.update({ sessionId }, { plugin: reachPlugin.name, key: 'tier', value }),
    turn: (sessionId: string) => turn(bound.hooks, sessionId),
    project,
    /** 取消登记这个会话的项目 */
    unlist: (sessionId: string) => sm.removeWorkspace(sm.getSession(sessionId)!.workspace!),
    /** 交给注册表的那份来源 */
    source: () =>
      bound.contributions.use.collect('skills:source').find(({ spec }) => spec.id === 'custom-skills')?.spec,
  };
}

const put = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};
const guarded = (path: string) => `写 ${path}：改要批的位置（会被自动执行或生效的，或你列进来的）`;

describe('写技能的工具', () => {
  it('六个工具在「技能编写」组，声明碰本机的写、只限 owner、不确认', async () => {
    const { registered } = await start();
    for (const name of AUTHORING) {
      expect(registered.get(name)?.groups, name).toEqual(['skill-authoring']);
      expect(registered.get(name)?.touches, name).toEqual(['local:write']);
      expect(registered.get(name)?.policy, name).toEqual({ level: 'owner', confirm: false });
    }
  });
});

describe('写技能的参数', () => {
  it('skill_create 与 skill_update 不收触发词', async () => {
    const { registered } = await start();
    const params = (name: string) => registered.get(name)?.definition.function.parameters.properties;
    expect(params('skill_create')).toHaveProperty('body');
    expect(params('skill_create')).not.toHaveProperty('triggers');
    expect(params('skill_update')).toHaveProperty('body');
    expect(params('skill_update')).not.toHaveProperty('triggers');
  });
});

it('只加附属文件时 SKILL.md 一个字节都不动，换行与正文开头的空行照旧', async () => {
  const original = '---\r\nname: alpha\r\ndescription: 说明\r\n---\r\n\r\n\r\n第一段\r\n\r\n第二段\r\n';
  const { call, sessions, roots } = await start(at => {
    writeFileSync(join(writeSkill(at.global, 'alpha'), 'SKILL.md'), original);
  });
  const update = (fields: object) => call('skill_update', { name: 'alpha', ...fields }, sessions.plain);
  const text = () => readFileSync(join(roots.global, 'alpha', 'SKILL.md'), 'utf8');
  const written = () => statSync(join(roots.global, 'alpha', 'SKILL.md'), { bigint: true }).mtimeNs;
  const before = written();
  expect(await update({ files: [{ relPath: 'notes.txt', content: '附注' }] })).toMatchObject({ ok: true });
  expect(written()).toBe(before);
  expect(readFileSync(join(roots.global, 'alpha', 'notes.txt'), 'utf8')).toBe('附注');
  expect(text()).toBe(original);
  expect(await update({ license: '示例许可' })).toMatchObject({ ok: true });
  expect(text().endsWith('---\n\r\n\r\n第一段\r\n\r\n第二段\r\n')).toBe(true);
});

it('写成规范等价字符的 SKILL.md 也不能当附属文件删', async () => {
  const { call, sessions, roots } = await start(at => writeSkill(at.global, 'alpha'));
  const removed = await call('skill_remove_file', { name: 'alpha', relPath: 'S\u212aILL.md' }, sessions.plain);
  expect(removed).toEqual({ error: 'SKILL.md 不能当附属文件删' });
  expect(existsSync(join(roots.global, 'alpha', 'SKILL.md'))).toBe(true);
});

it('只更新正文时逐字保留文件头、注释、分隔线和换行', async () => {
  const header = '---\r\nname: alpha # 名称\r\ndescription: 说明\r\ntemplate: "第一行\\n末行  "\r\n---  \r\n';
  const { call, sessions, roots } = await start(at => {
    const dir = writeSkill(at.global, 'alpha');
    writeFileSync(join(dir, 'SKILL.md'), `${header}\r\n正文`);
  });
  expect(await call('skill_update', { name: 'alpha', body: '新正文' }, sessions.plain)).toMatchObject({ ok: true });
  const text = readFileSync(join(roots.global, 'alpha', 'SKILL.md'), 'utf8');
  expect(text.startsWith(header)).toBe(true);
  expect(parseSkillMd(text)).toMatchObject({ fm: { template: '第一行\n末行  ' }, body: '新正文' });
});

it.each(['第一行\n末行  ', '第一行\n末行  \n\n'])('序列化文件头保留模板末尾的空白 %j', async template => {
  const { call, sessions, roots } = await start(at => writeSkill(at.global, 'alpha'));
  const args = { name: 'alpha', frontmatter: { template } };
  expect((await call('skill_update', args, sessions.plain)).ok).toBe(true);
  expect(parseSkillMd(readFileSync(join(roots.global, 'alpha', 'SKILL.md'), 'utf8')).fm?.template).toBe(template);
});

it('只更新许可证时写入新值并保留模板末尾的换行', async () => {
  const { call, sessions, roots } = await start(at =>
    writeSkill(at.global, 'alpha', { extra: 'template: |+\n  模板\n\n' }),
  );
  expect((await call('skill_update', { name: 'alpha', license: '示例许可' }, sessions.plain)).ok).toBe(true);
  const text = readFileSync(join(roots.global, 'alpha', 'SKILL.md'), 'utf8');
  expect(parseSkillMd(text).fm).toMatchObject({ license: '示例许可', template: '模板\n\n' });
});

describe('新建落在哪', () => {
  it('项目工作区的会话里落这个项目的 .aalis/skills；默认工作区落全局目录（激活时已建出）；回执写下一回合生效', async () => {
    const { call, sessions, roots, skills } = await start();
    expect(existsSync(roots.global)).toBe(true);
    const created = await call('skill_create', { name: 'zz-p', description: '项目的' }, sessions.p);
    expect(created).toMatchObject({ ok: true });
    expect(created.message).toContain('下一回合生效');
    expect(existsSync(join(roots.p, '.aalis', 'skills', 'zz-p', 'SKILL.md'))).toBe(true);
    expect(await call('skill_create', { name: 'zz-g', description: '全局的' }, sessions.plain)).toMatchObject({
      ok: true,
    });
    expect(parseSkillMd(readFileSync(join(roots.global, 'zz-g', 'SKILL.md'), 'utf8')).body).toBe('');
    expect(skills.find('zz-p', sessions.p)?.place).toMatch(/^workspace:/);
    expect(skills.find('zz-p', sessions.plain)).toBeUndefined();
    expect(skills.find('zz-g', sessions.q)?.place).toBeUndefined();
  });

  it('文件夹名留下各种文字的字母（含组合符号）与数字：全是假名、全是韩文的，只差元音符号或数字的，各建各的文件夹', async () => {
    const { call, sessions, roots } = await start();
    const names = ['すきる', '스킬', 'की', 'का', '技能１', '技能２'];
    for (const name of names) {
      expect(await call('skill_create', { name, description: name }, sessions.plain), name).toMatchObject({ ok: true });
    }
    expect(names.map(name => existsSync(join(roots.global, name, 'SKILL.md')))).toEqual(names.map(() => true));
    // 名字截到前 100 个码元时拆开了一对代理：那半个字符去掉，文件夹名照常是完整的字
    const long = `a${'𝐀'.repeat(60)}`;
    expect(await call('skill_create', { name: long, description: '长名字' }, sessions.plain)).toMatchObject({
      ok: true,
    });
    expect(existsSync(join(roots.global, `a${'𝐀'.repeat(49)}`, 'SKILL.md'))).toBe(true);
  });

  it('文件夹名在 UTF-8 下不超过 255 字节，按完整的字截：落在截断处的四字节字与带组合符号的字整个去掉；放得下的名字照旧取前 100 个码元', async () => {
    const { call, sessions, roots } = await start();
    const folders = {
      [`${'技'.repeat(100)}`]: '技'.repeat(85),
      [`${'技'.repeat(84)}a𝐀${'技'.repeat(10)}`]: `${'技'.repeat(84)}a`,
      [`${'能'.repeat(84)}be\u0301${'能'.repeat(10)}`]: `${'能'.repeat(84)}b`,
      [`${'名'.repeat(85)}`]: '名'.repeat(85),
      [`${'z'.repeat(150)}`]: 'z'.repeat(100),
    };
    for (const [name, folder] of Object.entries(folders)) {
      expect(await call('skill_create', { name, description: '长名字' }, sessions.plain)).toMatchObject({ ok: true });
      expect(existsSync(join(roots.global, folder, 'SKILL.md')), folder).toBe(true);
    }
  });
});

describe('写之前交判定', () => {
  it('SKILL.md 与每个附属文件各交一项写（改要批）：没批不写，批了才写；全机档不问；关闭档拒', async () => {
    const { call, sessions, roots, cards, asksOf, deny, tier } = await start();
    const at = join(realpathSync(roots.p), '.aalis', 'skills', 'zz-new');
    deny();
    const args = { name: 'zz-new', description: '新的', files: [{ relPath: 'scripts/run.sh', content: 'echo hi' }] };
    await expect(call('skill_create', args, sessions.p)).rejects.toThrow('没批');
    expect(asksOf(cards.at(-1))).toEqual([guarded(join(at, 'SKILL.md')), guarded(join(at, 'scripts', 'run.sh'))]);
    expect(existsSync(at)).toBe(false);
    await tier(sessions.p, 'full');
    expect(await call('skill_create', args, sessions.p)).toMatchObject({ ok: true });
    expect(asksOf(cards.at(-1))).toEqual([]);
    expect(readFileSync(join(at, 'scripts', 'run.sh'), 'utf-8')).toBe('echo hi');
    await tier(sessions.p, 'off');
    await expect(call('skill_delete', { name: 'zz-new' }, sessions.p)).rejects.toThrow(/没有本地效果/);
    expect(existsSync(at)).toBe(true);
  });
});

describe('每次写各交一张卡', () => {
  it('建、改、加文件、删文件各问一次，问的是要写的那个文件；不存在的技能不交判定', async () => {
    const { call, sessions, roots, cards, asksOf } = await start();
    const at = join(realpathSync(roots.global), 'zz-demo');
    expect(await call('skill_update', { name: 'zz-none', body: 'x' }, sessions.plain)).toEqual({
      error: 'skill 不存在',
    });
    expect(await call('skill_delete', { name: 'zz-none' }, sessions.plain)).toEqual({ error: 'skill 不存在' });
    expect(cards).toEqual([]);
    await call('skill_create', { name: 'zz-demo', description: '演示' }, sessions.plain);
    await call('skill_update', { name: 'zz-demo', body: '改过' }, sessions.plain);
    await call('skill_add_file', { name: 'zz-demo', relPath: 'scripts/a.sh', content: 'echo a' }, sessions.plain);
    await call('skill_remove_file', { name: 'zz-demo', relPath: 'scripts/a.sh' }, sessions.plain);
    expect(cards.map(asksOf)).toEqual([
      [guarded(join(at, 'SKILL.md'))],
      [guarded(join(at, 'SKILL.md'))],
      [guarded(join(at, 'scripts', 'a.sh'))],
      [guarded(join(at, 'scripts', 'a.sh'))],
    ]);
  });
});

describe('新建撞名', () => {
  it('插件带的、全局的、同一项目的同名报错不写；别的项目的同名不算；落全局时任何项目的都算', async () => {
    const { call, sessions, roots, skills } = await start(at => {
      writeSkill(at.global, 'zz-g');
      writeSkill(at.p, 'zz-p');
      writeSkill(at.q, 'zz-q');
    });
    for (const name of ['zz-pkg', 'zz-g', 'zz-p']) {
      await expect(call('skill_create', { name, description: '撞' }, sessions.p), name).rejects.toThrow(name);
    }
    expect(await call('skill_create', { name: 'zz-q', description: '不撞' }, sessions.p)).toMatchObject({ ok: true });
    expect(existsSync(join(roots.p, '.aalis', 'skills', 'zz-q'))).toBe(true);
    for (const name of ['zz-p', 'zz-q']) {
      const { source, place } = skills.find(name, sessions.p)!;
      await expect(call('skill_create', { name, description: '撞' }, sessions.plain), name).rejects.toThrow(
        `${name}（来自 ${source}，${place}，`,
      );
      expect(existsSync(join(roots.global, name))).toBe(false);
    }
  });
});

it.each(['skill_create', 'skill_promote'])('%s 撞名：当场报错，不交判定', async tool => {
  const { call, sessions, cards, skills } = await start(at => {
    writeSkill(at.global, 'zz-g');
    if (tool === 'skill_promote') writeSkill(at.p, 'zz-dup', { name: 'zz-g' });
  });
  const name = tool === 'skill_promote' ? skills.list().find(info => info.dir.endsWith('zz-dup'))!.alias : 'zz-g';
  await expect(call(tool, { name, description: '新的' }, sessions.p)).rejects.toThrow('已有同名的技能 zz-g');
  expect(cards).toEqual([]);
});

describe('改、删只认自己目录里的', () => {
  it('插件带的技能回只读并点名来源；自己的照改、加删文件、删除', async () => {
    const { call, sessions, roots } = await start(at => writeSkill(at.global, 'zz-g'));
    for (const [tool, args] of [
      ['skill_update', { name: 'zz-pkg', body: 'x' }],
      ['skill_delete', { name: 'zz-pkg' }],
      ['skill_add_file', { name: 'zz-pkg', relPath: 'a.md', content: 'x' }],
      ['skill_remove_file', { name: 'zz-pkg', relPath: 'SKILL.md' }],
      ['skill_promote', { name: 'zz-pkg' }],
    ] as const) {
      const out = await call(tool, args, sessions.plain);
      expect(out.error, tool).toContain('只读');
      expect(out.error, tool).toContain('zz-pack/skills');
    }
    const skill = join(roots.global, 'zz-g');
    expect(await call('skill_update', { name: 'zz-g', body: '改过' }, sessions.plain)).toMatchObject({ ok: true });
    expect(readFileSync(join(skill, 'SKILL.md'), 'utf-8')).toContain('改过');
    expect(
      await call('skill_add_file', { name: 'zz-g', relPath: 'references/a.md', content: '甲' }, sessions.plain),
    ).toMatchObject({ ok: true });
    expect(await call('skill_remove_file', { name: 'zz-g', relPath: 'references/a.md' }, sessions.plain)).toMatchObject(
      { ok: true },
    );
    expect(existsSync(join(skill, 'references', 'a.md'))).toBe(false);
    const secret = join(dir(join(dirs.user, '.ssh')), 'zz');
    writeFileSync(secret, '不动');
    const folder = dir(join(dirs.base, 'elsewhere'));
    for (const target of [secret, folder, join(dirs.base, 'none')]) {
      symlinkSync(target, join(skill, 'references', 'link'));
      expect(
        await call('skill_remove_file', { name: 'zz-g', relPath: 'references/link' }, sessions.plain),
      ).toMatchObject({ ok: true });
      expect(readdirSync(join(skill, 'references'))).toEqual([]);
    }
    expect([readFileSync(secret, 'utf-8'), existsSync(folder)]).toEqual(['不动', true]);
    expect(await call('skill_update', { name: 'zz-none', body: 'x' }, sessions.plain)).toEqual({
      error: 'skill 不存在',
    });
    expect(await call('skill_delete', { name: 'zz-g' }, sessions.plain)).toMatchObject({ ok: true });
    expect(existsSync(skill)).toBe(false);
  });

  it('frontmatter 新值压过旧值、没提到的键保留；改 name 无效', async () => {
    const { call, sessions, roots } = await start(at =>
      writeSkill(at.global, 'zz-g', { extra: 'compatibility: old\n' }),
    );
    const onDisk = () => readFileSync(join(roots.global, 'zz-g', 'SKILL.md'), 'utf-8');
    const frontmatter = { compatibility: 'new', extra: 'x', name: 'zz-hijack' };
    expect(await call('skill_update', { name: 'zz-g', frontmatter }, sessions.plain)).toMatchObject({ ok: true });
    expect(onDisk()).toContain('compatibility: new');
    expect(onDisk()).not.toContain('compatibility: old');
    expect(onDisk()).toContain('extra: x');
    expect(onDisk()).toContain('description: zz-g 的说明');
    expect(onDisk()).toContain('name: zz-g');
  });
});

// 删不掉的情形把技能文件夹与它下面的目录改成只读（EACCES）；root 不受目录权限约束，按 root 跑时跳过
describe.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('删不掉要报出来', () => {
  it('skill_delete 与 skill_remove_file 回删不掉的原因，不说成不存在；文件都还在', async () => {
    const { call, sessions, roots } = await start(at => writeSkill(at.global, 'zz-g', {}, { 'references/a.md': 'a' }));
    const locked = [join(roots.global, 'zz-g'), join(roots.global, 'zz-g', 'references')];
    for (const dir of locked) chmodSync(dir, 0o555);
    try {
      await expect(call('skill_delete', { name: 'zz-g' }, sessions.plain)).rejects.toThrow('删除技能目录失败');
      const removed = call('skill_remove_file', { name: 'zz-g', relPath: 'references/a.md' }, sessions.plain);
      await expect(removed).rejects.toThrow('删除附属文件失败');
      expect(existsSync(join(roots.global, 'zz-g', 'references', 'a.md'))).toBe(true);
    } finally {
      for (const dir of locked) chmodSync(dir, 0o755);
    }
  });
});

describe('提升', () => {
  it('项目的挪到全局，判定交源与目标两项整个换掉；全局或任何项目已有同名的报错', async () => {
    const { call, sessions, roots, cards, asksOf, skills } = await start(at => {
      writeSkill(at.global, 'zz-g');
      writeSkill(at.p, 'zz-up');
      writeSkill(at.p, 'zz-dup', { name: 'zz-g' });
      writeSkill(at.p, 'zz-both');
      writeSkill(at.q, 'zz-both');
      writeSkill(at.p, 'zz-twin-a', { name: 'zz-twin' });
      writeSkill(at.p, 'zz-twin-b', { name: 'zz-twin' });
    });
    const from = join(realpathSync(roots.p), '.aalis', 'skills', 'zz-up');
    const to = join(realpathSync(roots.global), 'zz-up');
    expect(await call('skill_promote', { name: 'zz-up' }, sessions.p)).toMatchObject({ ok: true });
    expect(asksOf(cards.at(-1))).toEqual([guarded(from), guarded(to)]);
    expect(existsSync(join(to, 'SKILL.md'))).toBe(true);
    expect(existsSync(from)).toBe(false);
    expect(skills.find('zz-up', sessions.q)?.place).toBeUndefined();

    const dup = skills.list().find(info => info.dir.endsWith('zz-dup'));
    expect(dup?.exposed).toBe(dup?.alias);
    await expect(call('skill_promote', { name: dup?.alias }, sessions.p)).rejects.toThrow('zz-g');
    await expect(call('skill_promote', { name: 'zz-both' }, sessions.p)).rejects.toThrow('zz-both');

    // 同一个项目里写着同名的另一个文件夹没有登记，挪走登记了的那个它就会冒出来
    await expect(call('skill_promote', { name: 'zz-twin' }, sessions.p)).rejects.toThrow('zz-twin-b');
    expect(existsSync(join(roots.global, 'zz-twin-a'))).toBe(false);
    expect((await call('skill_promote', { name: 'zz-g' }, sessions.plain)).error).toContain('已经在全局');
  });
});

describe('参数与文件的校验', () => {
  it('超过大小上限、附属文件写成 SKILL.md 的报错不写；删不在的附属文件回 error', async () => {
    const { call, sessions, roots } = await start(at => writeSkill(at.global, 'zz-g'));
    const big = { name: 'zz-big', description: '大', body: 'x'.repeat(200_001) };
    await expect(call('skill_create', big, sessions.plain)).rejects.toThrow('超出大小上限');
    const longHead = { ...big, body: '正文', frontmatter: { metadata: 'x'.repeat(8200) } };
    await expect(call('skill_create', longHead, sessions.plain)).rejects.toThrow('文件头超过 8192 个字符');
    const deepHead = { ...longHead, frontmatter: { metadata: JSON.parse(`${'['.repeat(33)}${']'.repeat(33)}`) } };
    await expect(call('skill_create', deepHead, sessions.plain)).rejects.toThrow('嵌套太深');
    expect(existsSync(join(roots.global, 'zz-big'))).toBe(false);
    const md = join(roots.global, 'zz-g', 'SKILL.md');
    const before = readFileSync(md, 'utf-8');
    const asFile = { name: 'zz-g', relPath: 'SKILL.md', content: '盖掉' };
    await expect(call('skill_add_file', asFile, sessions.plain)).rejects.toThrow('SKILL.md');
    expect((await call('skill_remove_file', { name: 'zz-g', relPath: 'SKILL.md' }, sessions.plain)).error).toContain(
      'SKILL.md',
    );
    expect(readFileSync(md, 'utf-8')).toBe(before);
    expect(await call('skill_remove_file', { name: 'zz-g', relPath: 'references/none.md' }, sessions.plain)).toEqual({
      error: 'skill 不存在或文件不存在',
    });
  });

  it('文件夹里已有读不成技能的 SKILL.md（不在登记里）时新建报错，不盖掉', async () => {
    const { call, sessions, roots } = await start(at => {
      writeSkill(at.global, 'zz-broken');
      writeFileSync(join(at.global, 'zz-broken', 'SKILL.md'), '没有 frontmatter\n');
    });
    await expect(call('skill_create', { name: 'zz-broken', description: '新的' }, sessions.plain)).rejects.toThrow();
    expect(readFileSync(join(roots.global, 'zz-broken', 'SKILL.md'), 'utf-8')).toBe('没有 frontmatter\n');
  });

  it('要建的文件夹已存在、里面没有 SKILL.md 时新建报错点明文件夹，正文与附属文件都不写', async () => {
    const { call, sessions, roots } = await start(at => {
      mkdirSync(join(at.global, 'zz-folder', 'scripts'), { recursive: true });
      writeFileSync(join(at.global, 'zz-folder', 'scripts', 'old.sh'), 'echo old\n');
    });
    const folder = join(roots.global, 'zz-folder');
    await expect(
      call(
        'skill_create',
        { name: 'zz-folder', description: '新的', files: [{ relPath: 'references/new.md', content: '新' }] },
        sessions.plain,
      ),
    ).rejects.toThrow(folder);
    expect(readdirSync(folder)).toEqual(['scripts']);
  });
});

describe('交给注册表的来源', () => {
  it('声明让位：与插件带的技能同名时插件带的露出原名；删除按所在的那一级删用户技能的文件夹，别处的不删', async () => {
    const { skills, sessions, roots, source } = await start(at => {
      writeSkill(at.global, 'zz-pkg');
      writeSkill(at.global, 'zz-g');
      writeSkill(at.p, 'zz-p');
    });
    expect(skills.find('zz-pkg', sessions.plain)?.source).toBe('zz-pack/skills');
    const mine = skills.list().find(info => info.name === 'zz-pkg' && info.source !== 'zz-pack/skills');
    expect(mine?.exposed).toBe(mine?.alias);
    const pkg = skills.find('zz-pkg', sessions.plain)?.dir ?? '';
    await expect(source()?.remove?.(pkg)).rejects.toThrow();
    expect(existsSync(pkg)).toBe(true);
    await source()?.remove?.(join(realpathSync(roots.global), 'zz-g'));
    expect(existsSync(join(roots.global, 'zz-g'))).toBe(false);
    await source()?.remove?.(join(realpathSync(roots.p), '.aalis', 'skills', 'zz-p'));
    expect(existsSync(join(roots.p, '.aalis', 'skills', 'zz-p'))).toBe(false);
  });

  it('改触及的配置（触及重载、用户技能随之重启）期间有人读注册表：会话经 load_skill 加载的用户技能照旧加载着', async () => {
    const { app, call, sessions, skills, turn } = await start(at => writeSkill(at.global, 'demo'));
    expect((await call('load_skill', { name: 'demo' }, sessions.plain)).ok).toBe(true);
    const alias = skills.find('demo', sessions.plain)?.alias;
    const loaded = () =>
      app
        .bind({ contributions })
        .contributions.use.collect('checkpoint:state')
        .find(each => each.spec.id === 'loaded')
        ?.spec.read(sessions.plain);
    expect(loaded()).toEqual([alias]);
    const reloaded = app.plugins.reload(reachPlugin.name);
    if (!reloaded) throw new Error('重载没被受理');
    let reloading = true;
    const reload = reloaded.finally(() => {
      reloading = false;
    });
    // 重载期间别的会话照常组装提示词、技能页照常重取：每让出一轮就读一次注册表
    let unlisted = 0;
    while (reloading) {
      if (!skills.list().some(info => info.alias === alias)) unlisted++;
      await new Promise(resolve => setImmediate(resolve));
    }
    await reload;
    await pluginsSettled(app);
    await turn(sessions.plain);
    expect(unlisted).toBeGreaterThan(0);
    expect(skills.find('demo', sessions.plain)?.alias).toBe(alias);
    expect(loaded()).toEqual([alias]);
  });
});

describe('交给注册表的来源：提升', () => {
  it('项目的技能挪到全局；全局或别的项目已有同名的报错、不挪；全局的与别的来源的报错', async () => {
    const { roots, source, skills, sessions } = await start(at => {
      writeSkill(at.p, 'zz-up');
      writeSkill(at.p, 'zz-both');
      writeSkill(at.q, 'zz-both');
      writeSkill(at.global, 'zz-g');
    });
    const project = join(realpathSync(roots.p), '.aalis', 'skills');
    await source()?.promote?.(join(project, 'zz-up'));
    expect([existsSync(join(project, 'zz-up')), existsSync(join(roots.global, 'zz-up', 'SKILL.md'))]).toEqual([
      false,
      true,
    ]);
    await expect(source()?.promote?.(join(project, 'zz-both'))).rejects.toThrow('已有同名的技能 zz-both');
    expect([existsSync(join(project, 'zz-both')), existsSync(join(roots.global, 'zz-both'))]).toEqual([true, false]);
    await expect(source()?.promote?.(join(realpathSync(roots.global), 'zz-g'))).rejects.toThrow('不是项目里的用户技能');
    const pkg = skills.find('zz-pkg', sessions.plain)?.dir ?? '';
    await expect(source()?.promote?.(pkg)).rejects.toThrow('不是项目里的用户技能');
  });
});

describe('不建 .aalis', () => {
  it('激活、扫描与每回合比对都不在项目里建 .aalis', async () => {
    const { roots, sessions, turn: again, skills } = await start();
    await again(sessions.p);
    skills.list();
    expect(existsSync(join(roots.p, '.aalis'))).toBe(false);
    expect(existsSync(join(roots.q, '.aalis'))).toBe(false);
  });
});

describe('用户技能的正文与附属文件', () => {
  async function existing() {
    const { call, sessions, roots } = await start(({ global }) =>
      writeSkill(global, 'alpha', {}, { 'references/one': '原文', 'references/two': '二' }),
    );
    return {
      file: (rel: string) => readFileSync(join(roots.global, 'alpha', rel), 'utf8'),
      call: (tool: string, args: Record<string, unknown>) => call(tool, args, sessions.plain),
    };
  }
  it('删除附属文件拒绝目录，目录中的文件都保留', async () => {
    const s = await existing();
    await expect(s.call('skill_remove_file', { name: 'alpha', relPath: 'references' })).rejects.toThrow('目录');
    expect(s.file('references/one')).toBe('原文');
    expect(s.file('references/two')).toBe('二');
  });
  it('更新后缺少有效描述时保留原文', async () => {
    const s = await existing();
    const md = s.file('SKILL.md');
    for (const description of [null, '   ', 7]) {
      await expect(s.call('skill_update', { name: 'alpha', frontmatter: { description } })).rejects.toThrow();
      expect(s.file('SKILL.md')).toBe(md);
    }
  });
  it('监听尚未报变动时，新增附属文件后的下一回合立即使用完整清单', async () => {
    watching = true;
    const s = await existing();
    const load = async () => (await s.call('load_skill', { name: 'alpha' })).references;
    expect(await load()).toEqual(['one', 'two']);
    expect((await s.call('skill_add_file', { name: 'alpha', relPath: 'references/three', content: '三' })).ok).toBe(
      true,
    );
    expect(await load()).toEqual(['one', 'three', 'two']);
  });
  it('重复路径与文件目录冲突在新建技能之前报错', async () => {
    const { call, sessions, roots } = await start();
    for (const args of [
      { name: 'bravo', description: '  ' },
      { name: ' ', description: '说明' },
    ])
      expect((await call('skill_create', args, sessions.plain)).error).toContain('必填');
    for (const paths of [['part', 'part/one'], ['part/one', 'part'], ['a', 'a'], ['SKILL.md/one']]) {
      const files = paths.map(relPath => ({ relPath, content: '内容' }));
      await expect(call('skill_create', { name: 'bravo', description: '新', files }, sessions.plain)).rejects.toThrow();
      expect(existsSync(join(roots.global, 'bravo'))).toBe(false);
    }
  });
  it('新建时规范等价的附属文件名冲突，正文和两个附件都不写', async () => {
    const { call, sessions, roots } = await start();
    const files = [
      { relPath: 'café.txt', content: '第一份' },
      { relPath: 'cafe\u0301.txt', content: '第二份' },
    ];
    await expect(call('skill_create', { name: 'demo', description: '说明', files }, sessions.plain)).rejects.toThrow(
      '重复的附属文件路径',
    );
    expect(existsSync(join(roots.global, 'demo'))).toBe(false);
  });
  it('显式空串清空已有附属文件', async () => {
    const s = await existing();
    const files = [{ relPath: 'references/one', content: '' }];
    expect((await s.call('skill_update', { name: 'alpha', files })).ok).toBe(true);
    expect(s.file('references/one')).toBe('');
  });
});

it('多行技能说明里的分隔线留在说明中，正文更新保留空数组和 null', async () => {
  const { call, roots, sessions } = await start();
  const name = 'multi';
  const description = '前段\n---\n后段';
  const read = () => readFileSync(join(roots.global, name, 'SKILL.md'), 'utf8');
  const args = { name, description, body: '\n\n正文', license: '示例许可' };
  expect((await call('skill_create', args, sessions.plain)).ok).toBe(true);
  expect(read()).toContain('---\n\n正文');
  expect(parseSkillMd(read())).toMatchObject({ fm: { description, license: args.license }, body: '正文' });
  expect((await call('skill_update', { name, frontmatter: { items: [], key: null } }, sessions.plain)).ok).toBe(true);
  expect((await call('skill_update', { name, body: '新正文' }, sessions.plain)).ok).toBe(true);
  expect(parseSkillMd(read())).toMatchObject({ fm: { description, items: [], key: null }, body: '新正文' });
});

it('增删附属文件保留首尾空格，拒绝反斜杠和空字符，不改写相邻文件', async () => {
  const { call, roots, sessions } = await start(at =>
    writeSkill(at.global, 'alpha', {}, { note: '甲', 'dir/one': '乙' }),
  );
  const file = (rel: string) => join(roots.global, 'alpha', rel);
  const add = (relPath: string) => call('skill_add_file', { name: 'alpha', relPath, content: '丙' }, sessions.plain);
  const remove = (relPath: string) => call('skill_remove_file', { name: 'alpha', relPath }, sessions.plain);
  expect((await add(' note ')).ok).toBe(true);
  expect(readFileSync(file(' note '), 'utf8')).toBe('丙');
  expect((await remove(' note ')).ok).toBe(true);
  expect(existsSync(file(' note '))).toBe(false);
  expect(readFileSync(file('note'), 'utf8')).toBe('甲');
  for (const path of ['dir\\one', 'dir//one', 'dir/../note']) {
    await expect(add(path)).rejects.toThrow();
    await expect(remove(path)).rejects.toThrow();
  }
  await expect(add('a\0b')).rejects.toThrow('空字符');
  expect(readFileSync(file('dir/one'), 'utf8')).toBe('乙');
});

it('全局与项目同时新建同名技能，只有一份登记和一个成功回执', async () => {
  const { call, sessions, skills } = await start();
  const args = { name: 'shared', description: '同名' };
  const result = await Promise.allSettled([sessions.p, sessions.plain].map(id => call('skill_create', args, id)));
  expect(result.map(r => (r.status === 'fulfilled' ? r.value : r.status))).toEqual(
    expect.arrayContaining([expect.objectContaining({ ok: true }), 'rejected']),
  );
  expect(skills.list().filter(info => info.name === args.name)).toHaveLength(1);
});

describe('撞名按盘上此刻的技能判，不等下一回合', () => {
  const args = { name: 'demo', description: '说明' };
  /** 直接调处理函数，中间不跑回合开始 */
  const between = ({ registered }: Awaited<ReturnType<typeof start>>, name: string, given: object, sessionId: string) =>
    registered.get(name)!.handler(given as never, { ...ownerTurn(sessionId), approveFor: async () => ({ ok: true }) });

  it.skipIf(process.platform === 'win32')('项目的技能目录是链接：刚建的算', async () => {
    const s = await start(at => {
      mkdirSync(join(at.p, '..', '..', 'shared'), { recursive: true });
      mkdirSync(join(at.p, '..'));
      symlinkSync(join(at.p, '..', '..', 'shared'), at.p);
    });
    await between(s, 'skill_create', args, s.sessions.p);
    await expect(between(s, 'skill_create', args, s.sessions.p)).rejects.toThrow('已有同名的技能 demo');
    expect(existsSync(join(s.roots.p, 'shared', 'demo', 'SKILL.md'))).toBe(true);
  });

  it('刚登记的项目里已有的算', async () => {
    const s = await start();
    const root = dir(join(dirs.base, 'proj-r'));
    writeSkill(join(root, '.aalis', 'skills'), 'demo');
    await s.project(root);
    await expect(between(s, 'skill_create', args, s.sessions.plain)).rejects.toThrow('已有同名的技能 demo');
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0).each(['skill_create', 'skill_promote'])(
    '项目的技能目录一时读不出，会话里照样看得见的技能：%s 算',
    async tool => {
      const s = await start(at => {
        writeSkill(at.q, 'demo');
        writeSkill(at.p, tool === 'skill_promote' ? 'demo' : 'other');
      });
      const level = join(s.roots.q, '.aalis', 'skills');
      chmodSync(level, 0o000);
      try {
        await expect(
          between(s, tool, args, tool === 'skill_promote' ? s.sessions.p : s.sessions.plain),
        ).rejects.toThrow('已有同名的技能 demo');
        expect(s.skills.find('demo', s.sessions.q)?.dir).toBe(
          join(realpathSync(s.roots.q), '.aalis', 'skills', 'demo'),
        );
      } finally {
        chmodSync(level, 0o755);
      }
    },
  );

  it('刚建的在盘上改了名：新名字算，原来的不算', async () => {
    const s = await start();
    await between(s, 'skill_create', args, s.sessions.p);
    writeSkill(join(s.roots.p, '.aalis', 'skills'), 'demo', { name: 'other' });
    const other = { ...args, name: 'other' };
    await expect(between(s, 'skill_create', other, s.sessions.p)).rejects.toThrow('已有同名的技能 other');
    expect(await s.call('skill_create', args, s.sessions.plain)).toMatchObject({ ok: true });
  });

  it('刚删掉的不算', async () => {
    const s = await start(at => writeSkill(at.global, 'demo'));
    await between(s, 'skill_delete', { name: 'demo' }, s.sessions.plain);
    expect(await s.call('skill_create', args, s.sessions.plain)).toMatchObject({ ok: true });
  });

  it('建过它的项目取消登记了：不算', async () => {
    const s = await start();
    await s.call('skill_create', args, s.sessions.p);
    await s.unlist(s.sessions.p);
    expect(await s.call('skill_create', args, s.sessions.plain)).toMatchObject({ ok: true });
  });

  it.each<[string, (folder: string) => void]>([
    ['文件夹换成了文件', folder => writeFileSync(folder, 'x')],
    ['文件夹换成了链接', folder => symlinkSync(join(folder, '..', '..'), folder, 'junction')],
    ['SKILL.md 换成了目录', folder => mkdirSync(join(folder, 'SKILL.md'), { recursive: true })],
    ['SKILL.md 缺了说明', folder => put(join(folder, 'SKILL.md'), '---\nname: demo\n---\n')],
    [
      'SKILL.md 超过了大小上限',
      folder => put(join(folder, 'SKILL.md'), `---\nname: demo\ndescription: 说明\n---\n${'x'.repeat(200_001)}`),
    ],
  ])('建过之后%s，注册表不收的：不算', async (_, replace) => {
    const s = await start();
    await s.call('skill_create', args, s.sessions.p);
    const folder = join(s.roots.p, '.aalis', 'skills', 'demo');
    rmSync(folder, { recursive: true });
    replace(folder);
    expect(await s.call('skill_create', args, s.sessions.plain)).toMatchObject({ ok: true });
  });

  it('设置页的提升等在前面的新建之后，同名的不挪', async () => {
    const s = await start(at => writeSkill(at.p, 'demo'));
    const [listed, go] = [deferred(), deferred()];
    const { listFresh } = s.skills;
    vi.spyOn(s.skills, 'listFresh')
      .mockImplementationOnce(listFresh)
      .mockImplementationOnce(async () => {
        const now = await listFresh();
        listed.resolve();
        await go.promise;
        return now;
      });
    const created = between(s, 'skill_create', args, s.sessions.q);
    await listed.promise;
    const promoted = s.source()!.promote!(join(realpathSync(s.roots.p), '.aalis', 'skills', 'demo'));
    promoted.catch(() => {});
    await s.turn(s.sessions.p);
    go.resolve();
    await created;
    await expect(promoted).rejects.toThrow('已有同名的技能 demo');
  });
});

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  '附属文件写不成：报错写明是哪一个没写成、SKILL.md 这次写了没有',
  async () => {
    const { call, sessions, roots } = await start(at => writeSkill(at.global, 'demo', {}, { 'locked/old': '旧' }));
    const folder = join(roots.global, 'demo');
    chmodSync(join(folder, 'locked'), 0o555);
    try {
      const files = ['one', 'locked/two', 'three'].map(relPath => ({ relPath, content: relPath }));
      const updated = call('skill_update', { name: 'demo', body: '新的', files }, sessions.plain);
      await expect(updated).rejects.toThrow(
        /^SKILL\.md 已写好，附属文件 \S*locked\/two 没写成，排在它后面的也没写，用 skill_add_file 补上：.*EACCES/,
      );
      expect(readFileSync(join(folder, 'SKILL.md'), 'utf8')).toContain('新的');
      await expect(call('skill_update', { name: 'demo', files }, sessions.plain)).rejects.toThrow(
        /^附属文件 \S*locked\/two 没写成/,
      );
      expect(readdirSync(folder).sort()).toEqual(['SKILL.md', 'locked', 'one']);
    } finally {
      chmodSync(join(folder, 'locked'), 0o755);
    }
  },
);

it('新建和提升都不得用别名占用另一份技能的原名', async () => {
  const { call, sessions, skills, source } = await start(at => writeSkill(at.p, 'demo'));
  const project = skills.find('demo', sessions.p)!;
  const name = hashedName('demo', project.source);
  expect((await call('skill_create', { name, description: '保留' }, sessions.plain)).ok).toBe(true);
  await expect(call('skill_promote', { name: 'demo' }, sessions.p)).rejects.toThrow(name);
  await expect(source()?.promote?.(project.dir)).rejects.toThrow(name);
  const existing = hashedName('another', project.source);
  expect((await call('skill_create', { name: existing, description: '保留' }, sessions.plain)).ok).toBe(true);
  await expect(call('skill_create', { name: 'another', description: '另一份' }, sessions.plain)).rejects.toThrow(
    existing,
  );
  expect(skills.find(existing, sessions.plain)?.description).toBe('保留');
});

it.each(['skill_update', 'skill_add_file'])('等待确认时删除技能，%s 不能重建目录', async tool => {
  const { call, sessions, roots } = await start(at => writeSkill(at.global, 'demo'));
  const entered = deferred(),
    release = deferred();
  const args = {
    name: 'demo',
    ...(tool === 'skill_update' ? { body: '迟到' } : { relPath: 'note', content: '迟到' }),
  };
  const pending = call(tool, args, sessions.plain, async () => {
    entered.resolve();
    await release.promise;
  });
  await entered.promise;
  const removal = await call('skill_delete', { name: 'demo' }, sessions.plain);
  release.resolve();
  expect(removal.ok).toBe(true);
  await expect(pending).rejects.toThrow();
  expect(existsSync(join(roots.global, 'demo'))).toBe(false);
});

it('附属路径按规范等价和大小写查重，与正文或目录冲突时拒绝整笔更新', async () => {
  const { call, sessions, roots } = await start(at => writeSkill(at.global, 'demo'));
  const dir = join(roots.global, 'demo');
  const md = () => readFileSync(join(dir, 'SKILL.md'), 'utf8');
  const before = md();
  for (const pair of [
    ['path', 'S\u212aILL.md'],
    ['path', 'S\u212aILL.md/item'],
    ['café', 'CAFE\u0301/item'],
    ['path', 'PATH/item'],
    ['path', 'PATH'],
    ['PATH/item', 'path'],
  ]) {
    const files = pair.map(relPath => ({ relPath, content: '附属' }));
    await expect(call('skill_update', { name: 'demo', body: '新', files }, sessions.plain)).rejects.toThrow();
    expect(md()).toBe(before);
    expect(existsSync(join(dir, pair[0]))).toBe(false);
  }
});

it('混合大小写的正文文件不计入附属清单和资源数', async () => {
  const { call, sessions } = await start(at => {
    const dir = writeSkill(at.global, 'demo', {}, { note: '甲' });
    const lower = join(dir, 'skill.md');
    if (existsSync(lower)) renameSync(join(dir, 'SKILL.md'), lower);
    else writeFileSync(lower, '正文');
  });
  expect((await call('skill_list_files', { name: 'demo' }, sessions.plain)).files).toEqual(['note']);
  expect((await call('load_skill', { name: 'demo' }, sessions.plain)).other).toEqual(['note']);
});

it('刚建的技能删除后名字可以复用，项目里的同名登记不影响别的项目', async () => {
  const { call, sessions, skills } = await start();
  const args = { name: 'again', description: '说明' };
  expect((await call('skill_create', args, sessions.p)).ok).toBe(true);
  expect((await call('skill_delete', { name: args.name }, sessions.p)).ok).toBe(true);
  expect((await call('skill_create', args, sessions.p)).ok).toBe(true);
  expect((await call('skill_create', args, sessions.q)).ok).toBe(true);
  expect(skills.list().filter(entry => entry.name === args.name)).toHaveLength(2);
});

it('项目技能的别名也不能覆盖全局原名', async () => {
  const { call, sessions, skills } = await start(at => writeSkill(at.p, 'sample'));
  const { source, place } = skills.find('sample', sessions.p)!;
  const name = skillAlias('conflict', source, place);
  expect((await call('skill_create', { name, description: '保留' }, sessions.plain)).ok).toBe(true);
  await expect(call('skill_create', { name: 'conflict', description: '项目' }, sessions.p)).rejects.toThrow(name);
  expect(skills.find(name, sessions.p)?.description).toBe('保留');
});

it('等待确认时文件头换名，迟到的删除和附属文件操作不动这个目录', async () => {
  const { call, sessions, roots, turn } = await start(at => writeSkill(at.global, 'sample', {}, { note: '原文' }));
  const at = join(roots.global, 'sample');
  const before = readFileSync(join(at, 'SKILL.md'), 'utf8');
  for (const tool of ['skill_remove_file', 'skill_add_file', 'skill_delete', 'skill_update']) {
    const out = call(tool, { name: 'sample', relPath: 'note', content: '写入' }, sessions.plain, async () => {
      writeSkill(roots.global, 'sample', { name: 'another' });
    });
    await expect(out).rejects.toThrow('技能名');
    expect(readFileSync(join(at, 'note'), 'utf8')).toBe('原文');
    writeFileSync(join(at, 'SKILL.md'), before);
    await turn(sessions.plain);
  }
});

it.each([
  { name: 'another' },
  { description: 'null' },
])('设置页删除和提升前拒绝名称不符或无效的文件头 %j，保留当前文件', async fields => {
  watching = true; // 两次操作都在文件变更通知到达之前发起。
  const { source, sessions, skills } = await start(at => writeSkill(at.p, 'sample'));
  const { dir } = skills.find('sample', sessions.p)!;
  writeSkill(join(dir, '..'), 'sample', fields);
  const current = readFileSync(join(dir, 'SKILL.md'), 'utf8');
  await expect(source()?.promote?.(dir)).rejects.toThrow('技能名');
  await expect(source()?.remove?.(dir)).rejects.toThrow('技能名');
  expect(readFileSync(join(dir, 'SKILL.md'), 'utf8')).toBe(current);
});

it('只更新说明时完整保留文件头原名和正文', async () => {
  const { call, sessions, roots } = await start(at => writeSkill(at.global, 'alpha', { name: '"  alpha  "' }));
  const file = join(roots.global, 'alpha', 'SKILL.md');
  const { body } = parseSkillMd(readFileSync(file, 'utf8'));
  expect((await call('skill_update', { name: 'alpha', description: '说明' }, sessions.plain)).ok).toBe(true);
  expect(parseSkillMd(readFileSync(file, 'utf8'))).toEqual({ fm: { name: '  alpha  ', description: '说明' }, body });
});

it('项目之间可以同名，来源指纹相同导致别名也相同时拒绝写入', async () => {
  const { call, sessions, skills, roots } = await start(at => writeSkill(at.p, 'sample'));
  const sample = skills.find('sample', sessions.p)!;
  const name = 'other';
  const alias = skillAlias(name, sample.source, sample.place);
  vi.spyOn(skills, 'list').mockReturnValueOnce([{ ...sample, name, alias, place: 'workspace:other' }]);
  await expect(call('skill_create', { name, description: '项目' }, sessions.p)).rejects.toThrow(name);
  expect(existsSync(join(roots.p, '.aalis', 'skills', name))).toBe(false);
});

it('项目技能提升后注册表尚未刷新，全局别名也已占用', async () => {
  const { call, sessions, skills, source, roots } = await start(at => writeSkill(at.p, 'sample'));
  const project = skills.find('sample', sessions.p)!;
  const name = hashedName(project.name, project.source);
  await source()?.promote?.(project.dir);
  await expect(call('skill_create', { name, description: '项目' }, sessions.plain)).rejects.toThrow('sample');
  expect(existsSync(join(roots.global, name))).toBe(false);
  expect(skills.find(name, sessions.plain)?.name).toBe('sample');
});
