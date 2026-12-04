import { Buffer } from 'node:buffer';
import type {} from '@aalis/api-agent'; // declaration merging 激活点（agent:prompt 贡献点）——删掉会丢键类型，不可删
import { commands } from '@aalis/api-commands';
import { contributions } from '@aalis/api-contributions';
import { hooks } from '@aalis/api-hooks';
import { ownHostConfig } from '@aalis/api-host-config';
import { estimateTextTokens } from '@aalis/api-llm';
import type {} from '@aalis/api-memory'; // declaration merging 激活点（memory:clear 钩子）——删掉会丢键类型，不可删
import { reach } from '@aalis/api-reach';
import { sessionFields } from '@aalis/api-session-settings';
import { isStorageNotFound, type StorageService, storage } from '@aalis/api-storage';
import { type ToolCallContext, tools } from '@aalis/api-tools';
import { webuiServer } from '@aalis/api-webui';
import { type BoundOf, config, definePlugin, defineService, logger, optional, provide } from '@aalis/core';
import { type ConfigOf, defineConfig, parseConfig } from '@aalis/schema-config';
import { TextError, type TextRef, textLines, textOf } from '@aalis/schema-i18n';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { t } from './texts.js';

// ════════════════════════════════════════════════════════════
// plugin-skills — Agent Skills（兼容 Anthropic Agent Skills 标准）
//
// 每个 skill 是技能目录下的 <name>/SKILL.md 文件夹（缺省为存储的内容目录 self:/skills/，即数据目录的 self/skills），包含：
//   - SKILL.md（必需）：YAML frontmatter（name, description, license?）
//     + Markdown 正文
//   - scripts/（可选）：可执行脚本
//   - references/（可选）：参考文档
//   - assets/（可选）：模板/资源
//
// 渐进披露三阶段：
//   1. Discovery: 提示词里列出这个会话能用的技能，每个一行「名称：描述」；只在会话看得见 load_skill 时列
//   2. Activation: 调用 load_skill(name)
//   3. Execution: SKILL.md body 注入下一轮，agent 按指令使用 scripts/references
//
// 每个会话已加载的技能有总量上限：注入的块合计（按 token 估）不超过那次调用的模型窗口的 loadedMaxRatio，超了卸掉最久没用的。
//
// 启用哪些技能是按会话字段 enabledSkills（'*' 即全部技能），以上三阶段都按调用所在的会话取。/skills 指令列出的与清单同一份。
// ════════════════════════════════════════════════════════════

// ──────────── 数据结构 ────────────

interface SkillFrontmatter {
  name: string;
  description: string;
  license?: string;
  [key: string]: unknown;
}

interface SkillDefinition {
  name: string;
  description: string;
  /** SKILL.md 去掉 frontmatter 后的 markdown 正文 */
  body: string;
  license?: string;
  /** skill 文件夹 storage URI（如 self:/skills/foo）：读写都经它 */
  uri: string;
  /** skill 文件夹的真实路径：给模型与技能页看，写之前按它交判定 */
  path: string;
  /** scripts/ 下的相对路径列表（不含 scripts/ 前缀） */
  scripts: string[];
  references: string[];
  assets: string[];
  /** 完整 SKILL.md 原始内容（用于 WebUI 查看） */
  raw: string;
}

export interface SkillFileInput {
  /** 相对 skill 根目录的路径，例如 `scripts/run.sh`、`references/api.md`。 */
  relPath: string;
  /** 文本内容或二进制内容。 */
  content: string | Uint8Array;
}

export interface SkillsService {
  listSkills(): SkillDefinition[];
  getSkill(name: string): SkillDefinition | undefined;
  /**
   * 创建一个新 skill（文件夹 + SKILL.md + 可选附属文件）。
   * files 中的 relPath 不能为 `SKILL.md`、不能以 `/` 开头、不能包含 `..` 段。
   * frontmatter 可传入额外 YAML 字段（例如 compatibility）。
   */
  createSkill(input: {
    name: string;
    description: string;
    body?: string;
    license?: string;
    frontmatter?: Record<string, unknown>;
    files?: SkillFileInput[];
  }): Promise<void>;
  /** 更新 SKILL.md frontmatter/body；files 会覆盖同名文件、新增不存在的文件。 */
  updateSkill(
    name: string,
    updates: {
      description?: string;
      body?: string;
      license?: string;
      frontmatter?: Record<string, unknown>;
      files?: SkillFileInput[];
    },
  ): Promise<boolean>;
  /** 删除整个 skill 文件夹；删不掉（不是「不存在」）时抛错，技能保留 */
  deleteSkill(name: string): Promise<boolean>;
  /** 在某 skill 中添加/覆盖一个附属文件。 */
  addSkillFile(name: string, file: SkillFileInput): Promise<boolean>;
  /** 删除某 skill 下的一个附属文件（不能是 SKILL.md）；skill 或文件不存在返回 false，其它删除失败抛错。 */
  removeSkillFile(name: string, relPath: string): Promise<boolean>;
  /** 列出某 skill 下的所有文件相对路径。 */
  listSkillFiles(name: string): Promise<string[]>;
  /** 读取某 skill 下某附属文件的文本内容。 */
  readSkillFile(name: string, relPath: string): Promise<string | null>;
  /** 手动重扫描 */
  rescan(): Promise<void>;
  /**
   * 标记某 session 已加载某 skill（下次 LLM 调用注入 body），记为这个会话最近用过的。不看窗口、不卸别的：注入时按那次调用的
   * 模型窗口只放最近用过、放得下的几个（配置 loadedMaxRatio）
   */
  loadSkillForSession(sessionId: string, name: string): boolean;
  /** 获取 session 已加载的 skills，最久没用的在前 */
  getLoadedSkills(sessionId: string): string[];
}

// ----- 服务描述符（调用型：业务层就是提供者的形状）-----
export const skills = defineService<SkillsService>('skills');

// ──────────── 插件元数据 ────────────

const configSchema = defineConfig({
  maxSkillBytes: {
    type: 'number',
    label: t('maxSkillBytesLabel'),
    default: 200_000,
    description: t('maxSkillBytesDescription'),
  },
  maxSkills: {
    type: 'number',
    label: t('maxSkillsLabel'),
    default: 200,
    description: t('maxSkillsDescription'),
  },
  loadedMaxRatio: {
    type: 'number',
    label: t('loadedMaxRatioLabel'),
    default: 0.1,
    min: 0.01,
    max: 0.5,
    description: t('loadedMaxRatioDescription'),
  },
  discoveryEnabled: {
    type: 'boolean',
    label: t('discoveryEnabledLabel'),
    default: true,
    description: t('discoveryEnabledDescription'),
  },
  // 按会话字段：'*' 即全部技能（与工具分组同一写法），空列表一个都不启用；只有 owner 能改
  enabledSkills: {
    type: 'multiselect',
    label: t('enabledLabel'),
    description: t('enabledDescription'),
    dynamicOptions: 'skills',
    allowCustom: true,
    default: ['*'],
    session: { prominence: 'advanced' },
  },
});
type SkillsConfig = ConfigOf<typeof configSchema>;

