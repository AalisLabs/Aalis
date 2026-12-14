import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { skills } from '../../packages/api-skills/src/index.js';
import { type RegisteredTool, tools } from '../../packages/api-tools/src/index.js';
import type { App } from '../../packages/core/src/index.js';
import custom from '../../packages/plugin-custom-skills/src/index.js';
import registry from '../../packages/plugin-skills/src/index.js';
import { ownerTurn, type ReachDirs, reachDirs, removeDirs, startReach } from '../fixtures/reach-host.js';
import { turn, writeSkill } from '../fixtures/skill-dirs.js';
import { medianTime } from '../helpers/median-time.js';

const apps: App[] = [],
  roots: ReachDirs[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  vi.unstubAllEnvs();
  for (const dirs of roots.splice(0)) removeDirs(dirs);
});
async function setup(n = 0) {
  const dirs = reachDirs();
  roots.push(dirs);
  vi.stubEnv('HOME', dirs.user);
  const global = join(dirs.data, 'self', 'custom-skills');
  for (let i = 0; i < n; i++) writeSkill(global, `entry-${i}`);
  const target = join(global, 'demo', 'SKILL.md');
  if (!n)
    writeSkill(
      global,
      'demo',
      {},
      { 'scripts/a': '脚本', 'LICENSE.txt': '许可证', note: '不带空格', 'note ': '带空格' },
    );
  const { app, host } = await startReach(dirs);
  apps.push(app);
  type Tool = Omit<RegisteredTool, 'pluginName'>;
  const registered = new Map<string, Tool>();
  host.provide.use(tools, {
    register: (tool: Tool) => {
      registered.set(tool.definition.function.name, tool);
      return () => registered.delete(tool.definition.function.name);
    },
    registerGroup: () => () => {},
    selectionOf: (_id: string, platform?: string) => ({
      groups: platform === 'hidden' ? [] : ['skills'],
      switches: {},
    }),
    getDefinitions: ({ selection }: { selection: { groups: string[] } }) =>
      selection.groups.includes('skills') ? Array.from(registered.values(), t => t.definition) : [],
  } as never);
  const sessionId = (await host.sessionManager.use.createSession({}, { createdFrom: 'webui' })).id;
  await app.plugins.register(registry, { maxSkills: 1000 });
  await app.plugins.register(custom);
  const bound = app.bind({ skills, hooks, contributions });
  const refresh = () => turn(bound.hooks, sessionId);
  await refresh();
  const call = async (name: string, args: Record<string, unknown>) => {
    const tool = registered.get(name);
    if (!tool) throw new Error(name);
    const out = await tool.handler(args, { ...ownerTurn(sessionId), approveFor: async () => ({ ok: true }) });
    return JSON.parse(String(out));
  };
  return { bound, sessionId, target, refresh, call };
}

it('已占用的 alias 不能新建成下一轮无法使用的用户技能', async () => {
  const { bound, sessionId, refresh, call } = await setup();
  const name = bound.skills.use.find('demo', sessionId)?.alias;
  expect(name).toBeTruthy();
  const result = await call('skill_create', { name, description: '新说明' });
  await refresh();
  expect([result.ok === true, bound.skills.use.find(String(name), sessionId)?.name]).toEqual([false, 'demo']);
});

it('并行更新时第一项完成后再加一项，三项都保存', async () => {
  const { call, target } = await setup();
  const first = call('skill_update', { name: 'demo', description: '改过的描述' });
  const second = call('skill_update', { name: 'demo', body: '改过的正文' });
  expect((await first).ok).toBe(true);
  const third = call('skill_update', { name: 'demo', license: '许可' });
  expect((await second).ok).toBe(true);
  expect((await third).ok).toBe(true);
  const md = readFileSync(target, 'utf8');
  expect(md).toContain('改过的描述');
  expect(md).toContain('改过的正文');
  expect(md).toContain('许可');
});

it('畸形参数不应写坏技能或删除其目录', async () => {
  const { target, call } = await setup();
  const old = readFileSync(target, 'utf8');
  const out = await call('skill_update', { name: 'demo', body: { text: '新正文' } });
  const updated = readFileSync(target, 'utf8');
  expect(out.error).toBe('body 须为文字');
  expect((await call('skill_delete', { name: ['demo'] })).error).toContain('技能名');
  expect([out.ok === true, updated === old, existsSync(target)]).toEqual([false, true, true]);
});

it('附属文件与已有目录冲突，拒绝时正文应仍为原文', async () => {
  const { target, call } = await setup();
  const old = readFileSync(target, 'utf8');
  const out = await call('skill_update', {
    name: 'demo',
    body: '改写',
    files: [{ relPath: 'scripts', content: '文件' }],
  });
  expect(out.error).toBeTruthy();
  expect(readFileSync(target, 'utf8')).toBe(old);
});

it('列出的附属文件合计应与实际清单相符', async () => {
  const { call } = await setup();
  const [row] = (await call('list_skills', {})).skills;
  const files = await call('skill_list_files', { skill: 'demo' });
  expect(row.scripts + row.references + row.assets).toBe(files.count);
});

