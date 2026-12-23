import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { PromptAnchor } from '../../packages/api-agent/src/index.js';
import { hashedName } from '../../packages/api-authority/src/index.js';
import type {} from '../../packages/api-checkpoint/src/index.js'; // checkpoint:state 的键类型
import { commands } from '../../packages/api-commands/src/index.js';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { gateway } from '../../packages/api-gateway/src/index.js';
import { type HookContextMap, hooks } from '../../packages/api-hooks/src/index.js';
import { skills } from '../../packages/api-skills/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { App, definePlugin, logger, provide, services } from '../../packages/core/src/index.js';
import type { PromptAssemblyCaps } from '../../packages/plugin-agent/src/prompt-assembly.js';
import type { CommandRegistry } from '../../packages/plugin-commands/src/commands.js';
import commandsPlugin from '../../packages/plugin-commands/src/index.js';
import skillsPlugin from '../../packages/plugin-skills/src/index.js';
import type { Message } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { assemblePromptContributions } from '../fixtures/prompt-assembly.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { removeTemp, skillCommand, skillSource, tempDir, turn, writeSkill } from '../fixtures/skill-dirs.js';
import { type RequestDraft, toolRequest } from '../fixtures/tool-call.js';
import { makeToolRegistry } from '../fixtures/tool-registry.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// plugin-skills 的 agent:prompt 贡献（discovery / activation 两类块）：
//   - discovery（knowledge 槽）：技能清单，这个会话能用的技能每个一行「名称：描述」；只在会话看得见 load_skill（工具服务在、
//     会话启用的工具分组里有它）时注入
//   - activation（knowledge 槽）：加载同一技能的会话共用一份正文贡献，最后一个会话卸下时撤回。
//     插件按 view.sessionId 只为已加载该技能的会话注入正文
// 驱动面全部走公开面：技能由来源插件 zz-pack 交一个临时目录，真的工具注册表 + skills 服务 + 组装器直驱，加载经 load_skill。
// /skills 指令列出的与清单同一份：这个会话能用的技能的名称与描述，不加载。
// 已加载技能的总量上限：按会话、按这次调用的模型窗口的比例（loadedMaxRatio）限激活块合计的 token，load_skill 超了卸掉最久没用的
// 并在返回里写明，单个超了拒绝；注入时按那次调用的窗口只放最近用过、放得下的几个；/clear 与删除会话清空这个会话的记录。
// ════════════════════════════════════════════════════════════

const temps: string[] = [];
const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  removeTemp(temps);
});

/** 技能文件夹：名字即文件夹名，files 是附属文件 */
interface SeedSkill {
  /** 缺省同 name */
  folder?: string;
  name: string;
  description: string;
  body: string;
  files?: Record<string, string>;
  extra?: string;
}

interface SetupOptions {
  /** 各会话启用的工具分组（按会话与平台），缺省都只开技能的分组 */
  groups?: (sessionId: string, platform?: string) => string[];
  /** 不装工具服务 */
  noTools?: true;
  /** 各会话自己那一层的设置值（如 enabledSkills），缺省都没有 */
  values?: Record<string, Record<string, unknown>>;
  /** 交技能目录的来源插件 zz-pack 里的技能 */
  skills?: SeedSkill[];
}

async function setup(config: Record<string, unknown> = {}, opts: SetupOptions = {}) {
  const dir = tempDir('zz-skills-contribution-');
  temps.push(dir);
  for (const { folder, files, ...rest } of opts.skills ?? []) writeSkill(dir, folder ?? rest.name, rest, files);
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, services, contributions, logger, hooks });
  // 工具服务是真的注册表：会话看不看得见 load_skill 按它与各会话启用的分组判
  const groupsOf = opts.groups ?? (() => ['skills']);
  const registry = makeToolRegistry(host.logger.use, (sessionId, platform) => ({
    groups: groupsOf(sessionId, platform),
    switches: {},
  }));
  if (!opts.noTools) host.provide.use(tools, registry);
  // skills 的必需依赖：会话设置的替身
  await app.plugins.register(sessionValuesPlugin(opts.values ?? {}), {});
  await app.plugins.register(skillSource('zz-pack', { dirs: () => [{ dir }] }));
  await app.plugins.register(skillsPlugin, config);
  const service = host.services.use.get(skills);
  if (!service) throw new Error('skills 服务未注册');
  /** 组装器只要两样能力：枚举 agent:prompt 的交付、记日志 */
  const assembly: PromptAssemblyCaps = { contributions: host.contributions, logger: host.logger };
  /** 经工具注册表调一个工具（技能这几个读的 0 级、不确认，没有守卫也放行），回解析后的结果 */
  const call = async (tool: string, args: Record<string, unknown>, request: RequestDraft) =>
    JSON.parse((await registry.execute(tool, args, toolRequest(request))).content);
  /** 经 load_skill 在这个会话里加载（不给窗口：不看上限） */
  const load = (name: string, sessionId: string) => call('load_skill', { name }, { sessionId });
  /** 这个会话这一轮给模型的工具名 */
  const given = (sessionId: string, platform?: string) =>
    registry
      .getSummaries({ selection: { groups: groupsOf(sessionId, platform), switches: {} } })
      .map(summary => summary.name);
  return { app, dir, skills: service, assembly, hooks: host.hooks, call, load, given };
}

