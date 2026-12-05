import { afterEach, describe, expect, it } from 'vitest';
import { hashedName } from '../../packages/api-authority/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { webuiServer } from '../../packages/api-webui/src/index.js';
import { type App, definePlugin, provide } from '../../packages/core/src/index.js';
import skillsPlugin from '../../packages/plugin-skills/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { type PageHost, pageHost } from '../fixtures/page-host.js';
import { storedRoom } from '../fixtures/rooms.js';
import { fieldsPlugin, startSettings } from '../fixtures/session-settings.js';
import { removeTemp, skillSource, tempDir, writeSkill } from '../fixtures/skill-dirs.js';

// ════════════════════════════════════════════════════════════
// 会话右侧的「技能」页：三个标签（本会话、场所、全局）各列这一层看得见的技能与「全部技能」一行，状态按这一层的 enabledSkills 生效值
// 写，原名与 alias 都认。停用在 * 下展开成全部登记的 alias 再去掉这一条，在原名下把原名换成同名其余各条的 alias；启用加上 alias。
// 「全部技能」写 * 或空表，这一层自己写了的另能恢复继承（全局是恢复默认）。本会话标签写明这个会话选的工具里没有 load_skill 时技能
// 不会列给模型。子会话只有本会话一层，按 id 留下的空记录与还没有场所记录的会话没有场所层。zz-pack 交 zz-one、zz-two，zz-user 另交
// 一个 zz-one；另一个插件声明的同名字段不算。
// ════════════════════════════════════════════════════════════

const SKILLS = '@aalis/plugin-skills';
const TOOLS = '@aalis/plugin-tools';
const PAGE = 'session-skills';
/** 只预置进会话表、没有场所记录的旧群（升级前建档的房间） */
const ROOM = 'zz-im:1:group:g1';
/** 另一个插件声明的同名会话字段，比本插件先登记 */
const DECOY = fieldsPlugin('zz-decoy', {
  enabledSkills: { type: 'multiselect', label: '同名的技能', default: [], session: { prominence: 'common' } },
});

const apps: App[] = [];
const hosts: PageHost[] = [];
const temps: string[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  for (const host of hosts.splice(0)) host.dispose();
  removeTemp(temps);
});

async function start() {
  const pack = tempDir('zz-skills-panel-pack-');
  const user = tempDir('zz-skills-panel-user-');
  temps.push(pack, user);
  writeSkill(pack, 'zz-one');
  writeSkill(pack, 'zz-two');
  writeSkill(user, 'zz-one');
  const holder: { sm?: Awaited<ReturnType<typeof startSettings>>['sm'] } = {};
  const pages = pageHost({ sessions: id => holder.sm?.getSession(id) });
  hosts.push(pages);
  let place = '';
  const started = await startSettings({
    first: [
      definePlugin({
        name: 'zz-webui',
        uses: { provide },
        apply: ({ provide }) => void provide.use(webuiServer, pages.service),
      }),
    ],
    plugins: [
      definePlugin({
        name: 'zz-place',
        uses: { sessionManager },
        apply({ sessionManager }) {
          place = `workspace:${sessionManager.use.addWorkspace('/zz-p').workspace.id}`;
        },
      }),
      skillSource('zz-pack', { dirs: () => [{ dir: pack }] }),
      skillSource('zz-user', { dirs: () => [{ dir: user }], yields: true }),
    ],
    stored: { [ROOM]: storedRoom(ROOM, '旧群') },
    fields: [DECOY.definition, toolsPlugin, skillsPlugin],
  });
  apps.push(started.app);
  const { sm, admin } = started;
  holder.sm = sm;
  const local = (await sm.createSession({ name: '本机' }, { createdFrom: 'webui', workspace: place.slice(10) })).id;
  const child = (await sm.createChildSession(local, { name: '子会话' })).id;
  const unfiled = (await sm.createSession({ name: '空记录' })).id;
  const rows = <T = Record<string, unknown>>(component: string, sessionId = local) =>
    pages.data<T[]>(PAGE, component, { sessionId }).then(toSource) as Promise<T[]>;
  const act = (action: string, body: Record<string, unknown>, sessionId = local) =>
    pages.act(PAGE, action, { sessionId, ...body });
  const own = (target: Parameters<typeof admin.rows>[0]) =>
    admin.rows(target).find(row => row.plugin === SKILLS && row.key === 'enabledSkills')?.value;
  const alias = (name: string, source: string) => hashedName(name, `${source}/skills`);
  return { ...started, pages, place, sessions: { local, child, unfiled, room: ROOM }, rows, act, own, alias };
}

