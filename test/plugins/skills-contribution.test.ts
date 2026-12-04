import { describe, expect, it } from 'vitest';
import type { PromptAnchor } from '../../packages/api-agent/src/index.js';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { type HookContextMap, hooks } from '../../packages/api-hooks/src/index.js';
import {
  type StorageEntry,
  type StorageService,
  type StorageStat,
  storage,
} from '../../packages/api-storage/src/index.js';
import { type RegisteredTool, tools } from '../../packages/api-tools/src/index.js';
import { App, definePlugin, logger, provide, services } from '../../packages/core/src/index.js';
import {
  assemblePromptContributions,
  type PromptAssemblyCaps,
} from '../../packages/plugin-agent/src/prompt-assembly.js';
import skillsPlugin, { skills } from '../../packages/plugin-skills/src/index.js';
import type { Message } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { toolContext } from '../fixtures/tool-call.js';

// ════════════════════════════════════════════════════════════
// plugin-skills 的 agent:prompt 贡献（discovery / activation 两类块）：
//   - discovery（knowledge 槽）：一行静态路标（不列技能名，具体技能靠 list_skills 检索）
//   - activation（knowledge 槽）：每个被激活过的技能一份，按 view.sessionId
//     判断本会话是否已 load_skill —— 未 load 的会话不应看到正文
// 驱动面全部走公开面：宿主提供假 storage + skills 服务 + 组装器直驱。
// 已加载技能的总量上限：按会话、按这次调用的模型窗口的比例（loadedMaxRatio）限激活块合计的 token，load_skill 超了卸掉最久没用的
// 并在返回里写明，单个超了拒绝；注入时按那次调用的窗口只放最近用过、放得下的几个；/clear 与删除会话清空这个会话的记录。
// ════════════════════════════════════════════════════════════

/** 固定时间戳：storage stat/entry 的 mtime 不参与断言，但保持确定性 */
const FIXED_TIME = '2026-01-01T00:00:00.000Z';

interface MemoryStorage extends StorageService {
  /** 直接塞文件（模拟外部往 skills 目录放技能，供 rescan 发现） */
  seed(uri: string, content: string): void;
}

/**
 * 最小内存 storage：只实现 skills 用到的 list / stat / readFile / writeFile /
 * delete / resolveLocalPath，单根 `self`（技能目录是存储的内容目录 self:/skills/）。不落真实文件系统，
 * 真实路径是 `/mem` 加上地址里的路径。
 */
function createMemoryStorage(): MemoryStorage {
  const files = new Map<string, string>();
  const byteLen = (s: string): number => new TextEncoder().encode(s).length;
  const dirPrefix = (uri: string): string => (uri.endsWith('/') ? uri : `${uri}/`);
  const pathOf = (uri: string): string => uri.slice(uri.indexOf(':/') + 1);
  const nameOf = (uri: string): string => uri.slice(uri.lastIndexOf('/') + 1);
  const statOf = (uri: string, isDirectory: boolean, size: number): StorageStat => ({
    name: nameOf(uri),
    path: pathOf(uri),
    uri,
    isDirectory,
    size,
    mtime: FIXED_TIME,
    birthtime: FIXED_TIME,
    ext: '',
  });

  return {
    seed(uri, content) {
      files.set(uri, content);
    },
    async list(uri) {
      const prefix = dirPrefix(uri);
      const seen = new Map<string, StorageEntry>();
      for (const [key, content] of files) {
        if (!key.startsWith(prefix)) continue;
        const rest = key.slice(prefix.length);
        const slash = rest.indexOf('/');
        const childName = slash < 0 ? rest : rest.slice(0, slash);
        if (seen.has(childName)) continue;
        const childUri = prefix + childName;
        seen.set(childName, {
          name: childName,
          path: pathOf(childUri),
          uri: childUri,
          isDirectory: slash >= 0,
          size: slash >= 0 ? 0 : byteLen(content),
          mtime: FIXED_TIME,
          ext: '',
        });
      }
      // 与真实实现一致：不存在的目录抛错（safeListFiles / rescan 各自吞掉）
      if (seen.size === 0) throw new Error(`ENOENT: ${uri}`);
      return { path: pathOf(uri), entries: [...seen.values()] };
    },
    async stat(uri) {
      const content = files.get(uri);
      if (content !== undefined) return statOf(uri, false, byteLen(content));
      const prefix = dirPrefix(uri);
      for (const key of files.keys()) {
        if (key.startsWith(prefix)) return statOf(uri, true, 0);
      }
      throw new Error(`ENOENT: ${uri}`);
    },
    async resolveLocalPath(uri) {
      return `/mem${pathOf(uri)}`;
    },
    async readFile(uri, encoding) {
      const content = files.get(uri);
      if (content === undefined) throw new Error(`ENOENT: ${uri}`);
      return encoding ? content : (new TextEncoder().encode(content) as unknown as Buffer);
    },
    async writeFile(uri, data) {
      files.set(uri, typeof data === 'string' ? data : new TextDecoder().decode(data));
    },
    async delete(uri) {
      files.delete(uri);
      const prefix = dirPrefix(uri);
      for (const key of [...files.keys()]) {
        if (key.startsWith(prefix)) files.delete(key);
      }
    },
    async rename() {
      throw new Error('未实现');
    },
    async move() {
      throw new Error('未实现');
    },
    async mkdir() {
      throw new Error('未实现');
    },
    async createReadStream() {
      throw new Error('未实现');
    },
    watch: () => () => undefined,
  };
}

