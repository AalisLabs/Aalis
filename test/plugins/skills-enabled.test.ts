import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { contributions } from '../../packages/api-contributions/src/index.js';
import type { ConfigDocument } from '../../packages/api-host-config/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import type {} from '../../packages/api-webui/src/index.js';
import type { App } from '../../packages/core/src/index.js';
import { logger } from '../../packages/core/src/index.js';
import { assemblePromptContributions } from '../../packages/plugin-agent/src/prompt-assembly.js';
import skillsPlugin, { skills } from '../../packages/plugin-skills/src/index.js';
import storageLocal from '../../packages/plugin-storage-local/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import type { Message } from '../../packages/schema-message/src/index.js';
import { registerFromDoc } from '../fixtures/app.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { openRoom } from '../fixtures/rooms.js';
import { ONEBOT_TYPES, startSettings } from '../fixtures/session-settings.js';
import { toolRequest } from '../fixtures/tool-call.js';
import { makeToolRegistry } from '../fixtures/tool-registry.js';

// ════════════════════════════════════════════════════════════
// 启用的技能是技能插件自己的按会话字段 enabledSkills：作者默认 ['*']（全部技能），空列表一个都不启用，能按平台档、平台类型档、
// 场所与会话设，只有 owner 能改；不再读人设卡。list_skills、load_skill 与技能清单都按调用所在的会话取生效值。可选项来源
// skills 列出 '*'（全部技能）与各技能。
// ════════════════════════════════════════════════════════════

const SKILLS = '@aalis/plugin-skills';
const GROUP = 'onebot:10000:group:20001';
const GROUP_PLACE = 'onebot:group:20001';