/**
 * 锚位探针插件：按给定局部 id 与锚位各交一份贡献，用相对次序钉死被测块落在哪个槽。
 * 探针的身份就是插件实例 id（全局键的前半），故排序要求直接写进插件名里。
 */
function anchorProbe(name: string, blocks: Array<{ id: string; anchor: PromptAnchor; text: string }>) {
  return definePlugin({
    name,
    uses: { contributions },
    apply({ contributions }) {
      for (const b of blocks) {
        contributions.use.contribute('agent:prompt', { id: b.id, anchor: b.anchor, build: () => b.text });
      }
    },
  });
}

/** 头部一条 system + 一条 user，便于观察 knowledge 槽落在 system 区末尾 */
function baseMessages(): Message[] {
  return [
    { role: 'system', content: 'persona' },
    { role: 'user', content: '帮我处理一下' },
  ];
}

const isDiscovery = (m: Message): boolean => String(m.metadata?.injector ?? '').endsWith('/skills-discovery');
/** 来源插件 zz-pack 交的技能的 alias：激活块的局部 id 按它取 */
const aliasOf = (name: string) => hashedName(name, 'zz-pack/skills');
const activationOf = (skillName: string) => (m: Message) =>
  String(m.metadata?.injector ?? '').endsWith(`/skills-activation:${aliasOf(skillName)}`);
/** 这个会话按 contextWindow 组装出的激活块是哪几个技能的（局部 id 去掉 alias 末尾的短 hash），没放进来只留一句说明的不算 */
async function injected(assembly: PromptAssemblyCaps, sessionId: string, contextWindow?: number) {
  const messages = baseMessages();
  await assemblePromptContributions(assembly, { messages, sessionId, contextWindow }, []);
  return messages.flatMap(m => {
    const at = String(m.metadata?.injector ?? '').indexOf('/skills-activation:');
    return at < 0 || !String(m.content).includes('Skill 已激活')
      ? []
      : [String(m.metadata?.injector).slice(at + '/skills-activation:'.length, -9)];
  });
}

const ALPHA = { name: 'alpha', description: '处理甲类任务', body: 'ALPHA-BODY' };
const BETA = { name: 'beta', description: '处理乙类任务', body: 'BETA-BODY' };