async function setup(config: Record<string, unknown> = {}) {
  const app = new App({ logLevel: 'error' });
  await registerHubs(app);
  const host = app.bind({ provide, services, contributions, logger, hooks });
  const store = createMemoryStorage();
  host.provide.use(storage, store);
  // skills 的必需依赖：会话设置的替身，各会话没有自己的值
  await app.plugins.register(sessionValuesPlugin({}), {});
  await app.plugins.register(skillsPlugin, config);
  const service = host.services.use.get(skills);
  if (!service) throw new Error('skills 服务未注册');
  /** 组装器只要两样能力：枚举 agent:prompt 的交付、记日志 */
  const assembly: PromptAssemblyCaps = { contributions: host.contributions, logger: host.logger };
  return { app, store, skills: service, assembly, hooks: host.hooks };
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
const activationOf = (skillName: string) => (m: Message) =>
  String(m.metadata?.injector ?? '').endsWith(`/skills-activation:${skillName}`);

describe('plugin-skills: agent:prompt 贡献', () => {
  it('discoveryEnabled=true 且有技能：discovery 块是静态路标，不列技能名', async () => {
    const { app, skills, assembly } = await setup();
    await skills.createSkill({ name: 'alpha', description: '处理甲类任务', body: 'ALPHA-BODY' });
    await skills.createSkill({ name: 'beta', description: '处理乙类任务', body: 'BETA-BODY' });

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
    expect(content).toContain('技能库');
    expect(content).toContain('list_skills');
    expect(content).toContain('load_skill');
    // 路标是常量文本：不随技能增删变化（前缀缓存友好），具体技能靠 list_skills 检索
    expect(content).not.toContain('alpha');
    expect(content).not.toContain('beta');
    expect(content).not.toContain('共 2');
    // 渐进披露：更不含 SKILL.md 正文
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

  it('rescan 发现外部放入的技能后，discovery 路标才出现', async () => {
    const { store, skills, assembly } = await setup();
    const messages = baseMessages();
    await assemblePromptContributions(assembly, { messages, sessionId: 's-1' }, []);
    expect(messages.some(isDiscovery)).toBe(false);

    store.seed('self:/skills/gamma/SKILL.md', '---\nname: gamma\ndescription: 外部放入的技能\n---\n\nGAMMA-BODY\n');
    await skills.rescan();
    expect(skills.listSkills().map(s => s.name)).toEqual(['gamma']);

    await assemblePromptContributions(assembly, { messages, sessionId: 's-1' }, []);
    const content = String(messages.find(isDiscovery)?.content ?? '');
    expect(content).toContain('list_skills');
    expect(content).not.toContain('gamma');
  });

  it('loadSkillForSession 后组装：激活块含 SKILL 正文，且只在该 sessionId 出现', async () => {
    const { app, skills, assembly } = await setup();
    await skills.createSkill({ name: 'alpha', description: '处理甲类任务', body: 'ALPHA-BODY-步骤一' });
    expect(skills.loadSkillForSession('s-1', 'alpha')).toBe(true);
    expect(skills.getLoadedSkills('s-1')).toEqual(['alpha']);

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
    expect(content).toContain('Skill 已激活: alpha');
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

  it('未知技能名 loadSkillForSession 返回 false，且不产生激活块', async () => {
    const { skills, assembly } = await setup();
    await skills.createSkill({ name: 'alpha', description: '处理甲类任务', body: 'ALPHA-BODY' });
    expect(skills.loadSkillForSession('s-1', 'nope')).toBe(false);

    const messages = baseMessages();
    await assemblePromptContributions(assembly, { messages, sessionId: 's-1' }, []);
    expect(messages.some(activationOf('nope'))).toBe(false);
    expect(messages.some(activationOf('alpha'))).toBe(false);
  });

  it('SKILL.md 里写了 triggers 的技能：用户消息里出现那个词也不加载', async () => {
    const { store, skills, assembly, hooks } = await setup();
    store.seed(
      'self:/skills/wx/SKILL.md',
      '---\nname: wx\ndescription: 查询天气\ntriggers:\n  - 天气\n---\n\nWX-BODY\n',
    );
    await skills.rescan();
    await hooks.use.run('agent:input:before', { message: { sessionId: 's-wx', content: '今天天气怎么样' } } as never);
    expect(skills.getLoadedSkills('s-wx')).toEqual([]);

    const messages = baseMessages();
    await assemblePromptContributions(assembly, { messages, sessionId: 's-wx' }, []);
    expect(messages.some(activationOf('wx'))).toBe(false);
  });

  it('激活块附带 scripts/references/assets 资源清单与技能目录的真实路径', async () => {
    const { skills, assembly } = await setup();
    await skills.createSkill({
      name: 'alpha',
      description: '处理甲类任务',
      body: 'ALPHA-BODY',
      files: [
        { relPath: 'scripts/run.sh', content: 'echo hi' },
        { relPath: 'references/api.md', content: '# api' },
        { relPath: 'assets/tpl.json', content: '{}' },
      ],
    });
    skills.loadSkillForSession('s-1', 'alpha');

    const messages = baseMessages();
    await assemblePromptContributions(assembly, { messages, sessionId: 's-1' }, []);
    const content = String(messages.find(activationOf('alpha'))?.content ?? '');
    expect(content).toContain('scripts/: run.sh（可用 exec 执行）');
    expect(content).toContain('references/: api.md');
    expect(content).toContain('assets/: tpl.json');
    expect(content, '位置给真实路径').toContain('附属资源（位于 /mem/skills/alpha）');
  });

  it('回合中途再 load 第二个技能：增量出现第二块，第一块不重复', async () => {
    const { skills, assembly } = await setup();
    await skills.createSkill({ name: 'alpha', description: '甲', body: 'ALPHA-BODY' });
    await skills.createSkill({ name: 'beta', description: '乙', body: 'BETA-BODY' });

    const messages = baseMessages();
    skills.loadSkillForSession('s-1', 'alpha');
    await assemblePromptContributions(assembly, { messages, sessionId: 's-1' }, []);
    expect(messages.filter(activationOf('alpha'))).toHaveLength(1);
    expect(messages.some(activationOf('beta'))).toBe(false);

    // 模拟工具循环中途 load_skill 激活第二个技能
    skills.loadSkillForSession('s-1', 'beta');
    await assemblePromptContributions(assembly, { messages, sessionId: 's-1' }, []);

    expect(messages.filter(activationOf('alpha'))).toHaveLength(1);
    expect(messages.filter(activationOf('beta'))).toHaveLength(1);
    expect(messages.filter(isDiscovery)).toHaveLength(1);
    expect(String(messages.find(activationOf('beta'))?.content ?? '')).toContain('BETA-BODY');
  });

  it("技能名同形碰撞（'a/b' 归一撞 'a_b'）：守卫保先占者，后者不注入且不抛错", async () => {
    const { store, skills, assembly } = await setup();
    // 必须 seed 两个不同目录：createSkill 会把 'a/b' 与 'a_b' sanitize 成同一
    // 文件夹名先撞目录，隔离不出贡献键碰撞本身
    store.seed('self:/skills/slash-skill/SKILL.md', '---\nname: a/b\ndescription: 名字带斜杠\n---\n\nSLASH-BODY\n');
    store.seed(
      'self:/skills/underscore-skill/SKILL.md',
      '---\nname: a_b\ndescription: 名字带下划线\n---\n\nUNDERSCORE-BODY\n',
    );
    await skills.rescan();
    expect(
      skills
        .listSkills()
        .map(s => s.name)
        .sort(),
    ).toEqual(['a/b', 'a_b']);

    // 依次激活：'a/b' 归一为 'a_b' 后与真实 'a_b' 撞同一贡献键，守卫不抛错
    expect(skills.loadSkillForSession('s-1', 'a/b')).toBe(true);
    expect(skills.loadSkillForSession('s-1', 'a_b')).toBe(true);

    const messages = baseMessages();
    await assemblePromptContributions(assembly, { messages, sessionId: 's-1' }, []);
    // 先占者（'a/b'）的正文注入；后者（'a_b'）的激活块不出现——撞键只物化一份
    const blocks = messages.filter(activationOf('a_b'));
    expect(blocks).toHaveLength(1);
    expect(String(blocks[0]?.content ?? '')).toContain('SLASH-BODY');
    expect(messages.map(m => String(m.content)).join('\n')).not.toContain('UNDERSCORE-BODY');
  });

  it('discoveryEnabled=false：discovery 与激活块都不注入', async () => {
    const { skills, assembly } = await setup({ discoveryEnabled: false });
    await skills.createSkill({ name: 'alpha', description: '甲', body: 'ALPHA-BODY' });
    expect(skills.loadSkillForSession('s-1', 'alpha')).toBe(true);

    const messages = baseMessages();
    await assemblePromptContributions(assembly, { messages, sessionId: 's-1' }, []);

    expect(messages.some(isDiscovery)).toBe(false);
    expect(messages.some(activationOf('alpha'))).toBe(false);
    expect(messages).toHaveLength(2);
  });

  it('无 sessionId 组装：只出 discovery，激活块不出（无从判定归属会话）', async () => {
    const { skills, assembly } = await setup();
    await skills.createSkill({ name: 'alpha', description: '甲', body: 'ALPHA-BODY' });
    skills.loadSkillForSession('s-1', 'alpha');

    const messages = baseMessages();
    await assemblePromptContributions(assembly, { messages }, []);
    expect(messages.some(isDiscovery)).toBe(true);
    expect(messages.some(activationOf('alpha'))).toBe(false);
  });

  it('deleteSkill 后：discovery 不再列出，已激活会话的正文也消失', async () => {
    const { skills, assembly } = await setup();
    await skills.createSkill({ name: 'alpha', description: '甲', body: 'ALPHA-BODY' });
    skills.loadSkillForSession('s-1', 'alpha');
    expect(await skills.deleteSkill('alpha')).toBe(true);

    const messages = baseMessages();
    await assemblePromptContributions(assembly, { messages, sessionId: 's-1' }, []);
    expect(messages.some(isDiscovery)).toBe(false);
    expect(messages.some(activationOf('alpha'))).toBe(false);
    expect(skills.getLoadedSkills('s-1')).toEqual([]);
  });
});

describe('plugin-skills: 已加载技能的总量上限', () => {
  /** 正文是 size 个 x 的技能：激活块约 size / 3.5 再加十来个 token（1400 的约 420，4000 的约 1160） */
  const seedSkill = (store: MemoryStorage, name: string, size: number) =>
    store.seed(
      `self:/skills/${name}/SKILL.md`,
      `---\nname: ${name}\ndescription: ${name}\n---\n\n${'x'.repeat(size)}\n`,
    );

  /** 窗口 10000：默认比例 0.1 时上限 1000 token，a、b、c 放得下两个，big 一个都放不下 */
  async function capSetup(config: Record<string, unknown> = {}) {
    const s = await setup(config);
    const handlers = new Map<string, RegisteredTool['handler']>();
    s.app.bind({ provide }).provide.use(tools, {
      register(tool: RegisteredTool) {
        handlers.set(tool.definition.function.name, tool.handler);
        return () => {};
      },
      registerGroup: () => () => {},
    } as never);
    for (const name of ['a', 'b', 'c']) seedSkill(s.store, name, 1400);
    seedSkill(s.store, 'big', 4000);
    s.store.seed('self:/skills/a/references/r.md', '参考');
    await s.skills.rescan();
    const call = async (tool: string, args: Record<string, unknown>, sessionId = 's-1', contextWindow = 10_000) => {
      const handler = handlers.get(tool);
      if (!handler) throw new Error(`${tool} 没有登记`);
      return JSON.parse(String(await handler(args, toolContext({ sessionId, contextWindow }))));
    };
    const load = (name: string, sessionId = 's-1') => call('load_skill', { name }, sessionId);
    /** 这个会话按 contextWindow 组装出的激活块是哪几个技能的 */
    const injected = async (sessionId: string, contextWindow?: number) => {
      const messages = baseMessages();
      await assemblePromptContributions(s.assembly, { messages, sessionId, contextWindow }, []);
      return messages.flatMap(m => {
        const at = String(m.metadata?.injector ?? '').indexOf('/skills-activation:');
        return at < 0 ? [] : [String(m.metadata?.injector).slice(at + '/skills-activation:'.length)];
      });
    };
    return { ...s, call, load, injected };
  }

  it('配置项：默认 0.1，可设 0.01 到 0.5', () => {
    const field = (skillsPlugin.configSchema as unknown as Record<string, Record<string, unknown>>).loadedMaxRatio;
    expect(field).toMatchObject({ type: 'number', default: 0.1, min: 0.01, max: 0.5 });
  });

  it('超了卸掉最久没用的，load_skill 的返回写明卸了哪个；注入的只剩留下的', async () => {
    const s = await capSetup();
    expect((await s.load('a')).unloaded).toBeUndefined();
    expect((await s.load('b')).unloaded).toBeUndefined();
    const out = await s.load('c');
    expect(out.ok).toBe(true);
    expect(out.unloaded).toEqual(['a']);
    expect(out.message).toContain('a');
    expect(s.skills.getLoadedSkills('s-1')).toEqual(['b', 'c']);
    expect(await s.injected('s-1', 10_000)).toEqual(['b', 'c']);
  });

  it('再加载已加载的、或读它的附属文件，都算用过：卸的是另一个', async () => {
    const s = await capSetup();
    await s.load('a');
    await s.load('b');
    await s.load('a');
    expect((await s.load('c')).unloaded).toEqual(['b']);

    await s.load('a', 's-2');
    await s.load('b', 's-2');
    expect((await s.call('skill_read_file', { skill: 'a', relPath: 'references/r.md' }, 's-2')).content).toBe('参考');
    expect((await s.load('c', 's-2')).unloaded).toEqual(['b']);

    // 读不成的不算用过
    await s.load('a', 's-3');
    await s.load('b', 's-3');
    expect((await s.call('skill_read_file', { skill: 'a', relPath: 'references/none.md' }, 's-3')).error).toBeDefined();
    expect((await s.load('c', 's-3')).unloaded).toEqual(['a']);

    // 读这个会话没加载的技能的文件不算加载
    expect((await s.call('skill_read_file', { skill: 'a', relPath: 'references/r.md' }, 's-4')).content).toBe('参考');
    expect(s.skills.getLoadedSkills('s-4')).toEqual([]);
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
    expect(await s.injected('s-1', window)).toEqual(['b', 'c']);
    expect(await s.injected('s-1', window - 2)).toEqual(['c']);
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
    expect(s.skills.getLoadedSkills('s-1')).toEqual(['a']);
  });

  it('比例调大放得下更多', async () => {
    const s = await capSetup({ loadedMaxRatio: 0.2 });
    await s.load('a');
    await s.load('b');
    expect((await s.load('c')).unloaded).toBeUndefined();
    expect(s.skills.getLoadedSkills('s-1')).toEqual(['a', 'b', 'c']);
  });

  it('注入按那次调用的窗口：经服务加载的不看窗口，注入时只放最近用过、放得下的几个；没给窗口时都注入', async () => {
    const s = await capSetup();
    for (const name of ['a', 'b', 'c']) s.skills.loadSkillForSession('s-1', name);
    expect(s.skills.getLoadedSkills('s-1')).toEqual(['a', 'b', 'c']);
    expect(await s.injected('s-1', 10_000)).toEqual(['b', 'c']);
    expect(await s.injected('s-1', 5_000)).toEqual(['c']);
    expect(await s.injected('s-1', 20_000)).toEqual(['a', 'b', 'c']);
    expect(await s.injected('s-1')).toEqual(['a', 'b', 'c']);
  });

  it('/clear 与删除会话（memory:clear，不带类型或类型含 context）清空这个会话的记录，只清摘要时不动', async () => {
    const s = await capSetup();
    const clear = (data: Omit<HookContextMap['memory:clear'], 'results'>) =>
      s.hooks.use.run('memory:clear', { ...data, results: [] }, async () => {});
    for (const id of ['s-1', 's-2', 's-3']) await s.load('a', id);
    await clear({ scope: 'session', sessionId: 's-1', types: ['summary'] });
    expect(s.skills.getLoadedSkills('s-1')).toEqual(['a']);
    await clear({ scope: 'session', sessionId: 's-1', types: ['context'] });
    expect(s.skills.getLoadedSkills('s-1')).toEqual([]);
    await clear({ scope: 'session', sessionId: 's-2' });
    expect(s.skills.getLoadedSkills('s-2')).toEqual([]);
    expect(s.skills.getLoadedSkills('s-3')).toEqual(['a']);
    await clear({ scope: 'all' });
    expect(s.skills.getLoadedSkills('s-3')).toEqual([]);
    expect(await s.injected('s-3', 10_000)).toEqual([]);
  });
});

describe('plugin-skills: createSkill 探目标目录', () => {
  it('stat 报的不是「不存在」（如没有权限）：抛出，不当作目录不存在去创建', async () => {
    const { store, skills } = await setup();
    const stat = store.stat.bind(store);
    store.stat = async uri => {
      if (uri.endsWith('/gamma'))
        throw Object.assign(new Error(`EACCES: permission denied, stat '${uri}'`), { code: 'EACCES' });
      return stat(uri);
    };
    await expect(skills.createSkill({ name: 'gamma', description: '丙', body: 'GAMMA-BODY' })).rejects.toThrow(
      'EACCES',
    );
    expect(skills.getSkill('gamma')).toBeUndefined();
    await expect(store.readFile('self:/skills/gamma/SKILL.md')).rejects.toThrow('ENOENT');
  });

  it('目标目录已存在：抛「技能目录已存在」', async () => {
    const { store, skills } = await setup();
    store.seed('self:/skills/gamma/notes.md', '别处放进来的');
    await expect(skills.createSkill({ name: 'gamma', description: '丙' })).rejects.toThrow('技能目录 gamma 已存在');
  });
});

describe('plugin-skills: 选中的存储解析不了本机路径', () => {
  it('技能带着目录的真实路径，取不到的技能载入不了', async () => {
    const { store, skills } = await setup();
    store.seed('self:/skills/gamma/SKILL.md', '---\nname: gamma\ndescription: 丙\n---\n\nGAMMA-BODY\n');
    await skills.rescan();
    expect(skills.getSkill('gamma')?.path).toBe('/mem/skills/gamma');
    delete store.resolveLocalPath;
    await skills.rescan();
    expect(skills.listSkills()).toEqual([]);
  });
});
