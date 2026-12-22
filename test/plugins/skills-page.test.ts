import { existsSync, renameSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { hashedName } from '../../packages/api-authority/src/index.js';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { webuiServer } from '../../packages/api-webui/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import skillsPlugin from '../../packages/plugin-skills/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { renderIn } from '../fixtures/host-language.js';
import { registerHubs } from '../fixtures/hubs.js';
import { type PageHost, pageHost } from '../fixtures/page-host.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { removeTemp, skillSource, tempDir, turn, writeSkill } from '../fixtures/skill-dirs.js';
import { holdStep } from '../helpers/hold-step.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 技能的设置页：过登记门槛，表格列全部登记（露出的名字、说明、来源、附属文件），选中一行在详情里看属性与 SKILL.md 正文；
// 来源给了删除的行才有删除，限场所、来源给了提升的行才有提升到全局，都交给来源、做完当场重读，做不成（来源抛错）与技能不存在
// 回错误而不是当成功；登记有变推 invalidate。表格、详情与动作报错按读者的语言（测试台不渲染，按语言渲染后比）。技能由来源插件
// 交临时目录：zz-user 给删除与提升（删、挪本机文件夹，project 为真时另交一个项目目录），zz-pack 不给。
// ════════════════════════════════════════════════════════════

const PROJECT = 'workspace:zz-p';
const temps: string[] = [];
let app: App;
let pages: PageHost;

afterEach(async () => {
  await app.stop();
  pages.dispose();
  removeTemp(temps);
});

/**
 * zz-user 交的目录里有 zz-demo（带一个脚本，另有 files 给的附属文件），project 为真时另交项目 zz-p 的目录，里面有 zz-proj；
 * fail 为真时它的删除与提升抛 EACCES
 */
async function boot({
  files = {},
  fail = false,
  project = false,
}: {
  files?: Record<string, string>;
  fail?: boolean;
  project?: boolean;
} = {}) {
  const user = tempDir('zz-skills-page-');
  const pack = tempDir('zz-skills-page-pack-');
  const proj = tempDir('zz-skills-page-proj-');
  temps.push(user, pack, proj);
  writeSkill(proj, 'zz-proj');
  const demo = writeSkill(
    user,
    'zz-demo',
    { description: '演示技能', body: '# 用法\n\n照做即可', extra: 'license: MIT\n' },
    { 'scripts/run.sh': 'echo hi', ...files },
  );
  writeSkill(pack, 'zz-bundled', { description: '插件带的' });
  app = new App({ logger: silentLogger() });
  await registerHubs(app);
  pages = pageHost();
  app.bind({ provide }).provide.use(webuiServer, pages.service);
  // skills 的必需依赖：会话设置的替身，各会话没有自己的值
  await app.plugins.register(sessionValuesPlugin({}), {});
  await app.plugins.register(skillSource('zz-pack', { dirs: () => [{ dir: pack }] }));
  await app.plugins.register(
    skillSource('zz-user', {
      dirs: () => [{ dir: user }, ...(project ? [{ dir: proj, place: PROJECT }] : [])],
      yields: true,
      async remove(dir) {
        if (fail) throw Object.assign(new Error(`EACCES: permission denied, rmdir '${dir}'`), { code: 'EACCES' });
        rmSync(dir, { recursive: true });
      },
      async promote(dir) {
        if (fail) throw Object.assign(new Error(`EACCES: permission denied, rename '${dir}'`), { code: 'EACCES' });
        renameSync(dir, join(user, basename(dir)));
      },
    }),
  );
  await app.plugins.register(skillsPlugin, {});
  return { demo, bundled: join(pack, 'zz-bundled'), proj: join(proj, 'zz-proj'), promoted: join(user, 'zz-proj') };
}

describe('技能的设置页', () => {
  it('过登记门槛、放在设置里；表格一行一条登记，详情给属性（空的不列）与正文', async () => {
    const { demo, bundled } = await boot({ files: { 'LICENSE.txt': '许可' } });
    expect(pages.logs).toEqual([]);
    expect(toSource(pages.view('skills'))).toMatchObject({ title: '技能', placement: 'settings', icon: 'sparkles' });
    expect(toSource(await pages.data('skills', 'skills'))).toEqual([
      {
        dir: bundled,
        name: 'zz-bundled',
        description: '插件带的',
        source: 'zz-pack/skills',
        files: '脚本 0 / 引用 0 / 资源 0',
        removable: false,
        promotable: false,
      },
      {
        dir: demo,
        name: 'zz-demo',
        description: '演示技能',
        source: 'zz-user/skills',
        files: '脚本 1 / 引用 0 / 资源 1',
        removable: true,
        promotable: false,
      },
    ]);
    expect(toSource(await pages.data('skills', 'skill', { rowKey: demo }))).toEqual([
      { label: '名称', value: 'zz-demo' },
      { label: '只指它的写法', value: hashedName('zz-demo', 'zz-user/skills'), kind: 'code' },
      { label: '描述', value: '演示技能' },
      { label: '许可证', value: 'MIT' },
      { label: '来源', value: 'zz-user/skills' },
      { label: '位置', value: demo, kind: 'code' },
      { label: '脚本', value: 'run.sh' },
      { label: '附属文件', value: 'LICENSE.txt' },
    ]);
    expect(await pages.data('skills', 'body', { rowKey: demo })).toBe('# 用法\n\n照做即可\n');
    await expect(pages.data('skills', 'body', { rowKey: join(demo, 'none') })).rejects.toThrow('500');
  });

  it('删除：交给来源，成功后这一行不在、推 invalidate；技能不存在、来源没给删除的回错误，不当成功', async () => {
    const { demo, bundled } = await boot();
    const before = pages.invalidations.length;
    expect(toSource(await pages.act('skills', 'deleteSkill', { rowKey: demo }))).toEqual({
      status: 200,
      body: { message: '已删除技能 zz-demo' },
    });
    expect(existsSync(demo)).toBe(false);
    expect(pages.invalidations.slice(before)).toContainEqual({ instance: '@aalis/plugin-skills', pageKey: 'skills' });
    expect(toSource(await pages.act('skills', 'deleteSkill', { rowKey: demo }))).toEqual({
      status: 500,
      body: { error: `技能 ${demo} 不存在` },
    });
    expect(toSource(await pages.act('skills', 'deleteSkill', { rowKey: bundled }))).toEqual({
      status: 500,
      body: { error: '技能 zz-bundled 来自 zz-pack/skills，只读' },
    });
    expect(existsSync(bundled)).toBe(true);
  });

  it.each(['重读目录', '撤下目录', '撤下来源'])('删除期间%s，删除完成后设置页立即去掉这一行', async change => {
    await boot();
    const dir = tempDir('zz-skills-reload-');
    temps.push(dir);
    const target = writeSkill(dir, 'demo');
    const removal = holdStep();
    const host = app.bind({ contributions, hooks });
    let revision = 0;
    const withdraw = host.contributions.use.contribute('skills:source', {
      id: 'zz-source',
      dirs: () => (revision && change === '撤下目录' ? [] : [{ dir }]),
      get revision() {
        return revision;
      },
      async remove(path) {
        await removal.wait();
        rmSync(path, { recursive: true });
      },
    });
    const names = async () => (await pages.data<Array<{ name: string }>>('skills', 'skills')).map(row => row.name);
    await turn(host.hooks, 's');
    const pending = pages.act('skills', 'deleteSkill', { rowKey: target });
    await removal.entered;
    if (change === '撤下来源') withdraw();
    writeSkill(dir, 'another');
    revision++;
    await turn(host.hooks, 's');
    const before = await names();
    removal.release();
    expect((await pending).status).toBe(200);
    if (change === '重读目录') expect(before).toEqual(expect.arrayContaining(['another', 'demo']));
    else expect(before).not.toContain('demo');
    expect(existsSync(target)).toBe(false);
    expect(await names()).toEqual(before.filter(name => name !== 'demo'));
  });

  it('来源删不掉（抛错）：回 500 带原因，技能留在表里', async () => {
    const { demo } = await boot({ fail: true });
    const reply = await pages.act('skills', 'deleteSkill', { rowKey: demo });
    expect(reply.status).toBe(500);
    expect(toSource((reply.body as { error: string }).error)).toContain('删除技能目录失败');
    expect(await pages.data('skills', 'skills')).toHaveLength(2);
  });

  it('提升到全局：限场所、来源给了提升的行才有，交给来源、当场重读，这一行换成处处可见的；处处可见的、来源没给的回错误', async () => {
    const { demo, bundled, proj, promoted } = await boot({ project: true });
    const promotable = async () =>
      (await pages.data<Array<{ dir: string; promotable: boolean }>>('skills', 'skills')).map(row => [
        row.dir,
        row.promotable,
      ]);
    expect(await promotable()).toEqual([
      [bundled, false],
      [demo, false],
      [proj, true],
    ]);
    expect(toSource(await pages.act('skills', 'promoteSkill', { rowKey: proj }))).toEqual({
      status: 200,
      body: { message: '已把技能 zz-proj 提升到全局' },
    });
    expect(await promotable()).toEqual([
      [bundled, false],
      [demo, false],
      [promoted, false],
    ]);
    for (const [dir, name] of [
      [demo, 'zz-demo'],
      [bundled, 'zz-bundled'],
    ]) {
      expect(toSource(await pages.act('skills', 'promoteSkill', { rowKey: dir }))).toEqual({
        status: 500,
        body: { error: `技能 ${name} 不能提升：只有来自项目文件夹的技能能提升到全局` },
      });
    }
  });

  it('来源挪不动（抛错）：回 500 带原因，技能留在原处', async () => {
    const { proj } = await boot({ project: true, fail: true });
    const reply = await pages.act('skills', 'promoteSkill', { rowKey: proj });
    expect(toSource(reply)).toEqual({
      status: 500,
      body: { error: `提升技能 zz-proj 失败：EACCES: permission denied, rename '${proj}'` },
    });
    expect((await pages.data<Array<{ dir: string }>>('skills', 'skills')).map(row => row.dir)).toContain(proj);
  });

  it('来源撤掉后推 invalidate，表里不再有它的技能', async () => {
    await boot();
    const before = pages.invalidations.length;
    await app.plugins.unload('zz-pack');
    expect((await pages.data<unknown[]>('skills', 'skills')).length).toBe(1);
    expect(pages.invalidations.length).toBeGreaterThan(before);
  });
});

describe('技能的设置页按读者的语言', () => {
  const CASES = {
    en: {
      files: 'Scripts 1 / References 1 / Assets 2',
      assets: 'a.json, b.json',
      deleteFailed: (path: string) => `Failed to delete the skill directory ${path}: EACCES`,
    },
    'zh-CN': {
      files: '脚本 1 / 引用 1 / 资源 2',
      assets: 'a.json、b.json',
      deleteFailed: (path: string) => `删除技能目录失败 ${path}：EACCES`,
    },
  };

  it.each(Object.entries(CASES))('%s：附属文件一列、详情里的资源列表，来源删不掉的报错', async (language, expected) => {
    const { demo } = await boot({
      fail: true,
      files: { 'references/api.md': '', 'assets/a.json': '{}', 'assets/b.json': '{}' },
    });
    const [, row] = await pages.data<Array<{ files: string }>>('skills', 'skills');
    expect(renderIn(row.files, language)).toBe(expected.files);
    const detail = await pages.data<Array<{ value: string }>>('skills', 'skill', { rowKey: demo });
    expect(renderIn(detail.at(-1)?.value, language), '详情末项是资源').toBe(expected.assets);
    const failed = await pages.act('skills', 'deleteSkill', { rowKey: demo });
    expect(renderIn((failed.body as { error: string }).error, language)).toContain(expected.deleteFailed(demo));
  });
});