describe('plugin-skills: agent:prompt 贡献', () => {
  it('discoveryEnabled=true 且有技能：discovery 块列出技能，每个一行「名称：描述」，描述照原样', async () => {
    const { app, assembly } = await setup({}, { skills: [ALPHA, BETA] });

    // 锚位探针：identity / context 各交一份贡献，用相对次序钉死 discovery 落在
    // knowledge 槽——把源码的 anchor 改成任何别的锚位，这条次序链就会断。
    await app.plugins.register(
      anchorProbe('probe', [
        { id: 'idn', anchor: 'identity', text: 'IDN' },
        { id: 'cx', anchor: 'context', text: 'CX' },
      ]),
    );

    // 两条 system：identity 插在首条 system 之后、knowledge 插在首条非 system
    // 之前——只有一条 system 时两个落点重合，探针分不出 identity/knowledge。
    const messages: Message[] = [
      { role: 'system', content: 'persona' },
      { role: 'system', content: 'persona-补充设定' },
      { role: 'user', content: '帮我处理一下' },
    ];
    await assemblePromptContributions(assembly, { messages, sessionId: 's-1' }, []);

    const block = messages.find(isDiscovery);
    expect(block).toBeDefined();
    expect(block?.role).toBe('system');
    const content = String(block?.content ?? '');
    const lines = content.split('\n');
    expect(lines[0]).toContain('load_skill');
    expect(lines.slice(1)).toEqual(['alpha：处理甲类任务', 'beta：处理乙类任务']);
    // 渐进披露：不含 SKILL.md 正文
    expect(content).not.toContain('ALPHA-BODY');
    expect(content).not.toContain('BETA-BODY');
    // discovery 是 knowledge 槽：persona → IDN(identity) → 第二条 system →
    // discovery(knowledge) → CX(context) → 非 system
    const at = (pred: (m: Message) => boolean): number => messages.findIndex(pred);
    const chain = [
      at(m => m.content === 'persona'),
      at(m => m.content === 'IDN'),
      at(m => m.content === 'persona-补充设定'),
      at(isDiscovery),
      at(m => m.content === 'CX'),
      at(m => m.role !== 'system'),
    ];
    expect(chain).toEqual([0, 1, 2, 3, 4, 5]);
    // 未 load 任何技能 → 无激活块
    expect(messages.some(activationOf('alpha'))).toBe(false);
  });

  it('无技能：不注入 discovery 块', async () => {
    const { assembly } = await setup();
    const messages = baseMessages();
    await assemblePromptContributions(assembly, { messages, sessionId: 's-1' }, []);

    expect(messages.some(isDiscovery)).toBe(false);
    expect(messages).toHaveLength(2);
  });

  it('load_skill 后组装：激活块含 SKILL 正文，且只在该 sessionId 出现', async () => {
    const { app, assembly, load } = await setup({}, { skills: [{ ...ALPHA, body: 'ALPHA-BODY-步骤一' }] });
    expect((await load('alpha', 's-1')).ok).toBe(true);
    expect(await injected(assembly, 's-1')).toEqual(['alpha']);

    // 锚位探针：identity 给上界，context 给下界。两个探针的插件名必须把被测插件的全局键
    // （`@aalis/plugin-skills/…`）**夹在中间**——同槽内按全局键码元序排布，探针若落在
    // 被测块同侧，错标锚位后次序不变、断言恒真。'@' 的码元在数字之后、字母之前，
    // 故 context 探针取数字开头（排在插件键之前）、identity 探针取 zz-（排在之后）。
    await app.plugins.register(anchorProbe('zz-probe-identity', [{ id: 'idn', anchor: 'identity', text: 'IDN' }]));
    await app.plugins.register(anchorProbe('0-probe-context', [{ id: 'cx', anchor: 'context', text: 'CX' }]));

    const loaded = baseMessages();
    await assemblePromptContributions(assembly, { messages: loaded, sessionId: 's-1' }, []);
    const block = loaded.find(activationOf('alpha'));
    expect(block).toBeDefined();
    const content = String(block?.content ?? '');
    expect(content).toContain('Skill 已激活：alpha');
    expect(content).toContain('ALPHA-BODY-步骤一');

    // 激活块落 knowledge 槽：在 IDN(identity) 之后、CX(context) 之前
    const idnIdx = loaded.findIndex(m => String(m.content) === 'IDN');
    const cxIdx = loaded.findIndex(m => String(m.content) === 'CX');
    const actIdx = loaded.indexOf(block as Message);
    expect(idnIdx).toBeLessThan(actIdx);
    expect(actIdx, '激活块须落 knowledge 槽（identity 之后、context 之前）').toBeLessThan(cxIdx);
    // 渐进披露对称面：同一次组装里 discovery 块仍不含正文，正文只在激活块
    const discovery = loaded.find(isDiscovery);
    expect(discovery).toBeDefined();
    expect(String(discovery?.content ?? '')).not.toContain('ALPHA-BODY');

    // 另一会话：discovery 有、激活块无
    const other = baseMessages();
    await assemblePromptContributions(assembly, { messages: other, sessionId: 's-2' }, []);
    expect(other.some(isDiscovery)).toBe(true);
    expect(other.some(activationOf('alpha'))).toBe(false);
  });

  it('超过 maxListed 的不写进清单，写明还有几个、用什么查；这一轮没有 load_skill 时不写清单', async () => {
    const seeds = ['alpha', 'beta', 'gamma'].map(name => ({ ...ALPHA, name, description: `${name} 的说明` }));
    const { assembly, load, call } = await setup({ maxListed: 2 }, { skills: seeds });
    const catalog = async (tools?: string[]) => {
      const messages = baseMessages();
      await assemblePromptContributions(assembly, { messages, sessionId: 's-1', tools }, []);
      return messages.find(isDiscovery)?.content?.split('\n').slice(1);
    };
    expect(await catalog()).toEqual([
      'alpha：alpha 的说明',
      'beta：beta 的说明',
      '另有 1 个没有列出，用 list_skills 按关键词查。',
    ]);
    const found = await call('list_skills', { keyword: 'gam' }, { sessionId: 's-1' });
    expect(found.skills.map((skill: { name: string }) => skill.name)).toEqual(['gamma']);
    expect((await load('gamma', 's-1')).ok, '没列出的照样能加载').toBe(true);
    expect(await catalog(['zz_other'])).toBeUndefined();
  });

  it('未知技能名 load_skill 报不存在，且不产生激活块', async () => {
    const { assembly, load } = await setup({}, { skills: [ALPHA] });
    expect((await load('nope', 's-1')).error).toBe('skill「nope」不存在');

    const messages = baseMessages();
    await assemblePromptContributions(assembly, { messages, sessionId: 's-1' }, []);
    expect(messages.some(activationOf('nope'))).toBe(false);
    expect(messages.some(activationOf('alpha'))).toBe(false);
  });

  it('SKILL.md 里写了 triggers 的技能：用户消息里出现那个词也不加载', async () => {
    const { assembly, hooks } = await setup(
      {},
      { skills: [{ name: 'wx', description: '查询天气', body: 'WX-BODY', extra: 'triggers:\n  - 天气\n' }] },
    );
    await hooks.use.run('agent:input:before', { message: { sessionId: 's-wx', content: '今天天气怎么样' } } as never);
    expect(await injected(assembly, 's-wx')).toEqual([]);
  });

  it('激活块列出分类资源、其他附属文件与技能目录的真实路径', async () => {
    const files = {
      'scripts/run.sh': 'echo hi',
      'references/api.md': '# api',
      'assets/tpl.json': '{}',
      'LICENSE.txt': '许可',
    };
    const { assembly, load, dir } = await setup({}, { skills: [{ ...ALPHA, files }] });
    expect((await load('alpha', 's-1')).other).toEqual(['LICENSE.txt']);

    const messages = baseMessages();
    await assemblePromptContributions(assembly, { messages, sessionId: 's-1' }, []);
    const content = String(messages.find(activationOf('alpha'))?.content ?? '');
    expect(content).toContain('scripts/：run.sh（可用 exec 执行）');
    expect(content).toContain('references/：api.md');
    expect(content).toContain('assets/：tpl.json');
    expect(content).toContain('LICENSE.txt');
    expect(content, '位置给真实路径').toContain(`附属资源（位于 ${join(dir, 'alpha')}）`);
  });

  it('回合中途再 load 第二个技能：增量出现第二块，第一块不重复', async () => {
    const { assembly, load } = await setup({}, { skills: [ALPHA, BETA] });

    const messages = baseMessages();
    await load('alpha', 's-1');
    await assemblePromptContributions(assembly, { messages, sessionId: 's-1' }, []);
    expect(messages.filter(activationOf('alpha'))).toHaveLength(1);
    expect(messages.some(activationOf('beta'))).toBe(false);

    // 工具循环中途 load_skill 激活第二个技能
    await load('beta', 's-1');
    await assemblePromptContributions(assembly, { messages, sessionId: 's-1' }, []);

    expect(messages.filter(activationOf('alpha'))).toHaveLength(1);
    expect(messages.filter(activationOf('beta'))).toHaveLength(1);
    expect(messages.filter(isDiscovery)).toHaveLength(1);
    expect(String(messages.find(activationOf('beta'))?.content ?? '')).toContain('BETA-BODY');
  });

  it('名字带斜杠、百分号或下划线的技能各自注入正文', async () => {
    const { skills, assembly, load } = await setup(
      {},
      {
        skills: [
          { folder: 'slash-skill', name: 'a/b', description: '名字带斜杠', body: 'SLASH-BODY' },
          { folder: 'percent', name: 'a%2Fb', description: '名字带百分号', body: 'PERCENT-BODY' },
          { folder: 'underscore-skill', name: 'a_b', description: '名字带下划线', body: 'UNDERSCORE-BODY' },
        ],
      },
    );
    expect(
      skills
        .list()
        .map(s => s.name)
        .sort(),
    ).toEqual(['a%2Fb', 'a/b', 'a_b']);

    expect((await load('a/b', 's-1')).ok).toBe(true);
    expect((await load('a%2Fb', 's-1')).ok).toBe(true);
    expect((await load('a_b', 's-1')).ok).toBe(true);

    const messages = baseMessages();
    await assemblePromptContributions(assembly, { messages, sessionId: 's-1' }, []);
    expect(messages.find(activationOf('a%2Fb'))?.content).toContain('SLASH-BODY');
    expect(messages.find(activationOf('a%252Fb'))?.content).toContain('PERCENT-BODY');
    expect(messages.find(activationOf('a_b'))?.content).toContain('UNDERSCORE-BODY');
  });

  it('discoveryEnabled=false：不列技能清单，load_skill 加载的正文照常注入', async () => {
    const { assembly, load } = await setup({ discoveryEnabled: false }, { skills: [ALPHA] });
    expect(await load('alpha', 's-1')).toMatchObject({ ok: true, message: expect.stringContaining('已激活') });

    const messages = baseMessages();
    await assemblePromptContributions(assembly, { messages, sessionId: 's-1' }, []);
    expect(messages.some(isDiscovery)).toBe(false);
    expect(messages.find(activationOf('alpha'))?.content).toContain('ALPHA-BODY');
  });

  it('无 sessionId 组装：清单与激活块都不出（无从判定归属会话）', async () => {
    const { assembly, load } = await setup({}, { skills: [ALPHA] });
    await load('alpha', 's-1');

    const messages = baseMessages();
    await assemblePromptContributions(assembly, { messages }, []);
    expect(messages.some(isDiscovery)).toBe(false);
    expect(messages.some(activationOf('alpha'))).toBe(false);
  });

  it('清单只在这一轮给了 load_skill 时注入：会话没开技能的分组、或这一轮没有工具时不注入', async () => {
    const groups: Record<string, string[]> = { 's-on': ['skills'], 's-all': ['*'], 's-off': [] };
    const { assembly, given } = await setup(
      {},
      { skills: [ALPHA], groups: (id, platform) => (platform === 'qq' ? [] : (groups[id] ?? [])) },
    );
    const catalog = async (sessionId: string, names: string[]) => {
      const messages = baseMessages();
      await assemblePromptContributions(assembly, { messages, sessionId, tools: names }, []);
      return messages.some(isDiscovery);
    };
    for (const [sessionId, platform, shown] of [
      ['s-on', undefined, true],
      ['s-all', undefined, true],
      ['s-off', undefined, false],
      ['s-on', 'qq', false],
    ] as const)
      expect(await catalog(sessionId, given(sessionId, platform)), `${sessionId} ${platform}`).toBe(shown);
    expect(await catalog('s-on', [])).toBe(false);
  });

  it('清单按会话启用的技能过滤', async () => {
    const { assembly } = await setup({}, { skills: [ALPHA, BETA], values: { 's-2': { enabledSkills: ['beta'] } } });
    const messages = baseMessages();
    await assemblePromptContributions(assembly, { messages, sessionId: 's-2' }, []);
    expect(String(messages.find(isDiscovery)?.content).split('\n').slice(1)).toEqual(['beta：处理乙类任务']);
  });

  it('load_skill 登记成直接给模型的工具（工具多时不被折进搜索）', async () => {
    const { app } = await setup();
    const summaries = app.bind({ tools }).tools.use.getSummaries({ selection: { groups: ['*'], switches: {} } });
    expect(summaries.find(s => s.name === 'load_skill')?.direct).toBe(true);
    expect(summaries.filter(s => s.direct).map(s => s.name)).toEqual(['load_skill']);
  });

  it('交技能的来源停用后：discovery 不再列出，已激活会话的正文也消失', async () => {
    const { app, assembly, load } = await setup({}, { skills: [ALPHA] });
    await load('alpha', 's-1');
    const messages = baseMessages();
    await assemblePromptContributions(assembly, { messages, sessionId: 's-1' }, []);
    expect(messages.some(activationOf('alpha'))).toBe(true);
    await app.plugins.unload('zz-pack');

    await assemblePromptContributions(assembly, { messages, sessionId: 's-1' }, []);
    expect(messages.some(isDiscovery)).toBe(false);
    expect(messages.some(activationOf('alpha'))).toBe(false);
  });

  it('交技能的来源重载、目录还没读完时有人读注册表：来源回来后已加载的技能照常注入', async () => {
    const { app, assembly, load, skills, hooks } = await setup({}, { skills: [ALPHA] });
    await load('alpha', 's-1');
    await app.plugins.reload('zz-pack');
    // 技能页随登记变动重取、别的会话组装提示词时列技能：这一刻新来源的目录还在读
    expect(skills.list()).toEqual([]);
    await pluginsSettled(app);
    await turn(hooks, 's-1');
    expect(await injected(assembly, 's-1')).toEqual(['alpha']);
  });
});