it('按清单里末尾带空格的文件名读取应返回该文件的内容', async () => {
  const { call } = await setup();
  expect((await call('load_skill', { name: 'demo' })).other).toContain('note ');
  expect((await call('skill_list_files', { skill: 'demo' })).files).toContain('note ');
  expect((await call('skill_read_file', { skill: 'demo', relPath: 'note ' })).content).toBe('带空格');
});

it('技能数和激活数一起扩大四倍，单次构建提示耗时不应超过九倍', async () => {
  async function time(n: number) {
    const { call, sessionId, bound } = await setup(n);
    for (let i = 0; i < n; i++) expect((await call('load_skill', { name: `entry-${i}` })).ok).toBe(true);
    const entries = bound.contributions.use.collect('agent:prompt');
    return medianTime(async () => {
      const view = { sessionId, platform: 'webui', messages: [], inputs: [], dryRun: false, contextWindow: 10000000 };
      let count = 0;
      const start = performance.now();
      for (const entry of entries) if (await entry.spec.build(view)) count++;
      const elapsed = performance.now() - start;
      expect(count).toBeGreaterThanOrEqual(n);
      return elapsed;
    });
  }
  const small = await time(160),
    large = await time(640);
  expect(large / small, `${small} ms → ${large} ms`).toBeLessThan(9);
}, 30000);

it('技能名写成数组不能改变后续请求中注入的指令', async () => {
  const { bound, call, sessionId } = await setup();
  await call('load_skill', { name: ['demo'] });
  const blocks = await Promise.all(
    bound.contributions.use
      .collect('agent:prompt')
      .map(e => e.spec.build({ sessionId, platform: 'webui', messages: [], inputs: [], dryRun: false })),
  );
  expect(blocks.join('')).not.toContain('demo 的正文');
});

it('列出后本地文件头已损坏，改正文不能静默抹掉无法解析的字段', async () => {
  const { target, call } = await setup();
  const broken = '---\nname: demo\ndescription: 说明\nlicense: [没写完\n---\n正文';
  writeFileSync(target, broken);
  const result = await call('skill_update', { name: 'demo', body: '改正文', description: '新说明' });
  expect(result.error).toContain('文件头');
  expect(readFileSync(target, 'utf8')).toBe(broken);
  const renamed = '---\nname: another\ndescription: 说明\n---\n正文';
  writeFileSync(target, renamed);
  expect((await call('skill_update', { name: 'demo', body: '覆盖' })).error).toContain('技能名');
  expect(readFileSync(target, 'utf8')).toBe(renamed);
});

it('两份提示共用空消息数组时，激活的正文仍按会话和窗口分别取', async () => {
  const { bound, call, sessionId } = await setup();
  await call('load_skill', { name: 'demo' });
  const view = { sessionId, platform: 'webui', messages: [], inputs: [], dryRun: false };
  const entries = bound.contributions.use.collect('agent:prompt');
  const build = async (opts: { sessionId?: string; contextWindow?: number; platform?: string }) =>
    (await Promise.all(entries.map(e => e.spec.build({ ...view, ...opts })))).join('');
  expect(await build({})).toContain('demo 的正文');
  expect(await build({ sessionId: 'another' })).not.toContain('demo 的正文');
  expect(await build({})).toContain('demo 的正文');
  expect(await build({ platform: 'hidden' })).not.toContain('demo 的正文');
  expect(await build({})).toContain('demo 的正文');
  expect(await build({ contextWindow: 1 })).not.toContain('demo 的正文');
});

it('技能清单分页缺省和零都取三十条，其他数值向下取整且至少一条', async () => {
  const { call } = await setup();
  for (const [args, limit] of [
    [{}, 30],
    [{ limit: 0 }, 30],
    [{ limit: -2 }, 1],
    [{ limit: 2.7 }, 2],
  ] as const)
    expect((await call('list_skills', args)).limit).toBe(limit);
});

it('技能工具拒绝错误类型的可选字段、文件名与分页参数', async () => {
  const { call, target } = await setup();
  const before = readFileSync(target, 'utf8');
  for (const fields of [{ license: [] }, { frontmatter: [] }, { frontmatter: null }, { description: 1 }])
    expect((await call('skill_update', { name: 'demo', ...fields })).error).toBeTruthy();
  expect((await call('skill_remove_file', { skill: 'demo', relPath: ['note'] })).error).toContain('relPath');
  expect((await call('skill_list_files', { skill: ['demo'] })).error).toBe('skill 须为文字');
  expect((await call('skill_read_file', { skill: ['demo'], relPath: 'note' })).error).toBe('skill 不存在或文件不存在');
  for (const args of [{ keyword: [] }, { limit: '2' }, { offset: [] }, { limit: Infinity }, { offset: NaN }])
    expect((await call('list_skills', args)).error).toBeTruthy();
  expect(readFileSync(target, 'utf8')).toBe(before);
  expect((await call('skill_read_file', { skill: 'demo', relPath: 'note' })).content).toBe('不带空格');
});
