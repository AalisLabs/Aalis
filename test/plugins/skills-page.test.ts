import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { hashedName } from '../../packages/api-authority/src/index.js';
import { webuiServer } from '../../packages/api-webui/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import skillsPlugin from '../../packages/plugin-skills/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { renderIn } from '../fixtures/host-language.js';
import { registerHubs } from '../fixtures/hubs.js';
import { type PageHost, pageHost } from '../fixtures/page-host.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { removeTemp, skillSource, tempDir, writeSkill } from '../fixtures/skill-dirs.js';

// ════════════════════════════════════════════════════════════
// 技能的设置页：过登记门槛，表格列全部登记（露出的名字、说明、来源、附属文件），选中一行在详情里看属性与 SKILL.md 正文；
// 来源给了删除的行才有删除，删除交给来源，删不掉（来源抛错）与技能不存在回错误而不是当成功；登记有变推 invalidate。表格、详情与
// 动作报错按读者的语言（测试台不渲染，按语言渲染后比）。技能由来源插件交临时目录：zz-user 给删除（删本机文件夹），zz-pack 不给。
// ════════════════════════════════════════════════════════════

const temps: string[] = [];
let app: App;
let pages: PageHost;

afterEach(async () => {
  await app.stop();
  pages.dispose();
  removeTemp(temps);
});

/** zz-user 交的目录里有 zz-demo（带一个脚本，另有 files 给的附属文件）；fail 为真时它的删除抛 EACCES */
async function boot({ files = {}, fail = false }: { files?: Record<string, string>; fail?: boolean } = {}) {
  const user = tempDir('zz-skills-page-');
  const pack = tempDir('zz-skills-page-pack-');
  temps.push(user, pack);
  const demo = writeSkill(
    user,
    'zz-demo',
    { description: '演示技能', body: '# 用法\n\n照做即可', extra: 'license: MIT\n' },
    { 'scripts/run.sh': 'echo hi', ...files },
  );
  writeSkill(pack, 'zz-bundled', { description: '插件带的' });
  app = new App({ logLevel: 'error' });
  await registerHubs(app);
  pages = pageHost();
  app.bind({ provide }).provide.use(webuiServer, pages.service);
  // skills 的必需依赖：会话设置的替身，各会话没有自己的值
  await app.plugins.register(sessionValuesPlugin({}), {});
  await app.plugins.register(skillSource('zz-pack', { dirs: () => [{ dir: pack }] }));
  await app.plugins.register(
    skillSource('zz-user', {
      dirs: () => [{ dir: user }],
      yields: true,
      async remove(dir) {
        if (fail) throw Object.assign(new Error(`EACCES: permission denied, rmdir '${dir}'`), { code: 'EACCES' });
        rmSync(dir, { recursive: true });
      },
    }),
  );
  await app.plugins.register(skillsPlugin, {});
  return { demo, bundled: join(pack, 'zz-bundled') };
}

describe('技能的设置页', () => {
  it('过登记门槛、放在设置里；表格一行一条登记，详情给属性（空的不列）与正文', async () => {
    const { demo, bundled } = await boot();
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
      },
      {
        dir: demo,
        name: 'zz-demo',
        description: '演示技能',
        source: 'zz-user/skills',
        files: '脚本 1 / 引用 0 / 资源 0',
        removable: true,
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

  it('来源删不掉（抛错）：回 500 带原因，技能留在表里', async () => {
    const { demo } = await boot({ fail: true });
    const reply = await pages.act('skills', 'deleteSkill', { rowKey: demo });
    expect(reply.status).toBe(500);
    expect(toSource((reply.body as { error: string }).error)).toContain('删除技能目录失败');
    expect(await pages.data('skills', 'skills')).toHaveLength(2);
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
      deleteFailed: 'Failed to delete the skill directory',
    },
    'zh-CN': {
      files: '脚本 1 / 引用 1 / 资源 2',
      assets: 'a.json、b.json',
      deleteFailed: '删除技能目录失败',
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
    expect(renderIn((failed.body as { error: string }).error, language)).toContain(
      `${expected.deleteFailed} ${demo}: EACCES`,
    );
  });
});