type SkillRow = {
  key: string;
  name: string;
  status: { text: string; state?: string };
  canOn: boolean;
  canOff: boolean;
};

describe('会话右侧的技能页', () => {
  it('会话面板页，三个标签；「全部技能」一行在前，技能行按此刻启用的写状态', async () => {
    const { pages, rows, alias } = await start();
    expect(pages.logs).toEqual([]);
    const view = toSource(pages.view(PAGE)) as {
      placement: string;
      title: string;
      content: { tabs: Array<{ key: string }> };
    };
    expect([view.placement, view.title, view.content.tabs.map(tab => tab.key)]).toEqual([
      'session',
      '技能',
      ['session', 'place', 'global'],
    ]);
    expect((await rows<SkillRow>('skills-session')).map(r => [r.key, r.name, r.status.text])).toEqual([
      ['session:*', '全部技能', '启用'],
      [`session:${alias('zz-one', 'zz-pack')}`, 'zz-one', '启用'],
      [`session:${alias('zz-two', 'zz-pack')}`, 'zz-two', '启用'],
      [`session:${alias('zz-one', 'zz-user')}`, alias('zz-one', 'zz-user'), '启用'],
    ]);
  });

  it('在 * 下停用一条：展开成全部登记的 alias 再去掉它；启用加上 alias，已在的（另一个窗口里旧的一行）不重复写；不存在的回错误、不写', async () => {
    const { act, own, rows, sessions, alias } = await start();
    expect(toSource(await act('skillOff', { rowKey: 'session:zz-none_0000' }))).toEqual({
      status: 500,
      body: { error: '技能 zz-none_0000 不存在' },
    });
    expect(own({ sessionId: sessions.local })).toBeUndefined();
    await act('skillOff', { rowKey: `session:${alias('zz-two', 'zz-pack')}` });
    expect(own({ sessionId: sessions.local })).toEqual([alias('zz-one', 'zz-pack'), alias('zz-one', 'zz-user')]);
    expect((await rows<SkillRow>('skills-session')).map(r => [r.name, r.status.text, r.canOn, r.canOff])).toEqual([
      ['全部技能', '部分启用', true, true],
      ['zz-one', '启用', false, true],
      ['zz-two', '没启用', true, false],
      [alias('zz-one', 'zz-user'), '启用', false, true],
    ]);
    await act('skillOn', { rowKey: `session:${alias('zz-two', 'zz-pack')}` });
    await act('skillOn', { rowKey: `session:${alias('zz-two', 'zz-pack')}` });
    expect(own({ sessionId: sessions.local })).toEqual([
      alias('zz-one', 'zz-pack'),
      alias('zz-one', 'zz-user'),
      alias('zz-two', 'zz-pack'),
    ]);
  });

  it('按原名启用的写「（按名字）」；在原名下停用一条，原名换成同名其余各条的 alias', async () => {
    const { admin, rows, act, own, sessions, alias } = await start();
    await admin.update({ sessionId: sessions.local }, { plugin: SKILLS, key: 'enabledSkills', value: ['zz-one'] });
    expect((await rows<SkillRow>('skills-session')).map(r => r.status)).toEqual([
      { text: '部分启用' },
      { text: '启用（按名字）' },
      { text: '没启用', state: 'inactive' },
      { text: '启用（按名字）' },
    ]);
    await act('skillOff', { rowKey: `session:${alias('zz-one', 'zz-pack')}` });
    expect(own({ sessionId: sessions.local })).toEqual([alias('zz-one', 'zz-user')]);
    await admin.update(
      { sessionId: sessions.local },
      { plugin: SKILLS, key: 'enabledSkills', value: ['zz-one', alias('zz-one', 'zz-pack')] },
    );
    expect((await rows<SkillRow>('skills-session'))[1].status, '原名与 alias 都写了时按 alias').toEqual({
      text: '启用',
    });
  });

  it('「全部技能」：开写 *、关写空表；这一层写了的恢复继承，全局的恢复默认', async () => {
    const { act, own, rows, sessions } = await start();
    expect((await rows<{ canReset: boolean }>('skills-global'))[0].canReset, '全局没写').toBe(false);
    await act('skillOff', { rowKey: 'session:*' });
    expect(own({ sessionId: sessions.local })).toEqual([]);
    expect((await rows<{ canInherit: boolean; canOn: boolean; canOff: boolean }>('skills-session'))[0]).toMatchObject({
      canInherit: true,
      canOn: true,
      canOff: false,
    });
    await act('skillsInherit', { rowKey: 'session:*' });
    expect(own({ sessionId: sessions.local })).toBeUndefined();
    await act('skillOff', { rowKey: 'global:*' });
    expect(own({ layer: { scope: 'global' } })).toEqual([]);
    expect((await rows<{ canInherit: boolean; canReset: boolean }>('skills-global'))[0]).toMatchObject({
      canInherit: false,
      canReset: true,
    });
    await act('skillsReset', { rowKey: 'global:*' });
    expect(own({ layer: { scope: 'global' } }), '回到默认的 *').toEqual(['*']);
  });

  it('本会话选的工具里没有 load_skill 时写明技能不会列给模型；场所与全局标签不写', async () => {
    const { admin, pages, sessions } = await start();
    const note = (tab: string) => pages.data<string>(PAGE, `note-${tab}`, { sessionId: sessions.local }).then(toSource);
    expect(await note('session')).toBe('');
    await admin.update(
      { sessionId: sessions.local },
      { plugin: TOOLS, key: 'toolSwitches', value: { load_skill: 'off' } },
    );
    expect(await note('session')).toBe('这个会话选的工具里没有 load_skill：启用的技能不会列给模型，也加载不了');
  });

  it('子会话只有本会话一层；按 id 留下的空记录与还没有场所记录的会话没有场所层', async () => {
    const { rows, act, sessions } = await start();
    expect(await rows('skills-place', sessions.child)).toEqual([]);
    expect(await rows('skills-global', sessions.child)).toEqual([]);
    expect((await rows('skills-session', sessions.child)).length).toBeGreaterThan(0);
    for (const sessionId of [sessions.unfiled, sessions.room]) {
      expect(await rows('skills-place', sessionId), sessionId).toEqual([]);
      expect((await rows('skills-global', sessionId)).length, sessionId).toBeGreaterThan(0);
    }
    expect(toSource(await act('skillsInherit', { rowKey: 'place:*' }, sessions.room))).toEqual({
      status: 500,
      body: { error: '这个会话没有这一层：子会话只有本会话一层，按 id 留下的空记录与还没有场所记录的会话没有场所层' },
    });
  });

  it('本会话标签按调用者的平台算；限场所的技能在本会话与场所标签里列、全局标签不列', async () => {
    const { admin, app, rows, place } = await start();
    await admin.update(
      { layer: { scope: 'platform', platform: 'webui' } },
      { plugin: SKILLS, key: 'enabledSkills', value: ['zz-two'] },
    );
    expect((await rows<SkillRow>('skills-session')).map(r => r.status.text)).toEqual([
      '部分启用',
      '没启用',
      '启用（按名字）',
      '没启用',
    ]);
    const local = tempDir('zz-skills-panel-local-');
    temps.push(local);
    writeSkill(local, 'zz-here');
    await app.plugins.register(skillSource('zz-local', { dirs: () => [{ dir: local, place }] }));
    const names = async (component: string) => (await rows<SkillRow>(component)).map(r => r.key);
    const here = hashedName('zz-here', `zz-local/skills\u0000${place}`);
    // 目录读完才有登记
    await expect.poll(() => names('skills-session')).toContain(`session:${here}`);
    expect(await names('skills-place')).toContain(`place:${here}`);
    expect(await names('skills-global')).not.toContain(`global:${here}`);
  });

  it('设置变了、技能登记有变时推 invalidate', async () => {
    const { admin, pages, sessions, app, rows } = await start();
    const page = { instance: SKILLS, pageKey: PAGE };
    let before = pages.invalidations.length;
    await admin.update({ sessionId: sessions.local }, { plugin: SKILLS, key: 'enabledSkills', value: [] });
    expect(pages.invalidations.slice(before)).toContainEqual(page);
    before = pages.invalidations.length;
    await admin.update({ layer: { scope: 'global' } }, { plugin: SKILLS, key: 'enabledSkills', value: [] });
    expect(pages.invalidations.slice(before), '全局层在宿主配置文档里').toContainEqual(page);
    before = pages.invalidations.length;
    // 来源撤掉由注册表下一次读登记时发现（同设置里的技能页）
    await app.plugins.unload('zz-pack');
    expect(await rows('skills-session')).toHaveLength(2);
    expect(pages.invalidations.slice(before)).toContainEqual(page);
  });
});