// ──────────── frontmatter 解析 ────────────

/** 解析 SKILL.md：分离 YAML frontmatter 与 markdown body。
 *  frontmatter 必须以 `---\n` 起头（第一行），以下一行 `---` 结束。 */
function parseSkillMd(text: string): { fm: SkillFrontmatter | null; body: string } {
  if (!text.startsWith('---')) return { fm: null, body: text };
  // 找到第二个 `---` 行
  const lines = text.split(/\r?\n/);
  if (lines[0].trim() !== '---') return { fm: null, body: text };
  let endIdx = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') {
      endIdx = i;
      break;
    }
  }
  if (endIdx < 0) return { fm: null, body: text };
  const fmText = lines.slice(1, endIdx).join('\n');
  const body = lines
    .slice(endIdx + 1)
    .join('\n')
    .replace(/^\n+/, '');
  try {
    const parsed = parseYaml(fmText) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== 'object') return { fm: null, body: text };
    return { fm: parsed as SkillFrontmatter, body };
  } catch {
    return { fm: null, body: text };
  }
}

/** 生成 SKILL.md 文本（frontmatter + body） */
function buildSkillMd(fm: SkillFrontmatter, body: string): string {
  // 过滤 undefined
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fm)) {
    if (v !== undefined && v !== null && !(Array.isArray(v) && v.length === 0)) {
      clean[k] = v;
    }
  }
  const fmText = stringifyYaml(clean, { lineWidth: 0 }).trimEnd();
  return `---\n${fmText}\n---\n\n${body.replace(/^\n+/, '')}`;
}

// ──────────── 辅助 ────────────

function sanitizeFolderName(name: string): string {
  // 文件夹名仅允许 ASCII 字母数字 / -_，其他字符替换为 _；中文保留为 _
  const cleaned = name
    .replace(/[^a-zA-Z0-9_\-\u4e00-\u9fff]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 100);
  return cleaned || 'skill';
}

async function safeListFiles(storage: StorageService, uri: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (subUri: string, prefix: string): Promise<void> => {
    let result: Awaited<ReturnType<StorageService['list']>>;
    try {
      result = await storage.list(subUri);
    } catch {
      return;
    }
    for (const entry of result.entries) {
      if (entry.isDirectory) await walk(entry.uri, prefix ? `${prefix}/${entry.name}` : entry.name);
      else out.push(prefix ? `${prefix}/${entry.name}` : entry.name);
    }
  };
  await walk(uri, '');
  return out.sort();
}

/** join storage URI 下子路径：abc:/x + y → abc:/x/y */
function joinUri(base: string, sub: string): string {
  const s = sub.replace(/^\/+/, '');
  if (base.endsWith('/')) return base + s;
  return `${base}/${s}`;
}

/**
 * 校验 skill 内附属文件的相对路径：
 * - 不能是 SKILL.md（由专用 frontmatter/body 写入）
 * - 不能为空、不能以 `/` 开头
 * - 不能包含 `..` 段
 * - 不能是 Windows 绝对路径（如 `C:\\`）
 * 返回规范化后的相对路径（统一用 `/`）。
 */
function validateSkillRelPath(relPath: string): string {
  if (!relPath || typeof relPath !== 'string') {
    throw new Error('relPath 必填且需为字符串');
  }
  const trimmed = relPath.trim().replace(/\\/g, '/');
  if (!trimmed) throw new Error('relPath 不能为空');
  if (trimmed.startsWith('/')) throw new Error(`relPath 不能以 / 开头: ${relPath}`);
  if (/^[a-zA-Z]:/.test(trimmed)) throw new Error(`relPath 不能为绝对路径: ${relPath}`);
  const segs = trimmed.split('/');
  for (const seg of segs) {
    if (seg === '' || seg === '.' || seg === '..') {
      throw new Error(`relPath 含非法段 "${seg}": ${relPath}`);
    }
  }
  if (segs[segs.length - 1].toUpperCase() === 'SKILL.MD') {
    throw new Error('SKILL.md 请通过 description/body/frontmatter 字段更新，不要作为附属文件写入');
  }
  return trimmed;
}

// ──────────── 插件入口 ────────────

const uses = {
  /** 技能经 load_skill 加载：它不在时不列技能清单，/skills 也没有能用的技能 */
  tools: optional(tools),
  /** /skills 指令 */
  commands: optional(commands),
  webui: optional(webuiServer),
  storage: storage,
  /** 写入类工具写技能目录之前交判定（整个内容目录是落点），缺席时它们不可用；技能目录登记成给命令只读的根 */
  reach: optional(reach),
  /** 启用的技能按调用所在的会话读：必需，它不在时只取本插件配置里的值，会话里收窄掉的技能照样能用 */
  sessionFields,
  /** 按会话字段的全局层：宿主配置文档里本实例的那一段 */
  document: optional(ownHostConfig),
  contributions,
  /** /clear 与删除会话时清空这个会话已加载的技能（memory:clear） */
  hooks,
  logger,
  config,
  provide,
};
type Caps = BoundOf<typeof uses>;

export default definePlugin({
  name: '@aalis/plugin-skills',
  displayName: t('displayName'),
  subsystem: 'skills',
  configSchema,
  uses,
  apply: run,
});