describe('plugin-skills: 已加载技能的总量上限', () => {
  /** 正文是 size 个 x 的技能：激活块约 size / 3.5 再加十来个 token（1400 的约 420，4000 的约 1160） */
  const sized = (name: string, size: number) => ({ name, description: name, body: 'x'.repeat(size) });

  /** 窗口 10000：默认比例 0.1 时上限 1000 token，a、b、c 放得下两个，big 一个都放不下 */
  async function capSetup(config: Record<string, unknown> = {}) {
    const s = await setup(config, {
      skills: [
        { ...sized('a', 1400), files: { 'references/r.md': '参考' } },
        sized('b', 1400),
        sized('c', 1400),
        sized('big', 4000),
      ],
    });
    const call = (tool: string, args: Record<string, unknown>, sessionId = 's-1', contextWindow = 10_000) =>
      s.call(tool, args, { sessionId, contextWindow });
    const load = (name: string, sessionId = 's-1') => call('load_skill', { name }, sessionId);
    /** 这个会话按 contextWindow 组装出的激活块是哪几个技能的 */
    const shown = (sessionId: string, contextWindow?: number) => injected(s.assembly, sessionId, contextWindow);
    return { ...s, call, load, shown, loadWithoutWindow: s.load };
  }

  it('配置项：默认 0.1，可设 0.01 到 0.5', () => {
    const field = (skillsPlugin.configSchema as unknown as Record<string, Record<string, unknown>>).loadedMaxRatio;
    expect(field).toMatchObject({ type: 'number', default: 0.1, min: 0.01, max: 0.5 });
  });

  it('超了卸掉最久没用的，load_skill 的返回写明卸了哪个；注入的只剩留下的', async () => {
    const s = await capSetup();
    expect((await s.load('a')).unloaded).toBeUndefined();
    expect((await s.load('b')).unloaded).toBeUndefined();
    const data = { messages: baseMessages(), sessionId: 's-1', contextWindow: 10000 };
    await assemblePromptContributions(s.assembly, data, []);
    expect(data.messages.some(activationOf('a'))).toBe(true);
    const out = await s.load('c');
    await assemblePromptContributions(s.assembly, data, []);
    expect(data.messages.some(activationOf('a'))).toBe(false);
    expect(data.messages.filter(activationOf('c'))).toHaveLength(1);
    expect(out.ok).toBe(true);
    expect(out.unloaded).toEqual(['a']);
    expect(
      s.assembly.contributions.use.collect('agent:prompt').filter(e => e.spec.id.startsWith('skills-activation:')),
    ).toHaveLength(2);
    expect(out.message).toContain('a');
    expect(await s.shown('s-1')).toEqual(['b', 'c']);
    expect(await s.shown('s-1', 10_000)).toEqual(['b', 'c']);
  });

  it('再加载已加载的、或读它的附属文件，都算用过：卸的是另一个', async () => {
    const s = await capSetup();
    await s.load('a');
    await s.load('b');
    await s.load('a');
    expect((await s.load('c')).unloaded).toEqual(['b']);

    await s.load('a', 's-2');
    await s.load('b', 's-2');
    expect((await s.call('skill_read_file', { name: 'a', relPath: 'references/r.md' }, 's-2')).content).toBe('参考');
    expect((await s.load('c', 's-2')).unloaded).toEqual(['b']);

    // 读不成的不算用过
    await s.load('a', 's-3');
    await s.load('b', 's-3');
    expect((await s.call('skill_read_file', { name: 'a', relPath: 'references/none.md' }, 's-3')).error).toBeDefined();
    expect((await s.load('c', 's-3')).unloaded).toEqual(['a']);

    // 读这个会话没加载的技能的文件不算加载
    expect((await s.call('skill_read_file', { name: 'a', relPath: 'references/r.md' }, 's-4')).content).toBe('参考');
    expect(await s.shown('s-4')).toEqual([]);
  });

  it('合计或单个正好等于上限的放得下，差一个 token 就不行', async () => {
    const s = await capSetup({ loadedMaxRatio: 0.5 });
    // 单个超了的拒绝说明里有它的 token 数；b、c 一样大
    const refused = await s.call('load_skill', { name: 'b' }, 's-1', 100);
    const tokens = Number(/正文约 (\d+) token/.exec(refused.error)?.[1]);
    expect(tokens).toBeGreaterThan(0);
    const window = 4 * tokens; // 上限 = 2 * tokens
    await s.call('load_skill', { name: 'b' }, 's-1', window);
    expect((await s.call('load_skill', { name: 'c' }, 's-1', window)).unloaded).toBeUndefined();
    expect(await s.shown('s-1', window)).toEqual(['b', 'c']);
    expect(await s.shown('s-1', window - 2)).toEqual(['c']);
    // 单个正好等于上限的也加载得了
    expect((await s.call('load_skill', { name: 'b' }, 's-2', 2 * tokens)).ok).toBe(true);
    expect((await s.call('load_skill', { name: 'c' }, 's-3', 2 * tokens - 2)).ok).toBeUndefined();
  });

  it('单个技能就超了：拒绝加载并说明，已加载的不动', async () => {
    const s = await capSetup();
    await s.load('a');
    const out = await s.load('big');
    expect(out.ok).toBeUndefined();
    expect(out.error).toContain('references/');
    expect(await s.shown('s-1')).toEqual(['a']);
  });

  it('比例调大放得下更多', async () => {
    const s = await capSetup({ loadedMaxRatio: 0.2 });
    await s.load('a');
    await s.load('b');
    expect((await s.load('c')).unloaded).toBeUndefined();
    expect(await s.shown('s-1')).toEqual(['a', 'b', 'c']);
  });

  it('注入按那次调用的窗口：没给窗口时加载的不看上限，注入时只放最近用过、放得下的几个；没给窗口时都注入', async () => {
    const s = await capSetup();
    for (const name of ['a', 'b', 'c']) await s.loadWithoutWindow(name, 's-1');
    expect(await s.shown('s-1')).toEqual(['a', 'b', 'c']);
    expect(await s.shown('s-1', 10_000)).toEqual(['b', 'c']);
    expect(await s.shown('s-1', 5_000)).toEqual(['c']);
    expect(await s.shown('s-1', 20_000)).toEqual(['a', 'b', 'c']);
  });

  it('合计超了没放进去的：正文的位置写明这次没放、怎么要回来，她再加载一次就换成它', async () => {
    const s = await capSetup();
    const block = async (name: string) => {
      const messages = baseMessages();
      await assemblePromptContributions(s.assembly, { messages, sessionId: 's-1', contextWindow: 10_000 }, []);
      return String(messages.find(m => String(m.content).includes(`「${name}」`))?.content ?? '');
    };
    for (const name of ['a', 'b', 'c']) await s.loadWithoutWindow(name, 's-1');
    expect(await block('a')).toMatch(/「a」这次没有放进来.*合计超过.*load_skill/);
    expect(await block('a')).not.toContain('xxx');
    expect((await s.load('a')).unloaded).toEqual(['b']);
    expect(await s.shown('s-1', 10_000)).toEqual(['a', 'c']);
    expect(await block('a')).toBe('');
  });

  it('加载时没给窗口、单个就超了的（/skills 名字）：正文的位置写明放不下，别的照放', async () => {
    const s = await capSetup();
    const blocks = async (contextWindow?: number) => {
      const messages = baseMessages();
      await assemblePromptContributions(s.assembly, { messages, sessionId: 's-1', contextWindow }, []);
      return (name: string) => String(messages.find(activationOf(name))?.content ?? '');
    };
    for (const name of ['a', 'big', 'b']) await s.loadWithoutWindow(name, 's-1');
    const small = await blocks(10_000);
    expect([small('a'), small('b')]).toEqual([expect.stringContaining('xxx'), expect.stringContaining('xxx')]);
    expect(small('big')).toMatch(/「big」的正文约 \d+ token，超过.*加载不了/);
    expect(small('big')).not.toContain('xxx');
    expect((await blocks(100_000))('big')).toContain('xxx');

    // 之后她自己再加载一个：合计没超，一个都不卸，放不下的那个照旧写明；换成窗口大的模型时它照常生效
    expect(await s.load('b')).toMatchObject({ ok: true, message: expect.not.stringContaining('卸下') });
    expect((await s.load('b')).unloaded).toBeUndefined();
    const later = await blocks(10_000);
    expect([later('a'), later('b')]).toEqual([expect.stringContaining('xxx'), expect.stringContaining('xxx')]);
    expect(later('big')).toMatch(/加载不了/);
    expect((await blocks(100_000))('big')).toContain('xxx');
  });

  it('/clear 与删除会话（memory:clear，不带类型或类型含 context）清空这个会话的记录，只清摘要时不动', async () => {
    const s = await capSetup();
    const clear = (data: Omit<HookContextMap['memory:clear'], 'results'>) =>
      s.hooks.use.run('memory:clear', { ...data, results: [] }, async () => {});
    for (const id of ['s-1', 's-2', 's-3']) await s.load('a', id);
    await clear({ scope: 'session', sessionId: 's-1', types: ['summary'] });
    expect(await s.shown('s-1')).toEqual(['a']);
    await clear({ scope: 'session', sessionId: 's-1', types: ['context'] });
    expect(await s.shown('s-1')).toEqual([]);
    await clear({ scope: 'session', sessionId: 's-2' });
    expect(await s.shown('s-2')).toEqual([]);
    expect(await s.shown('s-3')).toEqual(['a']);
    await clear({ scope: 'all' });
    expect(await s.shown('s-3')).toEqual([]);
    expect(await s.shown('s-3', 10_000)).toEqual([]);
  });
});