const apps: App[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function setup(enabledSkills?: string[]) {
  const base = mkdtempSync(join(tmpdir(), 'zz-skills-enabled-'));
  dirs.push(base);
  for (const name of ['alpha', 'beta']) {
    mkdirSync(join(base, 'self', 'skills', name), { recursive: true });
    writeFileSync(
      join(base, 'self', 'skills', name, 'SKILL.md'),
      `---\nname: ${name}\ndescription: ${name} 技能\n---\n正文\n`,
    );
  }
  const doc: Partial<ConfigDocument> = {
    plugins: { [SKILLS]: enabledSkills ? { enabledSkills } : {} },
  };
  const started = await startSettings({
    doc,
    adapters: [{ platform: 'onebot', sessionTypes: ONEBOT_TYPES }],
  });
  const { app, store, host } = started;
  apps.push(app);
  provideHostPaths(app, base);
  // 工具服务：真的注册表，各会话开着的工具分组按 groups（缺省全部）
  const groups = { enabled: ['*'] };
  const registry = makeToolRegistry(app.bind({ logger }).logger.use, () => groups.enabled);
  host.provide.use(tools, registry);
  await registerFromDoc(app, store, storageLocal);
  await registerFromDoc(app, store, skillsPlugin);
  const service = host.services.use.get(skills);
  if (!service) throw new Error('plugin-skills 未激活');
  await service.rescan();
  const call = async (name: string, args: Record<string, unknown>, sessionId: string, platform: string) =>
    JSON.parse((await registry.execute(name, args, toolRequest({ sessionId, platform }))).content);
  /** 这个会话里 list_skills 列出的技能名 */
  const listed = async (sessionId: string, platform: string) =>
    (await call('list_skills', {}, sessionId, platform)).skills.map((s: { name: string }) => s.name);
  const caps = app.bind({ contributions, logger });
  /** 这个会话这一轮组装出的技能清单 */
  const discovery = async (sessionId: string, platform: string) => {
    const messages: Message[] = [
      { role: 'system', content: '<人设>' },
      { role: 'user', content: '<提问>' },
    ];
    await assemblePromptContributions(caps, { messages, sessionId, platform }, []);
    return messages.find(m => String(m.metadata?.injector ?? '').endsWith('/skills-discovery'));
  };
  /** 这个会话这一轮注入了正文的技能 */
  const activated = async (sessionId: string, platform: string) => {
    const messages: Message[] = [
      { role: 'system', content: '<人设>' },
      { role: 'user', content: '<提问>' },
    ];
    await assemblePromptContributions(caps, { messages, sessionId, platform }, []);
    return messages.flatMap(
      m =>
        String(m.metadata?.injector ?? '')
          .match(/\/skills-activation:(.+)$/)
          ?.slice(1) ?? [],
    );
  };
  return { ...started, call, listed, discovery, activated, groups, caps };
}

describe('启用的技能字段', () => {
  it('写在技能插件的 configSchema 上：多选、可自填、可选项来源 skills、作者默认全部、各种会话都适用、只有 owner 能改', () => {
    const field = (skillsPlugin.configSchema as unknown as Record<string, Record<string, unknown>>).enabledSkills;
    expect(field).toMatchObject({
      type: 'multiselect',
      dynamicOptions: 'skills',
      allowCustom: true,
      default: ['*'],
      session: { prominence: 'advanced' },
    });
    const session = field.session as { appliesTo?: unknown; minLevel?: number; unset?: unknown };
    expect([session.appliesTo, session.minLevel, session.unset]).toEqual([undefined, undefined, undefined]);
  });

  it('可选项来源 skills：先是「全部技能」，再是各技能，说明取技能的 description', async () => {
    const { caps } = await setup();
    const source = caps.contributions.use.collect('webui:options').find(({ spec }) => spec.id === 'skills');
    if (!source) throw new Error('没有来源 skills');
    expect(toSource(await source.spec.list())).toEqual([
      { value: '*', label: '全部技能' },
      { value: 'alpha', label: 'alpha', description: 'alpha 技能' },
      { value: 'beta', label: 'beta', description: 'beta 技能' },
    ]);
  });
});

describe('按会话过滤技能', () => {
  it("作者默认 ['*']：全部技能都列出、都能加载", async () => {
    const { sm, listed, call } = await setup();
    const web = await sm.createSession({}, { createdFrom: 'webui' });
    expect(await listed(web.id, 'webui')).toEqual(['alpha', 'beta']);
    expect((await call('load_skill', { name: 'beta' }, web.id, 'webui')).ok).toBe(true);
  });

  it('空列表：一个都不启用，list_skills 为空、load_skill 拒绝，没有技能清单', async () => {
    const { sm, listed, call, discovery } = await setup([]);
    const web = await sm.createSession({}, { createdFrom: 'webui' });
    expect(await listed(web.id, 'webui')).toEqual([]);
    expect((await call('load_skill', { name: 'alpha' }, web.id, 'webui')).error).toBe(
      'skill "alpha" 不在这个会话启用的技能里',
    );
    expect(await discovery(web.id, 'webui')).toBeUndefined();
  });

  it('按群设能生效：群的场所只启用 alpha，群里只列 alpha、加载不了 beta，清单里只有 alpha；别的会话照常全部', async () => {
    const { sm, admin, listed, call, discovery } = await setup();
    const group = await openRoom(sm, GROUP, '群');
    await admin.update(
      { layer: { scope: 'place', key: GROUP_PLACE } },
      { plugin: SKILLS, key: 'enabledSkills', value: ['alpha'] },
    );
    const web = await sm.createSession({}, { createdFrom: 'webui' });

    expect(await listed(group, 'onebot')).toEqual(['alpha']);
    expect((await call('load_skill', { name: 'beta' }, group, 'onebot')).error).toBe(
      'skill "beta" 不在这个会话启用的技能里',
    );
    expect(
      String((await discovery(group, 'onebot'))?.content)
        .split('\n')
        .slice(1),
    ).toEqual(['alpha：alpha 技能']);
    expect(await listed(web.id, 'webui')).toEqual(['alpha', 'beta']);
  });

  it('加载过的技能停用了、或会话关了技能的工具分组，正文不再注入；停用期间再加载别的不卸它，再启用、再打开时照常注入', async () => {
    const { sm, admin, call, activated, groups } = await setup();
    const group = await openRoom(sm, GROUP, '群');
    for (const name of ['alpha', 'beta']) expect((await call('load_skill', { name }, group, 'onebot')).ok).toBe(true);
    expect(await activated(group, 'onebot')).toEqual(['alpha', 'beta']);

    const only = async (value: string[]) =>
      admin.update({ layer: { scope: 'place', key: GROUP_PLACE } }, { plugin: SKILLS, key: 'enabledSkills', value });
    await only(['alpha']);
    expect(await activated(group, 'onebot')).toEqual(['alpha']);
    const again = await call('load_skill', { name: 'alpha' }, group, 'onebot');
    expect([again.ok, again.unloaded]).toEqual([true, undefined]);
    groups.enabled = [];
    expect(await activated(group, 'onebot')).toEqual([]);
    groups.enabled = ['*'];
    await only(['*']);
    expect(await activated(group, 'onebot')).toEqual(['alpha', 'beta']);
  });

  it('会话没有出生平台时按这次调用的入口平台取平台档：清单与 list_skills 都按它', async () => {
    const { sm, admin, listed, discovery } = await setup();
    await admin.update(
      { layer: { scope: 'platform', platform: 'onebot' } },
      { plugin: SKILLS, key: 'enabledSkills', value: ['alpha'] },
    );
    const bare = await sm.createSession({}, { createdFrom: 'webui' });
    const catalog = async (platform: string) =>
      String((await discovery(bare.id, platform))?.content)
        .split('\n')
        .slice(1);
    expect([await listed(bare.id, 'onebot'), await catalog('onebot')]).toEqual([['alpha'], ['alpha：alpha 技能']]);
    expect(await catalog('webui')).toEqual(['alpha：alpha 技能', 'beta：beta 技能']);
  });
});
