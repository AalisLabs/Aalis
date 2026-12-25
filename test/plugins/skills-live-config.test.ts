import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { skills } from '../../packages/api-skills/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { type App, logger, provide, services } from '../../packages/core/src/index.js';
import skillsPlugin from '../../packages/plugin-skills/src/index.js';
import type { Message } from '../../packages/schema-message/src/index.js';
import { hostedApp, registerFromDoc } from '../fixtures/app.js';
import { registerHubs } from '../fixtures/hubs.js';
import { assemblePromptContributions } from '../fixtures/prompt-assembly.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { removeTemp, skillSource, tempDir, writeSkill } from '../fixtures/skill-dirs.js';
import { toolRequest } from '../fixtures/tool-call.js';
import { makeToolRegistry } from '../fixtures/tool-registry.js';
import { editConfig } from '../helpers/edit-config.js';

// ════════════════════════════════════════════════════════════
// 技能注册表的四项配置改了当场生效，不重载插件：各会话已加载的技能还在，下一次组装提示与加载按新的；SKILL.md 的大小上限改了
// 当场重读各目录，不等文件变动。
// ════════════════════════════════════════════════════════════

const temps: string[] = [];
const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  removeTemp(temps);
});

/** 起注册表，一个来源交技能目录 dir；edit 改几项配置，断言没有重载 */
async function setup(write: (dir: string) => void) {
  const dir = tempDir('zz-skills-live-');
  temps.push(dir);
  write(dir);
  const { app, store } = hostedApp();
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, services, contributions, logger });
  const registry = makeToolRegistry(host.logger.use, () => ({ groups: ['*'], switches: {} }));
  host.provide.use(tools, registry);
  await app.plugins.register(sessionValuesPlugin({}), {});
  await app.plugins.register(skillSource('zz-pack', { dirs: () => [{ dir }] }));
  await registerFromDoc(app, store, skillsPlugin);
  await editConfig(app, skillsPlugin.name, {});
  const edit = async (patch: Record<string, unknown>) =>
    expect(await editConfig(app, skillsPlugin.name, patch), '重载了').toBe(false);
  const load = async (name: string, contextWindow?: number) =>
    JSON.parse(
      (await registry.execute('load_skill', { name }, toolRequest({ sessionId: 's-1', contextWindow }))).content,
    );
  /** 这个会话此刻组装出的提示里，技能清单列的几行与激活了的技能 */
  const prompt = async (contextWindow?: number) => {
    const messages: Message[] = [
      { role: 'system', content: '<人设>' },
      { role: 'user', content: '<话>' },
    ];
    await assemblePromptContributions(host, { messages, sessionId: 's-1', contextWindow }, []);
    const texts = messages.map(message => String(message.content));
    return {
      listed: texts
        .find(text => text.startsWith('可用的技能'))
        ?.split('\n')
        .slice(1),
      activated: texts.flatMap(text => /Skill 已激活：(\S+)/.exec(text)?.[1] ?? []),
    };
  };
  const service = host.services.use.get(skills);
  if (!service) throw new Error('skills 服务没有发布');
  return { edit, load, prompt, dir, service };
}

it('清单列几个、列不列与已加载技能的总量上限：下一次组装与加载按新的，已加载的还在', async () => {
  const { edit, load, prompt } = await setup(dir => {
    for (const name of ['a', 'b', 'c']) writeSkill(dir, name, { body: `${'x'.repeat(1000)}` });
  });
  await load('a');
  await load('b');
  expect(await prompt(10_000)).toEqual({
    listed: ['a：a 的说明', 'b：b 的说明', 'c：c 的说明'],
    activated: ['a', 'b'],
  });

  await edit({ maxListed: 1 });
  expect(await prompt(10_000)).toEqual({
    listed: ['a：a 的说明', '另有 2 个没有列出，用 list_skills 按关键词查。'],
    activated: ['a', 'b'],
  });
  await edit({ discoveryEnabled: false });
  expect(await prompt(10_000)).toEqual({ listed: undefined, activated: ['a', 'b'] });
  await edit({ discoveryEnabled: true, maxListed: 100, loadedMaxRatio: 0.01 });
  expect(await prompt(10_000)).toMatchObject({ listed: { length: 3 }, activated: [] });
  expect((await load('c', 10_000)).error).toContain('100 token（这次所用模型窗口的 0.01）');
  await edit({ loadedMaxRatio: 0.5 });
  expect(await load('c', 10_000)).toMatchObject({ ok: true });
  expect((await prompt(10_000)).activated).toEqual(['a', 'b', 'c']);
});

it('SKILL.md 的大小上限：改了当场重读各目录，文件没变也按新的收', async () => {
  const { edit, load, prompt, dir, service } = await setup(dir => {
    writeSkill(dir, 'small');
    writeSkill(dir, 'big', { body: 'x'.repeat(1000) });
  });
  const names = () => service.list().map(info => info.name);
  expect(names()).toEqual(['big', 'small']);
  await load('big');
  const initial = service.maxSkillBytes;

  await edit({ maxSkillBytes: 500 });
  expect(service.maxSkillBytes).toBe(500);
  await vi.waitFor(() => expect(names()).toEqual(['small']));
  expect((await prompt()).activated).toEqual([]);

  await edit({ maxSkillBytes: initial });
  await vi.waitFor(() => expect(names(), '改回原来的数也重读').toEqual(['big', 'small']));
  expect((await prompt()).activated, '加载过的照常回来').toEqual(['big']);

  // 之后照旧跟着文件变动读，按现在的上限
  await edit({ maxSkillBytes: 2000 });
  writeFileSync(join(dir, 'small', 'SKILL.md'), `---\nname: small\ndescription: d\n---\n\n${'x'.repeat(3000)}\n`);
  await vi.waitFor(async () => {
    await service.listFresh();
    expect(names()).toEqual(['big']);
  });
});