describe('plugin-skills: /skills 指令', () => {
  /** setup 之上再装指令服务；run 在给定会话里执行一行指令，回渲染好的回复 */
  async function withCommands(opts: SetupOptions = {}) {
    const s = await setup({}, { skills: [ALPHA, BETA], ...opts });
    const host = s.app.bind({ provide, commands });
    host.provide.use(gateway, { ingressMessage: async () => {}, dispatchOutbound: async () => {} });
    await s.app.plugins.register(commandsPlugin, {});
    const registry = host.commands.use as unknown as CommandRegistry;
    const run = skillCommand(registry);
    return { ...s, run, registry };
  }

  it('列出这个会话能用的技能的名称与描述，不加载；0 级、不确认，进 /help', async () => {
    const s = await withCommands({ values: { 's-2': { enabledSkills: ['beta'] } } });
    const lines = (await s.run('/skills')).split('\n');
    expect(lines.slice(1)).toEqual(['alpha：处理甲类任务', 'beta：处理乙类任务']);
    expect((await s.run('/skills', 's-2')).split('\n').slice(1)).toEqual(['beta：处理乙类任务']);
    expect([await injected(s.assembly, 's-1'), await injected(s.assembly, 's-2')]).toEqual([[], []]);
    const command = s.registry.get('skills');
    expect([
      command?.policy,
      command?.positionalArgs.map(({ name, type, required }) => [name, type, required]),
    ]).toEqual([
      { level: 0, confirm: false },
      [
        ['name', 'string', false],
        ['message', 'raw', false],
      ],
    ]);
    // 不排队：接着走的那条按到的先后进会话
    expect(s.registry.immediate('skills', [])).toBe(true);
    expect(await s.run('/help')).toContain('/skills');
  });

  it('带名字：给这个会话加载那个技能（与 load_skill 同一份），回一句已加载', async () => {
    const s = await withCommands();
    expect(await s.run('/skills alpha')).toBe('已加载技能 alpha，她之后的回复用得上。');
    expect([await injected(s.assembly, 's-1'), await injected(s.assembly, 's-2')]).toEqual([['alpha'], []]);
  });

  it('认不出的名字（不存在、这个会话没启用、会话看不见 load_skill）：回原因并提示用 /skills 看能用的，不加载', async () => {
    const s = await withCommands({
      groups: id => (id === 's-off' ? [] : ['skills']),
      values: { 's-2': { enabledSkills: ['beta'] } },
    });
    const unknown = (name: string) => `认不出技能 ${name}：这个会话能用的技能里没有它。用 /skills 看能用的技能。`;
    expect(await s.run('/skills nosuch')).toBe(unknown('nosuch'));
    expect(await s.run('/skills alpha', 's-2')).toBe(unknown('alpha'));
    expect(await s.run('/skills alpha', 's-off')).toBe(unknown('alpha'));
    expect(await injected(s.assembly, 's-1')).toEqual([]);
  });

  it('会话看不见 load_skill 或没有启用的技能：回没有能用的技能', async () => {
    const s = await withCommands({
      groups: id => (id === 's-off' ? [] : ['skills']),
      values: { 's-none': { enabledSkills: [] } },
    });
    const none = await s.run('/skills', 's-none');
    expect(none).toContain('load_skill');
    expect(none).not.toContain('alpha');
    expect(await s.run('/skills', 's-off')).toBe(none);

    const absent = await withCommands({ noTools: true });
    expect(await absent.run('/skills')).toBe(none);
  });
});