async function run(caps: Caps): Promise<void> {
  const { tools, commands, webui, contributions, hooks, provide } = caps;
  const logger = caps.logger.use.child('skills');
  const config: SkillsConfig = parseConfig(configSchema, caps.config.use, logger);
  const fields = caps.sessionFields.use.fields(configSchema, caps);
  // 通过 storage gateway 访问 skills 目录；不直接耦合 fs。技能目录是存储的内容目录 self:/skills/
  const storage = caps.storage.use;
  const skillsDir = storage.content.uri();

  // 技能的设置页：直接读这次激活自己的服务实例，页面与服务同生共死
  const skillOf = (name: string): SkillDefinition => {
    const skill = service.getSkill(name);
    if (!skill) throw new TextError(t('skillMissing', { name }));
    return skill;
  };
  const page = webui.use.definePage({
    key: 'skills',
    title: t('skills'),
    icon: 'sparkles',
    placement: 'settings',
    actions: {
      deleteSkill: {
        label: t('delete'),
        effect: 'destructive',
        confirm: t('deleteConfirm'),
        row: true,
        async handler({ rowKey }) {
          if (!(await service.deleteSkill(rowKey))) throw new TextError(t('skillMissing', { name: rowKey }));
          return t('deleted', { name: rowKey });
        },
      },
    },
    content: [
      {
        type: 'table',
        id: 'skills',
        rowKey: 'name',
        empty: t('noSkills'),
        columns: [
          { key: 'name', label: t('name'), primary: true },
          { key: 'description', label: t('description'), kind: 'long-text', primary: true },
          { key: 'files', label: t('files') },
        ],
        rowActions: [{ action: 'deleteSkill' }],
        data: () =>
          service.listSkills().map(s => ({
            name: s.name,
            description: s.description,
            files: t('fileCounts', {
              scripts: s.scripts.length,
              references: s.references.length,
              assets: s.assets.length,
            }),
          })),
        detail: [
          {
            type: 'info',
            id: 'skill',
            data({ rowKey }) {
              const s = skillOf(rowKey);
              /** 有内容才列：列表按读者语言连起，空的与没有的不列 */
              const listed = (label: TextRef, items: readonly string[] | undefined) =>
                items?.length ? [{ label, value: t('list', { items }) }] : [];
              return [
                { label: t('name'), value: s.name },
                { label: t('description'), value: s.description },
                ...(s.license ? [{ label: t('license'), value: s.license }] : []),
                { label: t('location'), value: s.path, kind: 'code' as const },
                ...listed(t('scripts'), s.scripts),
                ...listed(t('references'), s.references),
                ...listed(t('assets'), s.assets),
              ];
            },
          },
          { type: 'markdown', id: 'body', label: t('body'), data: ({ rowKey }) => skillOf(rowKey).body },
        ],
      },
    ],
  });

  // ── 加载所有 skill ──
  /** key = skill.name；重扫收尾时整体替换 */
  let skillsCache = new Map<string, SkillDefinition>();

  async function loadSkillFromDir(dirUri: string): Promise<SkillDefinition | null> {
    const skillMdUri = joinUri(dirUri, 'SKILL.md');
    let raw: string;
    try {
      const st = await storage.stat(skillMdUri);
      if (st.size > config.maxSkillBytes) {
        logger.warn(`SKILL.md 超出大小限制 ${st.size}B > ${config.maxSkillBytes}B: ${dirUri}`);
        return null;
      }
      raw = (await storage.readFile(skillMdUri, 'utf-8')) as string;
    } catch {
      return null;
    }
    try {
      const { fm, body } = parseSkillMd(raw);
      if (!fm || typeof fm.name !== 'string' || typeof fm.description !== 'string') {
        logger.warn(`SKILL.md frontmatter 缺少 name/description: ${dirUri}`);
        return null;
      }
      return {
        name: fm.name,
        description: fm.description,
        body,
        license: typeof fm.license === 'string' ? fm.license : undefined,
        uri: dirUri,
        path: await storage.resolveLocalPath(dirUri),
        scripts: await safeListFiles(storage, joinUri(dirUri, 'scripts')),
        references: await safeListFiles(storage, joinUri(dirUri, 'references')),
        assets: await safeListFiles(storage, joinUri(dirUri, 'assets')),
        raw,
      };
    } catch (err) {
      logger.warn(`加载 SKILL.md 失败: ${dirUri} - ${err}`);
      return null;
    }
  }

  // 重扫串行化：同一时刻只跑一次；进行中再触发，只排一次尾随重扫（期间的多次触发并成这一次）。
  // 每次扫描收尾时整体替换 skillsCache，并发的话，先开始、后收尾的那次会用读得早的旧结果盖掉新结果；
  // 同理，扫描在飞时经服务的写入由 afterWrite 排尾随重扫。
  let scanning: Promise<void> | undefined;
  let queued: Promise<void> | undefined;
  function rescanSkills(): Promise<void> {
    if (queued) return queued;
    if (scanning) {
      // 本次扫描失败也照排尾随重扫，queued 不能停在一个已拒绝的 Promise 上
      const next = (): Promise<void> => {
        queued = undefined;
        return rescanSkills();
      };
      queued = scanning.then(next, next);
      return queued;
    }
    scanning = scanSkillsOnce().finally(() => {
      scanning = undefined;
    });
    return scanning;
  }

  // 经服务写入之后：页面重取；扫描在飞时，进行中的那次扫描可能在写之前就读过目录或文件，收尾整体替换会把这次写盖掉，
  // 排一次尾随重扫按盘上实况重建
  function afterWrite(): void {
    page.invalidate();
    if (scanning) rescanSkills().catch(err => logger.warn(`写入后重扫 skills 失败：${err}`));
  }

  async function scanSkillsOnce(): Promise<void> {
    // 结果先写进局部 Map：扫描期间读者看到的是上一版完整缓存，不是清空后逐个补回的半截
    const found = new Map<string, SkillDefinition>();
    let count = 0;
    const walk = async (uri: string, depth: number): Promise<void> => {
      if (count >= config.maxSkills || depth > 4) return;
      let result: Awaited<ReturnType<StorageService['list']>>;
      try {
        result = await storage.list(uri);
      } catch (err) {
        // 根目录列不出（读错误）时整次扫描失败、保留上一版缓存，别拿空结果把技能全部替换掉；
        // 根目录不存在算零个技能，子目录列不出照旧跳过
        if (depth === 0 && !isStorageNotFound(err)) throw err;
        return;
      }
      for (const entry of result.entries) {
        if (count >= config.maxSkills) return;
        if (entry.name.startsWith('.')) continue;
        if (!entry.isDirectory) continue;
        const skill = await loadSkillFromDir(entry.uri);
        if (skill) {
          if (found.has(skill.name)) {
            logger.warn(`重复 skill 名称 "${skill.name}"，跳过 ${entry.uri}（已存在于 ${found.get(skill.name)?.uri}）`);
            continue;
          }
          found.set(skill.name, skill);
          count++;
        } else {
          // 没有 SKILL.md 的目录递归向下找
          await walk(entry.uri, depth + 1);
        }
      }
    };
    await walk(skillsDir, 0);
    // 扫完整体替换
    skillsCache = found;
    page.invalidate();
  }

  // ── session 加载状态 ──
  /** sessionId → 已加载的 skill 名，按最近一次用过（加载或读它的附属文件）的先后，最久没用的在前；已加载 = 下次 LLM 调用注入 body */
  const sessionLoaded = new Map<string, Set<string>>();
  /** 记一次用过：挪到这个会话已加载技能的最近一端 */
  function touch(sessionId: string, skillName: string): void {
    const loaded = sessionLoaded.get(sessionId) ?? new Set<string>();
    loaded.delete(skillName);
    loaded.add(skillName);
    sessionLoaded.set(sessionId, loaded);
  }

  /** 激活块：技能正文加附属资源清单 */
  function activationText(skill: SkillDefinition): string {
    const resourceLines: string[] = [];
    if (skill.scripts.length > 0) resourceLines.push(`- scripts/: ${skill.scripts.join(', ')}（可用 exec 执行）`);
    if (skill.references.length > 0)
      resourceLines.push(`- references/: ${skill.references.join(', ')}（按需读取该文件获取详细参考）`);
    if (skill.assets.length > 0) resourceLines.push(`- assets/: ${skill.assets.join(', ')}（模板/资源）`);
    const resources =
      resourceLines.length > 0 ? `\n\n附属资源（位于 ${skill.path}）：\n${resourceLines.join('\n')}` : '';
    return `═══ Skill 已激活: ${skill.name} ═══\n${skill.body}${resources}\n═════════════════════════════`;
  }
  /** 激活块估算的 token：每个注入块的构建都要数一遍这个会话已加载的各个，按技能对象记下（重扫换了对象就重数） */
  const activationTokens = new WeakMap<SkillDefinition, number>();
  function tokensOf(skill: SkillDefinition): number {
    let tokens = activationTokens.get(skill);
    if (tokens === undefined) {
      tokens = estimateTextTokens(activationText(skill));
      activationTokens.set(skill, tokens);
    }
    return tokens;
  }

  /** 已加载技能的总量上限（token）：模型窗口的 loadedMaxRatio */
  const capOf = (contextWindow: number) => Math.floor(contextWindow * config.loadedMaxRatio);

  /** 这个会话已加载、此刻能用（见 usableSkills）的技能，最久没用的在前：停用了的不注入、不占上限，再启用时照常 */
  function loadedUsable(sessionId: string, platform: string | undefined): string[] {
    const usable = new Set(usableSkills(sessionId, platform).map(s => s.name));
    return [...(sessionLoaded.get(sessionId) ?? [])].filter(name => usable.has(name));
  }

  /**
   * loaded（最久没用的在前）里按 contextWindow 放得下的：从最近用过的往前数，激活块合计不超过上限的那几个，最久没用的在前；
   * 没有窗口时全部。等于从最久没用的起逐个卸、卸到不超为止留下的
   */
  function fitting(loaded: string[], contextWindow: number | undefined): string[] {
    if (contextWindow === undefined) return loaded;
    const cap = capOf(contextWindow);
    let total = 0;
    let from = loaded.length;
    while (from > 0) {
      const skill = skillsCache.get(loaded[from - 1]);
      total += skill ? tokensOf(skill) : 0;
      if (total > cap) break;
      from--;
    }
    return loaded.slice(from);
  }

  // ── 这个会话启用的技能：按调用所在的会话取 enabledSkills 的生效值（没有会话时取全局层），'*' 即全部 ──
  function getAllowedSkills(sessionId: string | undefined, platform: string | undefined): SkillDefinition[] {
    const all = [...skillsCache.values()];
    const enabled = fields.get(sessionId, { platform }).enabledSkills;
    if (enabled.includes('*')) return all;
    const set = new Set(enabled);
    return all.filter(s => set.has(s.name));
  }

  /** 这个会话能用的技能（清单与 /skills 列的）：会话看得见 load_skill（工具服务在、会话启用的工具分组里有它）时是它启用的技能 */
  function usableSkills(sessionId: string, platform: string | undefined): SkillDefinition[] {
    if (!tools.present) return [];
    const visible = tools.use.getDefinitions({ groups: tools.use.sessionGroups(sessionId, platform) });
    return visible.some(d => d.function.name === 'load_skill') ? getAllowedSkills(sessionId, platform) : [];
  }

  // ── 注入源标记 ──
  const DISCOVERY_SOURCE = 'skills-discovery';
  const ACTIVATION_SOURCE_PREFIX = 'skills-activation:';

  // ── 激活正文：每个被激活过的 skill 一份贡献（knowledge 槽）──
  // spec 在技能首次激活时注册（同名幂等）；build 按 view.sessionId 判断该会话
  // 是否加载。回合中途 load_skill 新激活的技能，其贡献键尚未物化，组装器在
  // 下一轮 LLM 调用前增量落位——这是旧 middleware 逐轮补注语义的等价表达。
  const activationContributed = new Set<string>();
  /** 归一后的局部 id → 首个占用它的 skill 名（检测 '/'→'_' 替换造成的同形碰撞） */
  const activationIdOwner = new Map<string, string>();
  function contributeActivation(skillName: string): void {
    // 与旧行为一致：skills 的 prompt 注入（含激活正文）整体随 discoveryEnabled 开关
    if (!config.discoveryEnabled || activationContributed.has(skillName)) return;
    // 内核全局键禁含 '/'，病态 skill 名（如 'a/b'）需归一。归一后可能与另一个
    // 真实存在的名字（'a_b'）撞成同一贡献键——注册表是替换语义，撞了就有一方的
    // 正文永远注入不进去。保住先占者并点名告警，别让它静默消失。
    const localId = ACTIVATION_SOURCE_PREFIX + skillName.replaceAll('/', '_');
    const owner = activationIdOwner.get(localId);
    if (owner !== undefined && owner !== skillName) {
      logger.warn(
        `skill "${skillName}" 与 "${owner}" 归一后共用同一贡献键 "${localId}"（'/' 被替换为 '_'）；` +
          `保留先注册的 "${owner}"，"${skillName}" 的正文将无法注入——请重命名其中一个（避免名字里用 '/'）。`,
      );
      return;
    }
    activationIdOwner.set(localId, skillName);
    activationContributed.add(skillName);
    contributions.use.contribute('agent:prompt', {
      id: localId,
      anchor: 'knowledge',
      build(view) {
        // 只放这个会话能用的，按这次调用的窗口只放最近用过、放得下的几个
        if (!view.sessionId) return null;
        if (!fitting(loadedUsable(view.sessionId, view.platform), view.contextWindow).includes(skillName)) return null;
        const skill = skillsCache.get(skillName);
        return skill ? activationText(skill) : null;
      },
    });
  }

  /** 写一个附属文件：校验相对路径与大小上限后落盘，返回规范化后的相对路径 */
  async function writeSkillFile(dirUri: string, f: SkillFileInput): Promise<string> {
    const rel = validateSkillRelPath(f.relPath);
    const byteLen = typeof f.content === 'string' ? Buffer.byteLength(f.content, 'utf-8') : f.content.byteLength;
    if (byteLen > config.maxSkillBytes) {
      throw new Error(`附属文件 ${rel} 超出大小限制 ${byteLen}B > ${config.maxSkillBytes}B`);
    }
    await storage.writeFile(joinUri(dirUri, rel), typeof f.content === 'string' ? f.content : Buffer.from(f.content));
    return rel;
  }

  // ── 服务实现 ──
  const service: SkillsService = {
    listSkills() {
      return [...skillsCache.values()];
    },
    getSkill(skillName) {
      return skillsCache.get(skillName);
    },
    async createSkill(input) {
      if (skillsCache.size >= config.maxSkills) {
        throw new Error(`技能数量已达上限 (${config.maxSkills})`);
      }
      if (!input.name || !input.description) {
        throw new Error('name 和 description 必填');
      }
      if (skillsCache.has(input.name)) {
        throw new Error(`技能 "${input.name}" 已存在`);
      }
      const folderName = sanitizeFolderName(input.name);
      const dirUri = joinUri(skillsDir, folderName);
      // 目标目录不能已存在：stat 报不存在才创建，别的错误（如没有权限）照样抛出
      const found = await storage.stat(dirUri).catch((err: unknown) => {
        if (isStorageNotFound(err)) return undefined;
        throw err;
      });
      if (found) throw new Error(`技能目录 ${folderName} 已存在`);
      const fm: SkillFrontmatter = {
        ...(input.frontmatter ?? {}),
        name: input.name,
        description: input.description,
        ...(input.license ? { license: input.license } : {}),
      };
      const md = buildSkillMd(fm, input.body ?? '');
      if (md.length > config.maxSkillBytes) {
        throw new Error(`SKILL.md 超出大小限制 ${md.length}B > ${config.maxSkillBytes}B`);
      }
      // writeFile 会自动创建父目录
      await storage.writeFile(joinUri(dirUri, 'SKILL.md'), md);
      // 写入附属文件
      if (input.files && input.files.length > 0) {
        for (const f of input.files) await writeSkillFile(dirUri, f);
      }
      const loaded = await loadSkillFromDir(dirUri);
      if (loaded) skillsCache.set(loaded.name, loaded);
      afterWrite();
      logger.info(
        `技能已创建: ${input.name} (${dirUri})${input.files && input.files.length > 0 ? ` + ${input.files.length} 个附属文件` : ''}`,
      );
    },
    async updateSkill(skillName, updates) {
      const existing = skillsCache.get(skillName);
      if (!existing) return false;
      const { fm: oldFm } = parseSkillMd(existing.raw);
      // 新值压过旧值（反过来的话除 description/license 外任何已存在的键都改不动）
      const fm: SkillFrontmatter = {
        ...(oldFm ?? {
          name: existing.name,
          description: existing.description,
          ...(existing.license ? { license: existing.license } : {}),
        }),
        ...(updates.frontmatter ?? {}),
      };
      // 名字钉死：目录名由创建时的 sanitizeFolderName(name) 决定，改名会让卡片脱离自己的目录
      fm.name = existing.name;
      if (updates.description !== undefined) fm.description = updates.description;
      if (updates.license !== undefined) fm.license = updates.license;
      const body = updates.body !== undefined ? updates.body : existing.body;
      const md = buildSkillMd(fm, body);
      if (md.length > config.maxSkillBytes) {
        throw new Error(`SKILL.md 超出大小限制 ${md.length}B > ${config.maxSkillBytes}B`);
      }
      await storage.writeFile(joinUri(existing.uri, 'SKILL.md'), md);
      if (updates.files && updates.files.length > 0) {
        for (const f of updates.files) await writeSkillFile(existing.uri, f);
      }
      const reloaded = await loadSkillFromDir(existing.uri);
      if (reloaded) skillsCache.set(reloaded.name, reloaded);
      afterWrite();
      logger.info(`技能已更新: ${skillName}`);
      return true;
    },
    async deleteSkill(skillName) {
      const existing = skillsCache.get(skillName);
      if (!existing) return false;
      try {
        await storage.delete(existing.uri);
      } catch (err) {
        // 删不掉就报错、缓存不动：照常移除的话技能从列表消失，重扫或重启后又回来
        if (!isStorageNotFound(err)) {
          throw new TextError(t('deleteDirFailed', { path: existing.path, error: textOf(err) }));
        }
      }
      skillsCache.delete(skillName);
      for (const set of sessionLoaded.values()) set.delete(skillName);
      afterWrite();
      logger.info(`技能已删除: ${skillName}`);
      return true;
    },
    async addSkillFile(skillName, file) {
      const existing = skillsCache.get(skillName);
      if (!existing) return false;
      const rel = await writeSkillFile(existing.uri, file);
      const reloaded = await loadSkillFromDir(existing.uri);
      if (reloaded) skillsCache.set(reloaded.name, reloaded);
      afterWrite();
      logger.info(`技能 ${skillName} 已写入附属文件: ${rel}`);
      return true;
    },
    async removeSkillFile(skillName, relPath) {
      const existing = skillsCache.get(skillName);
      if (!existing) return false;
      const rel = validateSkillRelPath(relPath);
      try {
        await storage.delete(joinUri(existing.uri, rel));
      } catch (err) {
        if (isStorageNotFound(err)) return false;
        throw new Error(`删除附属文件失败 ${rel}: ${err instanceof Error ? err.message : err}`);
      }
      const reloaded = await loadSkillFromDir(existing.uri);
      if (reloaded) skillsCache.set(reloaded.name, reloaded);
      afterWrite();
      logger.info(`技能 ${skillName} 已删除附属文件: ${rel}`);
      return true;
    },
    async listSkillFiles(skillName) {
      const existing = skillsCache.get(skillName);
      if (!existing) return [];
      const all = await safeListFiles(storage, existing.uri);
      return all.filter(p => p !== 'SKILL.md');
    },
    async readSkillFile(skillName, relPath) {
      const existing = skillsCache.get(skillName);
      if (!existing) return null;
      const rel = validateSkillRelPath(relPath);
      try {
        const raw = (await storage.readFile(joinUri(existing.uri, rel))) as Uint8Array;
        return Buffer.from(raw).toString('utf-8');
      } catch {
        return null;
      }
    },
    async rescan() {
      await rescanSkills();
    },
    loadSkillForSession(sessionId, skillName) {
      if (!skillsCache.has(skillName)) return false;
      touch(sessionId, skillName);
      contributeActivation(skillName);
      return true;
    },
    getLoadedSkills(sessionId) {
      const s = sessionLoaded.get(sessionId);
      return s ? [...s] : [];
    },
  };

  // ── 跟随 storage：挂上即补建目录、挂监听、全量扫描；选中的存储换成另一家时，先关掉挂在旧的一家上的监听再重挂 ──
  // storage 是必需依赖，初始化时一定在场，follow 当场挂上：等最近挂上的那一遍扫完才登记贡献、钩子、服务与工具（这期间选中的
  // 存储换了的，接着等新的一家上的那一遍），对外时技能表已按存储载入。
  // 设置页在前面先登记：每次扫描收尾都要经它的句柄通知界面重取。
  async function rescanAndLog(level: 'info' | 'debug', reason: string): Promise<void> {
    try {
      await service.rescan();
      logger[level](`skills ${reason} uri=${skillsDir}，现有 ${skillsCache.size} 个技能`);
    } catch (err) {
      logger.warn(`扫描 skills 失败（${reason}）：${err}`);
    }
  }
  let latest: Promise<void> | undefined;
  caps.storage.follow(provider => {
    let off: (() => void) | undefined;
    let shared: (() => void) | undefined;
    let cancelled = false;
    latest = (async () => {
      // 首启目录尚不存在时 watch 会 ENOENT：先补建；与监听分开，mkdir 失败（只读根 / 符号链接）不连带放弃监听
      try {
        await storage.stat(skillsDir);
      } catch {
        try {
          await storage.mkdir(skillsDir);
        } catch {
          /* 建不了就照旧：下面的监听会给出失败原因 */
        }
      }
      // 技能自带的脚本给命令读：技能目录登记成给命令只读的根（隔离档里命令读得到、写不进），换存储时撤回。存储给不出本机路径时
      // 照监听失败的做法记一条告警，命令读不到脚本
      let local: string | undefined;
      try {
        local = await provider.resolveLocalPath(skillsDir, 'read');
      } catch (err) {
        logger.warn(`skills 目录取不到本机路径，隔离档里的命令读不到技能自带的脚本: ${err}`);
      }
      if (cancelled) return;
      if (local !== undefined) shared = caps.reach.use.shareReadRoot(local);
      // 先挂监听再扫描：扫描期间的改动不会漏掉（由它触发的重扫排在本次扫描之后）。
      // storage 层只按路径去抖，多次触发的合并靠 rescanSkills 的串行化
      try {
        off = storage.watch(skillsDir, () => void rescanAndLog('debug', '目录变化，已重新扫描'));
      } catch (err) {
        logger.warn(`skills 目录监听启动失败，请手动调用 skill_rescan: ${err}`);
      }
      await rescanAndLog('info', '已扫描');
    })();
    return () => {
      cancelled = true;
      off?.();
      shared?.();
    };
  });
  let scanned: Promise<void> | undefined;
  do {
    scanned = latest;
    await scanned;
  } while (scanned !== latest);

  // 「启用的技能」下拉的可选项：'*'（全部技能）在前，其余是现有的技能，说明取技能的 description
  contributions.use.contribute('webui:options', {
    id: 'skills',
    list: () => [
      { value: '*', label: t('allSkills') },
      ...[...skillsCache.values()].map(s => ({ value: s.name, label: s.name, description: s.description })),
    ],
  });

  // ── Discovery: agent:prompt 贡献（knowledge 槽）列出这个会话能用的技能，每个一行「名称：描述」，描述照技能写的原样 ──
  if (config.discoveryEnabled) {
    contributions.use.contribute('agent:prompt', {
      id: DISCOVERY_SOURCE,
      anchor: 'knowledge',
      build(view) {
        const usable = view.sessionId ? usableSkills(view.sessionId, view.platform) : [];
        if (usable.length === 0) return null;
        return [
          '可用的技能（名称：描述）。任务用得上某个技能时，先调用 load_skill(name) 加载它的完整指令：',
          ...usable.map(s => `${s.name}：${s.description}`),
        ].join('\n');
      },
    });
  }

  // /skills：列出这个会话能用的技能（与清单同一份），不带参数、不加载
  commands.use
    .command('skills', t('skillsCommandDescription'), { policy: { level: 0, confirm: false } })
    .action(({ session }) => {
      const usable = usableSkills(session.sessionId, session.platform);
      if (usable.length === 0) return t('noUsableSkills');
      return textLines([
        t('usableSkillsHeader', { count: usable.length }),
        ...usable.map(s => t('usableSkillLine', { name: s.name, description: s.description })),
      ]);
    });

  provide.use(skills, service);

  // /clear 与删除会话（都经 memory:clear，删除会话不带类型）：已加载的技能是会话上下文的一部分，随消息历史一起清
  hooks.use.middleware('memory:clear', async (data, next) => {
    if (!data.types || data.types.includes('context')) {
      if (data.scope === 'all') sessionLoaded.clear();
      else if (data.sessionId) sessionLoaded.delete(data.sessionId);
    }
    await next();
  });

  // ── 注册工具分组与工具 ──
  tools.use.registerGroup({
    name: 'skills',
    label: t('groupLabel'),
    summary: t('groupSummary'),
    description: '查询、加载、创建、更新和删除可复用的 Agent Skills（兼容 Anthropic SKILL.md 标准）',
  });

  // 1. load_skill —— 核心：把指定 skill 的 SKILL.md body 注入下一轮上下文；技能清单叫模型直接调它，不折进工具搜索
  tools.use.register({
    policy: { level: 0, confirm: false },
    groups: ['skills'],
    direct: true,
    definition: {
      type: 'function',
      function: {
        name: 'load_skill',
        description:
          '加载指定 skill 的完整 SKILL.md 内容到当前会话上下文。加载后下一次模型调用会自动看到该 skill 的详细指令与附属资源清单（scripts/references/assets）。技能可先用 list_skills 检索；当某个技能的 description 匹配当前任务时调用本工具。已加载的技能合计有上限，超了卸下最久没用的，返回里写明卸了哪个。',
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string', description: '要加载的 skill 名称（必须是已存在的 skill）' },
          },
          required: ['name'],
        },
      },
    },
    handler: async (args, callCtx) => {
      const skillName = String(args.name ?? '').trim();
      if (!skillName) return JSON.stringify({ error: 'name 不能为空' });
      let skill = skillsCache.get(skillName);
      // 若缓存未命中，先 lazy rescan 一次再试
      if (!skill) {
        await rescanSkills();
        skill = skillsCache.get(skillName);
      }
      if (!skill) return JSON.stringify({ error: `skill "${skillName}" 不存在` });
      if (!getAllowedSkills(callCtx?.sessionId, callCtx?.platform).includes(skill)) {
        return JSON.stringify({ error: `skill "${skillName}" 不在这个会话启用的技能里` });
      }
      const sessionId = callCtx?.sessionId;
      if (!sessionId) {
        // 无 sessionId 直接返回 body
        return JSON.stringify({
          ok: true,
          name: skill.name,
          description: skill.description,
          body: skill.body,
          scripts: skill.scripts,
          references: skill.references,
          assets: skill.assets,
        });
      }
      // 有这次调用的模型窗口时按它的上限：单个就超了的不加载，加上之后超了的从最久没用的起卸
      const contextWindow = callCtx.contextWindow;
      if (contextWindow !== undefined && tokensOf(skill) > capOf(contextWindow)) {
        return JSON.stringify({
          error:
            `skill "${skill.name}" 的正文约 ${tokensOf(skill)} token，超过这个会话已加载技能的总量上限 ` +
            `${capOf(contextWindow)} token（这次所用模型窗口的 ${config.loadedMaxRatio}），加载不了。` +
            '可以把细节拆进 references/ 按需读取，让正文变短。',
        });
      }
      service.loadSkillForSession(sessionId, skill.name);
      const loaded = loadedUsable(sessionId, callCtx.platform);
      const kept = new Set(fitting(loaded, contextWindow));
      const unloaded = loaded.filter(name => !kept.has(name));
      for (const name of unloaded) sessionLoaded.get(sessionId)?.delete(name);
      return JSON.stringify({
        ok: true,
        message:
          `skill "${skill.name}" 已激活；详细指令将在下一次模型调用时注入上下文。` +
          (unloaded.length > 0
            ? `已加载的技能合计超过上限，卸下了最久没用的：${unloaded.join('、')}；要用时再调用 load_skill。`
            : ''),
        ...(unloaded.length > 0 && { unloaded }),
        scripts: skill.scripts,
        references: skill.references,
        assets: skill.assets,
      });
    },
  });

  // 2. list_skills —— 按关键词筛选
  tools.use.register({
    policy: { level: 0, confirm: false },
    groups: ['skills'],
    definition: {
      type: 'function',
      function: {
        name: 'list_skills',
        description:
          '列出这个会话启用的 skills，可按关键词模糊匹配 name/description。翻页：下次调用传 offset = 上次 offset + limit，直到 has_more=false。',
        parameters: {
          type: 'object',
          properties: {
            keyword: { type: 'string', description: '可选：name/description 子串模糊匹配（不区分大小写）' },
            limit: { type: 'number', description: '本页最多返回条数，默认 30' },
            offset: { type: 'number', description: '跳过前 N 条用于翻页，默认 0' },
          },
        },
      },
    },
    handler: async (args, callCtx) => {
      // 若缓存为空，先做一次 lazy rescan（覆盖"服务启动后才放入 skill"的场景）
      if (skillsCache.size === 0) await rescanSkills();
      const visible = getAllowedSkills(callCtx?.sessionId, callCtx?.platform);
      const keyword = typeof args.keyword === 'string' ? args.keyword.trim().toLowerCase() : '';
      const filtered = visible.filter(s => {
        if (!keyword) return true;
        return `${s.name} ${s.description}`.toLowerCase().includes(keyword);
      });
      const limit = Math.max(1, Math.floor(Number(args.limit) || 30));
      const offset = Math.max(0, Math.floor(Number(args.offset) || 0));
      const page = filtered.slice(offset, offset + limit);
      return JSON.stringify({
        total: visible.length,
        matched: filtered.length,
        limit,
        offset,
        returned: page.length,
        has_more: offset + page.length < filtered.length,
        skills: page.map(s => ({
          name: s.name,
          description: s.description,
          scripts: s.scripts.length,
          references: s.references.length,
          assets: s.assets.length,
        })),
      });
    },
  });

  /**
   * 写技能目录之前按写它的真实路径交判定：整个内容目录是落点，非全权档要问，关闭档拒。whole 为整个删掉；不许时交回回给模型的话
   */
  async function refusedWrite(callCtx: ToolCallContext, path: string, whole?: true): Promise<string | undefined> {
    const credential = await caps.reach.use.forCall(callCtx);
    const verdict = await credential.require([{ effect: 'write', path, ...(whole && { whole }) }], callCtx.approveFor);
    return verdict.allowed ? undefined : verdict.message;
  }

  /** 改一个已有技能之前：不存在时交回 missing（各工具原来的话），存在时按写它的目录交判定，不许时交回错误 */
  async function stopBeforeWrite(
    callCtx: ToolCallContext,
    name: string,
    missing: string,
    whole?: true,
  ): Promise<string | undefined> {
    const skill = service.getSkill(name);
    if (!skill) return JSON.stringify({ ok: false, message: missing });
    const refused = await refusedWrite(callCtx, skill.path, whole);
    return refused && JSON.stringify({ error: refused });
  }

  // 写入类（建、改、删技能与它的附属文件）：写本机的技能目录，写下的技能构成持久注入面（load_skill 正文注入）。碰本机、
  // 没有范围内门槛，只限 owner；写之前交判定（声明 scoped），问不问看档位与判定，不另声明确认。

  // 3. skill_create
  tools.use.register({
    policy: { level: 'owner', confirm: false },
    scoped: true,
    groups: ['skills'],
    definition: {
      type: 'function',
      function: {
        name: 'skill_create',
        description:
          '创建一个新的 Agent Skill（在技能目录下生成 <name>/SKILL.md 文件夹）。' +
          'name 与 description 必填；description 应包含"何时使用"，模型按它判断要不要加载这个技能。' +
          '可选 files 数组用于一次性写入 scripts/、references/、assets/、LICENSE.txt 等附属资源，' +
          '符合 Anthropic Agent Skills 完整目录结构。',
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'skill 唯一名称' },
            description: {
              type: 'string',
              description: 'skill 描述（含何时使用）。这是 LLM 决定是否激活该 skill 的主要依据。',
            },
            body: { type: 'string', description: 'SKILL.md 正文（markdown 指令）' },
            license: { type: 'string', description: '可选：许可证说明' },
            frontmatter: {
              type: 'object',
              description: '可选：额外 YAML frontmatter 字段（例如 compatibility）。name/description 由专用字段覆盖。',
            },
            files: {
              type: 'array',
              description:
                '可选：附属文件列表，每项 { relPath, content }。relPath 相对 skill 根目录，' +
                '禁止 SKILL.md / 绝对路径 / `..`。典型布局：scripts/run.sh、references/api.md、assets/template.json、LICENSE.txt。',
              items: {
                type: 'object',
                properties: {
                  relPath: { type: 'string', description: '相对 skill 根的路径，如 scripts/run.sh' },
                  content: { type: 'string', description: '文件文本内容' },
                },
                required: ['relPath', 'content'],
              },
            },
          },
          required: ['name', 'description'],
        },
      },
    },
    handler: async (args, callCtx) => {
      try {
        const target = joinUri(skillsDir, sanitizeFolderName(args.name as string));
        const refused = await refusedWrite(callCtx, await storage.resolveLocalPath(target, 'write'));
        if (refused) return JSON.stringify({ error: refused });
        await service.createSkill({
          name: args.name as string,
          description: args.description as string,
          body: args.body as string | undefined,
          license: args.license as string | undefined,
          frontmatter: args.frontmatter as Record<string, unknown> | undefined,
          files: args.files as SkillFileInput[] | undefined,
        });
        return JSON.stringify({ ok: true, message: `技能 "${args.name}" 已创建` });
      } catch (err) {
        return JSON.stringify({ error: err instanceof Error ? err.message : String(err) });
      }
    },
  });

  // 4. skill_update
  tools.use.register({
    policy: { level: 'owner', confirm: false },
    scoped: true,
    groups: ['skills'],
    definition: {
      type: 'function',
      function: {
        name: 'skill_update',
        description: '更新一个已有 skill 的 description / body / license / frontmatter / files。',
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string', description: '要更新的 skill 名称' },
            description: { type: 'string', description: '新的描述' },
            body: { type: 'string', description: '新的 SKILL.md 正文' },
            license: { type: 'string', description: '新的 license' },
            frontmatter: {
              type: 'object',
              description: '额外 frontmatter 字段（覆盖同名旧字段）；name 除外，技能名不可改。',
            },
            files: {
              type: 'array',
              description: '要写入/覆盖的附属文件，每项 { relPath, content }。同名直接覆盖，不存在则新增。',
              items: {
                type: 'object',
                properties: {
                  relPath: { type: 'string' },
                  content: { type: 'string' },
                },
                required: ['relPath', 'content'],
              },
            },
          },
          required: ['name'],
        },
      },
    },
    handler: async (args, callCtx) => {
      try {
        const stop = await stopBeforeWrite(callCtx, args.name as string, 'skill 不存在');
        if (stop) return stop;
        const ok = await service.updateSkill(args.name as string, {
          description: args.description as string | undefined,
          body: args.body as string | undefined,
          license: args.license as string | undefined,
          frontmatter: args.frontmatter as Record<string, unknown> | undefined,
          files: args.files as SkillFileInput[] | undefined,
        });
        return JSON.stringify({ ok, message: ok ? '已更新' : 'skill 不存在' });
      } catch (err) {
        return JSON.stringify({ error: err instanceof Error ? err.message : String(err) });
      }
    },
  });

  // 5. skill_delete：整个删掉技能目录
  tools.use.register({
    policy: { level: 'owner', confirm: false },
    scoped: true,
    groups: ['skills'],
    definition: {
      type: 'function',
      function: {
        name: 'skill_delete',
        description: '删除一个 skill（连同整个文件夹）。',
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string', description: '要删除的 skill 名称' },
          },
          required: ['name'],
        },
      },
    },
    handler: async (args, callCtx) => {
      const stop = await stopBeforeWrite(callCtx, args.name as string, 'skill 不存在', true);
      if (stop) return stop;
      const ok = await service.deleteSkill(args.name as string);
      return JSON.stringify({ ok, message: ok ? '已删除' : 'skill 不存在' });
    },
  });

  // 6. skill_add_file —— 单独添加/覆盖一个附属文件
  tools.use.register({
    policy: { level: 'owner', confirm: false },
    scoped: true,
    groups: ['skills'],
    definition: {
      type: 'function',
      function: {
        name: 'skill_add_file',
        description:
          '为指定 skill 增量写入一个附属文件（scripts/、references/、assets/、LICENSE.txt 等）。' +
          '同名文件会被覆盖；relPath 禁止使用 SKILL.md、绝对路径或 `..`。',
        parameters: {
          type: 'object',
          properties: {
            skill: { type: 'string', description: '目标 skill 名称' },
            relPath: { type: 'string', description: '相对 skill 根的路径，如 scripts/run.sh' },
            content: { type: 'string', description: '文件文本内容' },
          },
          required: ['skill', 'relPath', 'content'],
        },
      },
    },
    handler: async (args, callCtx) => {
      try {
        const stop = await stopBeforeWrite(callCtx, args.skill as string, 'skill 不存在');
        if (stop) return stop;
        const ok = await service.addSkillFile(args.skill as string, {
          relPath: args.relPath as string,
          content: args.content as string,
        });
        return JSON.stringify({ ok, message: ok ? '已写入' : 'skill 不存在' });
      } catch (err) {
        return JSON.stringify({ error: err instanceof Error ? err.message : String(err) });
      }
    },
  });

  // 7. skill_remove_file
  tools.use.register({
    policy: { level: 'owner', confirm: false },
    scoped: true,
    groups: ['skills'],
    definition: {
      type: 'function',
      function: {
        name: 'skill_remove_file',
        description: '删除某 skill 下的一个附属文件（不能是 SKILL.md）。',
        parameters: {
          type: 'object',
          properties: {
            skill: { type: 'string', description: '目标 skill 名称' },
            relPath: { type: 'string', description: '相对 skill 根的路径' },
          },
          required: ['skill', 'relPath'],
        },
      },
    },
    handler: async (args, callCtx) => {
      try {
        const stop = await stopBeforeWrite(callCtx, args.skill as string, 'skill 不存在或文件不存在');
        if (stop) return stop;
        const ok = await service.removeSkillFile(args.skill as string, args.relPath as string);
        return JSON.stringify({ ok, message: ok ? '已删除' : 'skill 不存在或文件不存在' });
      } catch (err) {
        return JSON.stringify({ error: err instanceof Error ? err.message : String(err) });
      }
    },
  });

  // 8. skill_list_files
  tools.use.register({
    policy: { level: 0, confirm: false },
    groups: ['skills'],
    definition: {
      type: 'function',
      function: {
        name: 'skill_list_files',
        description: '列出某 skill 目录下所有附属文件（不含 SKILL.md）的相对路径。',
        parameters: {
          type: 'object',
          properties: {
            skill: { type: 'string', description: '目标 skill 名称' },
          },
          required: ['skill'],
        },
      },
    },
    handler: async args => {
      const files = await service.listSkillFiles(args.skill as string);
      return JSON.stringify({ skill: args.skill, count: files.length, files });
    },
  });

  // 9. skill_read_file
  tools.use.register({
    policy: { level: 0, confirm: false },
    groups: ['skills'],
    definition: {
      type: 'function',
      function: {
        name: 'skill_read_file',
        description: '读取某 skill 下某附属文件的文本内容。二进制文件会按 UTF-8 解码，可能乱码。',
        parameters: {
          type: 'object',
          properties: {
            skill: { type: 'string', description: '目标 skill 名称' },
            relPath: { type: 'string', description: '相对 skill 根的路径' },
          },
          required: ['skill', 'relPath'],
        },
      },
    },
    handler: async (args, callCtx) => {
      try {
        const content = await service.readSkillFile(args.skill as string, args.relPath as string);
        if (content == null) return JSON.stringify({ error: 'skill 不存在或文件不存在' });
        // 读这个会话已加载的技能的附属文件算用过它
        if (sessionLoaded.get(callCtx.sessionId)?.has(args.skill as string))
          touch(callCtx.sessionId, args.skill as string);
        return JSON.stringify({ skill: args.skill, relPath: args.relPath, content });
      } catch (err) {
        return JSON.stringify({ error: err instanceof Error ? err.message : String(err) });
      }
    },
  });

  // 10. skill_rescan —— 手动重新扫描目录（便于外部添加 skill 后无需重启）
  tools.use.register({
    policy: { level: 0, confirm: false },
    groups: ['skills'],
    definition: {
      type: 'function',
      function: {
        name: 'skill_rescan',
        description: '重新扫描 skills 目录（手动添加文件夹后调用）。',
        parameters: { type: 'object', properties: {} },
      },
    },
    handler: async () => {
      await service.rescan();
      return JSON.stringify({ ok: true, count: skillsCache.size });
    },
  });
}
