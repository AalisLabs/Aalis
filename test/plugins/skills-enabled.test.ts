import { afterEach, describe, expect, it } from 'vitest';
import { hashedName } from '../../packages/api-authority/src/index.js';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { skills } from '../../packages/api-skills/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import type {} from '../../packages/api-webui/src/index.js';
import type { App, ConfigDocument } from '../../packages/core/src/index.js';
import { logger } from '../../packages/core/src/index.js';
import skillsPlugin from '../../packages/plugin-skills/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import type { Message } from '../../packages/schema-message/src/index.js';
import { registerFromDoc } from '../fixtures/app.js';
import { assemblePromptContributions } from '../fixtures/prompt-assembly.js';
import { openRoom } from '../fixtures/rooms.js';
import { ONEBOT_TYPES, startSettings } from '../fixtures/session-settings.js';
import { removeTemp, skillSource, tempDir, writeSkill } from '../fixtures/skill-dirs.js';
import { toolRequest } from '../fixtures/tool-call.js';
import { makeToolRegistry } from '../fixtures/tool-registry.js';

// ════════════════════════════════════════════════════════════
// 启用的技能是技能插件自己的按会话字段 enabledSkills：作者默认 ['*']（全部技能），空列表一个都不启用，能按平台档、平台类型档、
// 场所与会话设，只有 owner 能改；不再读人设卡。list_skills、load_skill 与技能清单都按调用所在的会话取生效值。可选项来源
// skills 列出 '*'（全部技能）与每条登记，值是只指它的写法 alias。技能由来源插件 zz-pack 交一个临时目录。
// ════════════════════════════════════════════════════════════

const SKILLS = '@aalis/plugin-skills';
const GROUP = 'onebot:10000:group:20001';
const GROUP_PLACE = 'onebot:group:20001';

const apps: App[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  removeTemp(dirs);
});

async function setup(enabledSkills?: string[]) {
  const base = tempDir('zz-skills-enabled-');
  dirs.push(base);
  for (const name of ['alpha', 'beta']) writeSkill(base, name, { description: `${name} 技能`, body: '正文' });
  const doc: Partial<ConfigDocument> = {
    plugins: { [SKILLS]: enabledSkills ? { enabledSkills } : {} },
  };
  const started = await startSettings({
    doc,
    adapters: [{ platform: 'onebot', sessionTypes: ONEBOT_TYPES }],
  });
  const { app, store, host } = started;
  apps.push(app);
  // 工具服务：真的注册表，各会话开着的工具分组按 groups（缺省全部），单个工具的开关按 switches（缺省没有）
  const groups: { enabled: string[]; switches: Record<string, 'on' | 'off'> } = { enabled: ['*'], switches: {} };
  const registry = makeToolRegistry(app.bind({ logger }).logger.use, () => ({
    groups: groups.enabled,
    switches: groups.switches,
  }));
  host.provide.use(tools, registry);
  await app.plugins.register(skillSource('zz-pack', { dirs: () => [{ dir: base }] }));
  await registerFromDoc(app, store, skillsPlugin);
  if (!host.services.use.get(skills)) throw new Error('plugin-skills 未激活');
  const call = async (name: string, args: Record<string, unknown>, sessionId: string, platform: string) =>
    JSON.parse((await registry.execute(name, args, toolRequest({ sessionId, platform }))).content);
  /** 这个会话里 list_skills 列出的技能名 */
  const listed = async (sessionId: string, platform: string) =>
    (await call('list_skills', {}, sessionId, platform)).skills.map((s: { name: string }) => s.name);
  const caps = app.bind({ contributions, logger });
  /** 按会话现在开着的分组与开关给模型的工具名 */
  const given = () =>
    registry.getSummaries({ selection: { groups: groups.enabled, switches: groups.switches } }).map(each => each.name);
  /** 这个会话这一轮组装出的技能清单 */
  const discovery = async (sessionId: string, platform: string) => {
    const messages: Message[] = [
      { role: 'system', content: '<人设>' },
      { role: 'user', content: '<提问>' },
    ];
    await assemblePromptContributions(caps, { messages, sessionId, platform, tools: given() }, []);
    return messages.find(m => String(m.metadata?.injector ?? '').endsWith('/skills-discovery'));
  };
  /** 这个会话这一轮注入了正文的技能（局部 id 是 alias，去掉末尾的短 hash） */
  const activated = async (sessionId: string, platform: string) => {
    const messages: Message[] = [
      { role: 'system', content: '<人设>' },
      { role: 'user', content: '<提问>' },
    ];
    await assemblePromptContributions(caps, { messages, sessionId, platform }, []);
    return messages.flatMap(
      m =>
        String(m.metadata?.injector ?? '')
          .match(/\/skills-activation:(.+)_[0-9a-f]{8}$/)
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

  it('可选项来源 skills：先是「全部技能」，再是每条登记，值是 alias，说明取技能的 description 与来源', async () => {
    const { caps } = await setup();
    const source = caps.contributions.use.collect('webui:options').find(({ spec }) => spec.id === 'skills');
    if (!source) throw new Error('没有来源 skills');
    expect(toSource(await source.spec.list())).toEqual([
      { value: '*', label: '全部技能' },
      ...['alpha', 'beta'].map(name => ({
        value: hashedName(name, 'zz-pack/skills'),
        label: name,
        description: `${name} 技能（来源：zz-pack/skills）`,
      })),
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

  it('关闭 load_skill 时提示里不列清单，list_skills 仍列启用项，单独开启后提示照列', async () => {
    const { sm, discovery, groups, listed } = await setup();
    const web = await sm.createSession({}, { createdFrom: 'webui' });
    groups.switches = { load_skill: 'off' };
    expect([await discovery(web.id, 'webui'), await listed(web.id, 'webui')]).toEqual([undefined, ['alpha', 'beta']]);
    groups.enabled = [];
    groups.switches = { load_skill: 'on' };
    expect(String((await discovery(web.id, 'webui'))?.content)).toContain('alpha：alpha 技能');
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