it('最后一个会话清空时撤回正文贡献；来源撤下后加载的记录留着、不注入，清空时照样撤回', async () => {
  const s = await setup({}, { skills: [ALPHA] });
  const entries = () =>
    s.assembly.contributions.use.collect('agent:prompt').filter(e => e.spec.id.startsWith('skills-activation:'));
  await s.load('alpha', 's-1');
  const activation = entries()[0].spec;
  expect((await s.load('alpha', 's-2')).ok).toBe(true);
  expect(entries()[0].spec).toBe(activation);
  await s.hooks.use.run('memory:clear', { scope: 'session', sessionId: 's-1', results: [] }, async () => {});
  expect(entries()).toHaveLength(1);
  await s.hooks.use.run('memory:clear', { scope: 'all', results: [] }, async () => {});
  expect(entries()).toHaveLength(0);
  await s.load('alpha', 's-2');
  await s.app.plugins.unload('zz-pack');
  expect(s.skills.list()).toEqual([]);
  expect([await injected(s.assembly, 's-2'), entries().length]).toEqual([[], 1]);
  await s.hooks.use.run('memory:clear', { scope: 'session', sessionId: 's-2', results: [] }, async () => {});
  expect(entries()).toHaveLength(0);
});

it('加载着的技能作为会话状态交给检查点：写回后照那时的几个注入，没有会话用的正文贡献撤回', async () => {
  const s = await setup({}, { skills: [ALPHA, BETA] });
  const { use } = s.assembly.contributions;
  const entries = () => use.collect('agent:prompt').filter(e => e.spec.id.startsWith('skills-activation:'));
  const [{ spec }] = use.collect('checkpoint:state');
  const none = await spec.read('s-1');
  await s.load('beta', 's-1');
  await s.load('alpha', 's-1');
  const both = await spec.read('s-1');

  await spec.write('s-1', none);
  expect([await injected(s.assembly, 's-1'), entries().length]).toEqual([[], 0]);
  await spec.write('s-1', both);
  expect((await injected(s.assembly, 's-1')).toSorted()).toEqual(['alpha', 'beta']);
  expect(await spec.read('s-1'), '次序即用过的先后').toEqual(both);
  await spec.write('s-1', undefined);
  expect([await injected(s.assembly, 's-1'), entries().length]).toEqual([[], 0]);
});
