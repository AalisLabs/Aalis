// biome-ignore lint/style/noRestrictedImports: 清单中的真实文件名须原样读取，不能规整空格与反斜杠
import { readFile, realpath, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { PromptContributionView } from '@aalis/api-agent';
import type {} from '@aalis/api-checkpoint'; // 加载 checkpoint:state 贡献点的键
import { commands } from '@aalis/api-commands';
import { contributions } from '@aalis/api-contributions';
import { events } from '@aalis/api-events';
import { hooks } from '@aalis/api-hooks';
import { estimateTextTokens, fitPage } from '@aalis/api-llm';
import type {} from '@aalis/api-memory'; // declaration merging 激活点（memory:clear 钩子）——删掉会丢键类型，不可删
import { reach } from '@aalis/api-reach';
import { isUnfiled, sessionManager } from '@aalis/api-session-manager';
import { layerLabel, type SessionSettingsLayer, sessionSettings } from '@aalis/api-session-settings';
import {
  parseSkillMd,
  type SkillInfo,
  type SkillSource,
  type SkillsService,
  skillAlias,
  skills,
  validSkillFields,
} from '@aalis/api-skills';
import { tools } from '@aalis/api-tools';
import {
  type NoticeHandle,
  type SessionPageContext,
  type StatusValue,
  type TableRow,
  webuiServer,
} from '@aalis/api-webui';
import {
  type BoundOf,
  config,
  definePlugin,
  lifecycle,
  liveConfig,
  logger,
  optional,
  ownHostConfig,
  provide,
  saveFailureText,
} from '@aalis/core';
import { defineConfig } from '@aalis/schema-config';
import { TextError, type TextRef, textLines, textOf, toSource } from '@aalis/schema-i18n';
import { type DirFollower, followDir, isNotFound, listFiles, listFolders, readWithin } from '@aalis/util-content-dirs';
import { t } from './texts.js';

// ════════════════════════════════════════════════════════════
// plugin-skills — 技能注册表（兼容 Anthropic Agent Skills 标准）
//
// 技能由来源经贡献点 skills:source 交来：每个来源交几个技能目录，目录下每个带 SKILL.md 的真实子目录是一个技能，包含：
//   - SKILL.md（必需）：YAML frontmatter（name, description, license?）+ Markdown 正文
//   - scripts/、references/、assets/（可选）：脚本、参考文档、模板与资源
// 本插件只读不写：每次读都同步取一次贡献（撤掉的来源它的技能当场不再出现，新出现的来源排一次扫描）；每个目录先挂监听再扫，
// 变了只重读这一个目录；每回合开始时与 listFresh 时再比对一次快照，监听没挂上的重新挂。同名规则见 api-skills。
//
// 渐进披露三阶段：
//   1. Discovery: 提示词里列出这个会话能用的技能，每个一行「露出的名字：描述」；只在会话看得见 load_skill 时列
//   2. Activation: 调用 load_skill(露出的名字或 alias)
//   3. Execution: SKILL.md 正文注入下一次模型调用，agent 按指令使用 scripts/references
//
// 技能注入总量受模型窗口的 loadedMaxRatio 限制。带窗口激活时超限会卸下最久没用的技能，组装提示时只筛选本次放得下的技能。
//
// 启用哪些技能是按会话字段 enabledSkills（'*' 即全部技能，写名字的管所有同名的，写 alias 的只管那一个），以上三阶段都按调用
// 所在的会话取。/skills 指令列出的与清单同一份。
// ════════════════════════════════════════════════════════════

/** 扫到的一个技能：读一遍目录的结果，重读换新对象 */
interface Skill {
  name: string;
  description: string;
  /** SKILL.md 去掉 frontmatter 后的 markdown 正文 */
  body: string;
  license?: string;
  /** 技能文件夹的真实路径 */
  dir: string;
  /** scripts/ 下的相对路径（不含 scripts/ 前缀），references/、assets/ 同理 */
  scripts: string[];
  references: string[];
  assets: string[];
  other: string[];
}

/** 读一遍目录的结果：读成的技能，与写坏的技能文件夹的原因 */
interface DirRead {
  readonly skills: readonly Skill[];
  readonly invalid: ReadonlyMap<string, string | TextRef>;
}

/** 一个来源的一个技能目录：上一版读成的与跟着它的读 */
interface DirState {
  readonly place?: string;
  /** 上一次读成的；读目录失败时不换 */
  last: DirRead;
  readonly follower: DirFollower;
  /** 撤掉给命令只读的根；只在某个场所可见的目录没登记，没有这一项 */
  readonly unshare?: () => void;
}

interface SourceState {
  readonly key: string;
  readonly spec: SkillSource;
  /** 键是目录接场所键，按 dirs() 的次序 */
  dirs: Map<string, DirState>;
}

/** 已加载技能的总量上限：多少 token，与取它用的占模型窗口的比例 */
interface Cap {
  readonly tokens: number;
  readonly ratio: number;
}

/** 注册表里的一条：对外的 SkillInfo 与读到的技能 */
interface Row {
  readonly info: SkillInfo;
  readonly skill: Skill;
  readonly dirKey: string;
}

// ──────────── 插件元数据 ────────────

const configSchema = defineConfig({
  maxSkillBytes: {
    type: 'number',
    label: t('maxSkillBytesLabel'),
    default: 200_000,
    description: t('maxSkillBytesDescription'),
    live: true,
  },
  maxListed: {
    type: 'number',
    label: t('maxListedLabel'),
    default: 100,
    min: 1,
    integer: true,
    description: t('maxListedDescription'),
    live: true,
  },
  loadedMaxRatio: {
    type: 'number',
    label: t('loadedMaxRatioLabel'),
    default: 0.1,
    min: 0.01,
    max: 0.5,
    description: t('loadedMaxRatioDescription'),
    live: true,
  },
  discoveryEnabled: {
    type: 'boolean',
    label: t('discoveryEnabledLabel'),
    default: true,
    description: t('discoveryEnabledDescription'),
    live: true,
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

/** 报错写进日志与交给模型的原文 */
const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
/** 文件系统把规范等价的两种写法当成同一个文件名，先按 NFD 归一再比 */
const isAttachment = (path: string) => path.normalize('NFD').toUpperCase() !== 'SKILL.MD';
const notAttached = JSON.stringify({ error: '不是附属文件' });

function fileCounts(skill: Skill) {
  return {
    scripts: skill.scripts.length,
    references: skill.references.length,
    assets: skill.assets.length + skill.other.length,
  };
}

// ──────────── 插件入口 ────────────

const uses = {
  /** 技能经 load_skill 加载：它不在时不列技能清单，/skills 也没有能用的技能 */
  tools: optional(tools),
  /** /skills 指令 */
  commands: optional(commands),
  webui: optional(webuiServer),
  /** 每个技能目录登记成给命令只读的根 */
  reach: optional(reach),
  /** 会话的场所：限场所的技能只在场所是它的会话里；缺席时只有处处可见的 */
  sessionManager: optional(sessionManager),
  /** 启用的技能按调用所在的会话读，会话右侧的技能页按层读写它（管理面）：必需，缺席时插件不激活 */
  sessionSettings,
  /** 场所与会话记录上的设置变了：会话右侧的技能页重取 */
  events,
  /** 各项配置都从它现读（按会话字段读它作全局层）：宿主配置文档里本实例的那一段 */
  document: optional(ownHostConfig),
  contributions,
  /** memory:clear 清空会话已加载的技能；agent:turn:before 取各来源的目录、比对、等这个会话看得见的目录读完 */
  hooks,
  /** 关掉各目录的监听 */
  lifecycle,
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
  const live = liveConfig(configSchema, caps);
  const fields = caps.sessionSettings.use.fields(configSchema, caps);

  // ── 收贡献与读目录 ──
  /** 来源：键是贡献的全局键 */
  const sources = new Map<string, SourceState>();
  /** 登记的技能有变（读完一个目录、来源或目录增减）：重算注册表，页面重取 */
  function changed(): void {
    rebuild();
    page.invalidate();
    panel.invalidate();
  }

  /** 读一个技能文件夹；没有 SKILL.md 的不是技能，读不出、超过 maxBytes、经链接指到外面与写坏的抛出原因 */
  async function loadSkill(dir: string, maxBytes: number): Promise<Skill | undefined> {
    let raw: string;
    try {
      raw = await readWithin(dir, 'SKILL.md', maxBytes);
    } catch (err) {
      if (isNotFound(err)) return undefined;
      throw err;
    }
    const { fm, body } = parseSkillMd(raw);
    if (!fm) throw new TextError(t('noFrontmatter'));
    if (!validSkillFields(fm)) throw new TextError(t('missingFields'));
    const skill: Skill = {
      name: fm.name.trim(),
      description: fm.description,
      body,
      ...(typeof fm.license === 'string' && { license: fm.license }),
      dir,
      scripts: [],
      references: [],
      assets: [],
      other: [],
    };
    for (const file of await listFiles(dir)) {
      if (!isAttachment(file)) continue;
      const slash = file.indexOf('/');
      const group = slash < 0 ? '' : file.slice(0, slash);
      if (group === 'scripts' || group === 'references' || group === 'assets') skill[group].push(file.slice(slash + 1));
      else skill.other.push(file);
    }
    return skill;
  }

  /** 读一遍目录；不存在算零个 */
  async function readDir(dir: string): Promise<DirRead> {
    const { maxSkillBytes } = live();
    const skills: Skill[] = [];
    const invalid = new Map<string, string | TextRef>();
    for (const folder of await listFolders(dir)) {
      try {
        const skill = await loadSkill(folder, maxSkillBytes);
        if (skill) skills.push(skill);
      } catch (err) {
        invalid.set(folder, textOf(err));
      }
    }
    return { skills, invalid };
  }

  /**
   * 接上一个目录：跟着它读（每回合开始时与 listFresh 时再比对一次），读成的整体换掉这个目录的技能。
   * 处处可见的目录登记成给命令只读的根。只在某个场所可见的不登记：登记的根不分场所，登记了别的场所的隔离档会话也读得到；
   * 项目的 .aalis/skills 本来就在那个项目的会话的围栏里
   */
  function attachDir(dir: string, place: string | undefined): DirState {
    const state: DirState = {
      ...(place === undefined ? { unshare: caps.reach.use.shareReadRoot(dir) } : { place }),
      last: { skills: [], invalid: new Map() },
      follower: followDir(dir, {
        file: 'SKILL.md',
        includeFiles: true,
        read: () => readDir(dir),
        apply: read => {
          state.last = read;
          changed();
        },
        onError: (kind, err) =>
          logger.warn(
            kind === 'read'
              ? `读技能目录失败，保留上一版的技能 ${dir}：${errorText(err)}`
              : `技能目录的监听出错，下一回合重新挂 ${dir}：${errorText(err)}`,
          ),
      }),
    };
    return state;
  }

  function detachDir(state: DirState): void {
    state.follower.close();
    state.unshare?.();
  }

  /** 按来源此刻的 dirs() 接上多出来的目录、撤下少了的；dirs() 抛错时不动并告警 */
  function refreshDirs(source: SourceState): void {
    let given: ReturnType<SkillSource['dirs']>;
    try {
      given = source.spec.dirs();
    } catch (err) {
      logger.warn(`技能来源 ${source.key} 交目录失败：${errorText(err)}`);
      return;
    }
    const next = new Map<string, DirState>();
    for (const { dir, place } of given) {
      const key = `${dir}\u0000${place ?? ''}`;
      next.set(key, source.dirs.get(key) ?? next.get(key) ?? attachDir(dir, place));
    }
    for (const [key, state] of source.dirs) if (!next.has(key)) detachDir(state);
    const moved = [...next.keys()].join('\n') !== [...source.dirs.keys()].join('\n');
    source.dirs = next;
    if (moved) changed();
  }

  /** 同步取一次贡献：撤掉的来源撤下它的目录，新出现的（或换了一份的）接上 */
  function sync(): void {
    const handles = contributions.use.collect('skills:source');
    const live = new Map(handles.map(handle => [handle.key, handle.spec]));
    for (const [key, source] of sources) {
      if (live.get(key) === source.spec) continue;
      for (const state of source.dirs.values()) detachDir(state);
      sources.delete(key);
      changed();
    }
    for (const [key, spec] of live) {
      if (sources.has(key)) continue;
      const source: SourceState = { key, spec, dirs: new Map() };
      sources.set(key, source);
      refreshDirs(source);
    }
  }

  /** 重取一次贡献与各来源的目录，再把 wanted 选中的各目录比对一次，等有变动的读完 */
  async function settleDirs(wanted: (place: string | undefined) => boolean): Promise<void> {
    sync();
    for (const source of sources.values()) refreshDirs(source);
    const dirs = [...sources.values()].flatMap(source => [...source.dirs.values()]);
    await Promise.all(dirs.filter(({ place }) => wanted(place)).map(({ follower }) => follower.settle()));
  }

  // SKILL.md 的大小上限改了：各目录重读一遍（正读着的读完再读一遍），不等文件变动
  let readUpTo = live().maxSkillBytes;
  caps.document.follow(document =>
    document.watch(() => {
      const { maxSkillBytes } = live();
      if (maxSkillBytes === readUpTo) return;
      readUpTo = maxSkillBytes;
      for (const { dirs } of sources.values()) for (const { follower } of dirs.values()) void follower.reread();
    }),
  );

  // ── 同名规则：次序与露出 ──
  let registered: Row[] = [];
  /** 全部登记，按次序；每次读都先同步取一次贡献 */
  function rows(): Row[] {
    sync();
    return registered;
  }

  /** 按各目录上一次读成的重算全部登记，没登记上的交给提示 */
  function rebuild(): void {
    const invalid = new Map<string, TextRef>();
    /** 使用者改得了的写去改文件；插件包里带的（来源没给删除）改不了，写明是哪个插件 */
    const reject = (key: string, folder: string, reason: string | TextRef) => {
      const plugin = key.slice(0, key.lastIndexOf('/'));
      const editable = sources.get(key)?.spec.remove !== undefined;
      invalid.set(folder, editable ? t('invalidDetail', { reason }) : t('bundledDetail', { plugin, reason }));
    };
    const listed: Array<{ info: Omit<SkillInfo, 'exposed'>; skill: Skill; dirKey: string; yields: boolean }> = [];
    for (const source of [...sources.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))) {
      for (const [dirKey, state] of source.dirs) {
        for (const [folder, reason] of state.last.invalid) reject(source.key, folder, reason);
        for (const skill of state.last.skills) {
          const info = {
            name: skill.name,
            alias: skillAlias(skill.name, source.key, state.place),
            description: skill.description,
            dir: skill.dir,
            ...(state.place !== undefined && { place: state.place }),
            source: source.key,
          };
          listed.push({ info, skill, dirKey, yields: source.spec.yields === true });
        }
      }
    }
    // 先比场所（处处可见的在前），再比让位（没声明的在前）；来源已按全局键排好，同一来源按目录与文件夹的次序（sort 稳定）
    listed.sort(
      (a, b) =>
        Number(a.info.place !== undefined) - Number(b.info.place !== undefined) || Number(a.yields) - Number(b.yields),
    );
    // alias 保留给对应登记，原名与它重合的技能不能占用同一写法。alias 由来源与场所算：同一来源同一场所里同名的 alias 相同，
    // 只收先读到的
    const aliases = new Map(listed.map(({ info }) => [info.alias, info.dir]));
    const global = new Set<string>();
    const scoped = new Map<string, Set<string>>();
    const byAlias = new Map<string, Row>();
    registered = [];
    for (const { info, skill, dirKey } of listed) {
      const other = byAlias.get(info.alias)?.info.dir ?? aliases.get(info.name);
      if (other !== undefined) {
        reject(info.source, info.dir, t('nameTaken', { name: info.name, other }));
        continue;
      }
      const local = info.place === undefined ? undefined : scoped.get(info.place);
      const winner = global.has(info.name) || local?.has(info.name);
      if (!winner) {
        if (info.place === undefined) global.add(info.name);
        else if (local) local.add(info.name);
        else scoped.set(info.place, new Set([info.name]));
      }
      const row: Row = { skill, dirKey, info: { ...info, exposed: winner ? info.alias : info.name } };
      registered.push(row);
      byAlias.set(info.alias, row);
    }
    report(invalid);
  }

  /** 没登记上的技能文件夹各有的提示，与它的说明原文 */
  const notices = new Map<string, { text: string; handle: NoticeHandle }>();
  /** 一个文件夹一条「需要处理」：说明变了的换掉，改好、删掉与来源撤下的撤回，没变的不动 */
  function report(invalid: ReadonlyMap<string, TextRef>): void {
    for (const [folder, { handle }] of notices) {
      if (invalid.has(folder)) continue;
      handle.clear();
      notices.delete(folder);
    }
    for (const [folder, detail] of invalid) {
      const text = toSource(detail);
      if (notices.get(folder)?.text === text) continue;
      const file = join(folder, 'SKILL.md');
      logger.warn(`技能 ${file} 没有登记。${text}`);
      const title = t('invalidTitle', { file });
      const handle = webui.use.notify({ id: `invalid:${folder}`, level: 'action', title, detail });
      notices.set(folder, { text, handle });
    }
  }

  /** 会话的场所键；没有会话管理时为 undefined（只有处处可见的） */
  const placeOf = (sessionId: string) =>
    caps.sessionManager.present ? caps.sessionManager.use.placeOf(sessionId).key : undefined;

  /** 这个会话看得见的登记：处处可见的与场所是它的 */
  function visible(sessionId: string): Row[] {
    const place = placeOf(sessionId);
    return rows().filter(row => row.info.place === undefined || row.info.place === place);
  }

  /** 这个会话里按露出的名字或 alias 找 */
  function find(name: string, sessionId: string): Row | undefined {
    return visible(sessionId).find(row => row.info.exposed === name || row.info.alias === name);
  }
  function findEnabled(name: string, sessionId: string, platform?: string) {
    const row = find(name, sessionId);
    return row && enabledFor(sessionId, platform)(row) ? row : undefined;
  }

  // ── 技能的设置页：列全部登记、标来源，来源给了删除的才能删，限场所、来源给了提升的才能提升到全局 ──
  const rowOf = (dir: string): Row => {
    const row = rows().find(each => each.info.dir === dir);
    if (!row) throw new TextError(t('skillMissing', { name: dir }));
    return row;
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
          const { info, dirKey } = rowOf(rowKey);
          const source = sources.get(info.source);
          if (!source?.spec.remove) throw new TextError(t('readOnly', { name: info.exposed, source: info.source }));
          try {
            await source.spec.remove(info.dir);
          } catch (err) {
            throw new TextError(t('deleteDirFailed', { path: info.dir, error: textOf(err) }));
          }
          // 不等监听：删完就重读它所在的目录，表格当场少这一行
          await sources.get(info.source)?.dirs.get(dirKey)?.follower.reread();
          return t('deleted', { name: info.exposed });
        },
      },
      promoteSkill: {
        label: t('promote'),
        effect: 'write',
        row: true,
        async handler({ rowKey }) {
          const { info } = rowOf(rowKey);
          const source = sources.get(info.source);
          if (!source?.spec.promote || info.place === undefined)
            throw new TextError(t('notPromotable', { name: info.exposed }));
          try {
            await source.spec.promote(info.dir);
          } catch (err) {
            throw new TextError(t('promoteFailed', { name: info.exposed, error: textOf(err) }));
          }
          // 不等监听：挪完就重读这个来源的各个目录，这一行当场换成处处可见的
          await Promise.all([...source.dirs.values()].map(state => state.follower.reread()));
          return t('promoted', { name: info.exposed });
        },
      },
    },
    content: [
      {
        type: 'table',
        id: 'skills',
        rowKey: 'dir',
        empty: t('noSkills'),
        columns: [
          { key: 'name', label: t('name'), primary: true },
          { key: 'description', label: t('description'), kind: 'long-text', primary: true },
          { key: 'source', label: t('source') },
          { key: 'files', label: t('files') },
        ],
        rowActions: [
          { action: 'deleteSkill', visibleWhen: 'removable' },
          { action: 'promoteSkill', visibleWhen: 'promotable' },
        ],
        data: () =>
          rows().map(({ info, skill }) => ({
            dir: info.dir,
            name: info.exposed,
            description: info.description,
            source: info.source,
            files: t('fileCounts', fileCounts(skill)),
            removable: sources.get(info.source)?.spec.remove !== undefined,
            promotable: info.place !== undefined && sources.get(info.source)?.spec.promote !== undefined,
          })),
        detail: [
          {
            type: 'info',
            id: 'skill',
            data({ rowKey }) {
              const { info, skill } = rowOf(rowKey);
              /** 有内容才列：列表按读者语言连起，空的不列 */
              const listed = (label: TextRef, items: readonly string[]) =>
                items.length ? [{ label, value: t('list', { items }) }] : [];
              return [
                { label: t('name'), value: info.name },
                { label: t('alias'), value: info.alias, kind: 'code' as const },
                { label: t('description'), value: info.description },
                ...(skill.license ? [{ label: t('license'), value: skill.license }] : []),
                { label: t('source'), value: info.source },
                ...(info.place ? [{ label: t('place'), value: info.place, kind: 'code' as const }] : []),
                { label: t('location'), value: info.dir, kind: 'code' as const },
                ...listed(t('scripts'), skill.scripts),
                ...listed(t('references'), skill.references),
                ...listed(t('assets'), skill.assets),
                ...listed(t('files'), skill.other),
              ];
            },
          },
          { type: 'markdown', id: 'body', label: t('body'), data: ({ rowKey }) => rowOf(rowKey).skill.body },
        ],
      },
    ],
  });

  // ── 会话右侧的技能页：本会话、场所、全局三个标签，各列这一层看得见的技能，按这一层 enabledSkills 的生效值写状态、写进这一层 ──
  // 停用在 * 下展开成全部登记的 alias（含所有场所的，同「启用的技能」的可选项），在原名下把原名换成同名其余各条的 alias；启用加上
  // alias。展开之后新出现的技能不会自动启用，同多选控件取消一项时存下其余各项。子会话只有本会话一层（各项在建立时写在它自己那一层），
  // 按 id 留下的空记录与还没有场所记录的会话没有场所层，同会话的设置标签
  const SCOPES = ['session', 'place', 'global'] as const;
  type Scope = (typeof SCOPES)[number];
  type Target = { sessionId: string } | { layer: SessionSettingsLayer };
  const admin = caps.sessionSettings.use;
  const self = caps.lifecycle.use.id;
  const ON: StatusValue = { text: t('enabledState') };
  const OFF: StatusValue = { text: t('disabledState'), state: 'inactive' };
  const targetOf = (scope: Scope, sessionId: string): Target | undefined => {
    if (scope === 'session') return { sessionId };
    const sm = caps.sessionManager.present ? caps.sessionManager.use : undefined;
    const session = sm?.getSession(sessionId);
    if (!sm || !session || session.parentId !== undefined) return undefined;
    if (scope === 'global') return { layer: { scope: 'global' } };
    const key = sm.placeOf(sessionId).key;
    return !isUnfiled(session) && sm.getPlace(key) ? { layer: { scope: 'place', key } } : undefined;
  };
  /** 这一层的 enabledSkills：自己写的（value）与解析到这一层为止的生效值 */
  const enabledAt = (target: Target, ctx: SessionPageContext) => {
    const row = admin
      .rows('sessionId' in target ? { ...target, at: { platform: ctx.caller.platform } } : target)
      .find(each => each.plugin === self && each.key === 'enabledSkills');
    return { own: row?.value, enabled: (row?.effective ?? []) as string[] };
  };
  /** 这个标签上看得见的：全局只有处处可见的，另两个是这个会话看得见的 */
  const listedAt = (scope: Scope, sessionId: string) =>
    scope === 'global' ? rows().filter(row => row.info.place === undefined) : visible(sessionId);
  /** 行键是「标签:* 或 alias」：取标签的目标，这个会话没有这一层的回错误 */
  function parse(rowKey: string, ctx: SessionPageContext) {
    const at = rowKey.indexOf(':');
    const scope = SCOPES.find(each => each === rowKey.slice(0, at));
    const target = scope && targetOf(scope, ctx.sessionId);
    if (!scope || !target) throw new TextError(t('noLayer'));
    return { scope, target, rest: rowKey.slice(at + 1) };
  }
  /** 写这一层的 enabledSkills；写进配置文件的全局层落盘失败时回执写明 */
  async function write(target: Target, value: string[] | null) {
    const { saveError } = await admin.update(target, { plugin: self, key: 'enabledSkills', value });
    return saveError === undefined ? undefined : saveFailureText(saveError, 'reload');
  }
  async function switchSkill(rowKey: string, ctx: SessionPageContext, on: boolean) {
    const { scope, target, rest } = parse(rowKey, ctx);
    if (rest === '*') return write(target, on ? ['*'] : []);
    const row = listedAt(scope, ctx.sessionId).find(each => each.info.alias === rest);
    if (!row) throw new TextError(t('skillMissing', { name: rest }));
    const { enabled } = enabledAt(target, ctx);
    if (on) return write(target, [...new Set([...enabled, rest])]);
    const all = rows();
    const expanded = enabled.includes('*')
      ? all.map(each => each.info.alias)
      : enabled.flatMap(each =>
          each === row.info.name
            ? all.filter(other => other.info.name === each).map(other => other.info.alias)
            : [each],
        );
    return write(
      target,
      [...new Set(expanded)].filter(each => each !== rest),
    );
  }
  function skillRows(scope: Scope, ctx: SessionPageContext): TableRow[] {
    const target = targetOf(scope, ctx.sessionId);
    if (!target) return [];
    const { own, enabled } = enabledAt(target, ctx);
    const all = enabled.includes('*');
    const written = own !== undefined;
    return [
      {
        key: `${scope}:*`,
        name: t('allSkills'),
        status: all ? ON : enabled.length > 0 ? { text: t('someEnabled') } : OFF,
        canOn: !all,
        canOff: enabled.length > 0,
        canInherit: written && scope !== 'global',
        canReset: written && scope === 'global',
      },
      ...listedAt(scope, ctx.sessionId).map(({ info }) => {
        const byAlias = !all && enabled.includes(info.alias);
        const byName = !all && !byAlias && enabled.includes(info.name);
        const on = all || byName || byAlias;
        return {
          key: `${scope}:${info.alias}`,
          name: info.exposed,
          status: on ? (byName ? { text: t('enabledByName') } : ON) : OFF,
          source: info.source,
          description: info.description,
          canOn: !on,
          canOff: on,
          canInherit: false,
          canReset: false,
        };
      }),
    ];
  }
  const clearLayer = {
    effect: 'write',
    row: true,
    handler: ({ rowKey, ctx }: { rowKey: string; ctx: SessionPageContext }) => write(parse(rowKey, ctx).target, null),
  } as const;
  const EMPTY: Record<Scope, TextRef> = { session: t('noSkills'), place: t('noPlaceLayer'), global: t('childOnly') };
  const panel = webui.use.definePage({
    key: 'session-skills',
    title: t('skills'),
    icon: 'sparkles',
    placement: 'session',
    actions: {
      skillOn: {
        label: t('enable'),
        effect: 'write',
        row: true,
        handler: ({ rowKey, ctx }) => switchSkill(rowKey, ctx, true),
      },
      skillOff: {
        label: t('disable'),
        effect: 'write',
        row: true,
        handler: ({ rowKey, ctx }) => switchSkill(rowKey, ctx, false),
      },
      skillsInherit: { label: t('inherit'), ...clearLayer },
      skillsReset: { label: t('resetDefault'), ...clearLayer },
    },
    content: {
      tabs: SCOPES.map(scope => ({
        key: scope,
        title: layerLabel(scope),
        content: [
          ...(scope === 'session'
            ? [
                {
                  type: 'markdown' as const,
                  id: 'note-session',
                  data: ({ ctx }: { ctx: SessionPageContext }) =>
                    seesLoadSkill(ctx.sessionId, ctx.caller.platform) ? '' : t('noLoadSkill'),
                },
              ]
            : []),
          {
            type: 'table' as const,
            id: `skills-${scope}`,
            rowKey: 'key',
            empty: EMPTY[scope],
            columns: [
              { key: 'name', label: t('name'), primary: true },
              { key: 'status', label: t('status'), kind: 'status' as const, primary: true },
              { key: 'source', label: t('source') },
              { key: 'description', label: t('description'), kind: 'long-text' as const },
            ],
            rowActions: [
              { action: 'skillOn' as const, visibleWhen: 'canOn' },
              { action: 'skillOff' as const, visibleWhen: 'canOff' },
              { action: 'skillsInherit' as const, visibleWhen: 'canInherit' },
              { action: 'skillsReset' as const, visibleWhen: 'canReset' },
            ],
            data: ({ ctx }: { ctx: SessionPageContext }) => skillRows(scope, ctx),
          },
        ],
      })),
    },
  });
  // 场所与会话记录上的值变了另有事件，插件配置（全局层）变了看宿主配置文档
  caps.events.use.on('session-settings:changed', () => panel.invalidate());
  caps.document.follow(document => document.watch(() => panel.invalidate()));

  // ── session 加载状态 ──
  /** sessionId → 已加载的技能的 alias，按最近一次用过（加载或读它的附属文件）的先后，最久没用的在前 */
  const sessionLoaded = new Map<string, Set<string>>();
  /** 记一次用过：挪到这个会话已加载技能的最近一端 */
  function touch(sessionId: string, alias: string): void {
    const loaded = sessionLoaded.get(sessionId) ?? new Set<string>();
    loaded.delete(alias);
    loaded.add(alias);
    sessionLoaded.set(sessionId, loaded);
  }

  /** 激活块：技能正文加附属资源清单 */
  function activationText({ info, skill }: Row): string {
    const resourceLines: string[] = [];
    if (skill.scripts.length > 0) resourceLines.push(`- scripts/：${skill.scripts.join(', ')}（可用 exec 执行）`);
    if (skill.references.length > 0)
      resourceLines.push(`- references/：${skill.references.join(', ')}（按需读取该文件获取详细参考）`);
    if (skill.assets.length > 0) resourceLines.push(`- assets/：${skill.assets.join(', ')}（模板/资源）`);
    if (skill.other.length) resourceLines.push(`- 附属文件：${skill.other.join(', ')}`);
    const resources =
      resourceLines.length > 0 ? `\n\n附属资源（位于 ${skill.dir}）：\n${resourceLines.join('\n')}` : '';
    return `═══ Skill 已激活：${info.exposed} ═══\n${skill.body}${resources}\n═════════════════════════════`;
  }
  /** 激活块估算的 token：按登记记下，露出名变化后重新估算 */
  const activationTokens = new WeakMap<Row, number>();
  function tokensOf(row: Row): number {
    let tokens = activationTokens.get(row);
    if (tokens === undefined) {
      tokens = estimateTextTokens(activationText(row));
      activationTokens.set(row, tokens);
    }
    return tokens;
  }

  /** 已加载技能的总量上限（token）：模型窗口的 loadedMaxRatio；没给窗口时没有上限。一次加载、一次组装各取一次 */
  function capOf(contextWindow: number | undefined): Cap | undefined {
    if (contextWindow === undefined) return undefined;
    const { loadedMaxRatio: ratio } = live();
    return { tokens: Math.floor(contextWindow * ratio), ratio };
  }

  /**
   * 这个会话已加载、此刻能用（见 usableSkills）的技能，最久没用的在前。停用了的与此刻不在登记里的（来源在重载、目录还没读完，
   * 技能文件夹删了）记录留着，不注入、不占上限，再启用、alias 不变地回来时照常
   */
  function loadedUsable(sessionId: string, platform: string | undefined): Row[] {
    const usable = new Map(usableSkills(sessionId, platform).map(row => [row.info.alias, row]));
    return [...(sessionLoaded.get(sessionId) ?? [])].flatMap(alias => usable.get(alias) ?? []);
  }

  /** 单个就超过上限的：写明超了多少、怎么办。放得下的、没有上限的为 undefined */
  function overCap(row: Row, cap: Cap | undefined): string | undefined {
    if (!cap || tokensOf(row) <= cap.tokens) return undefined;
    return (
      `skill「${row.info.exposed}」的正文约 ${tokensOf(row)} token，超过这个会话已加载技能的总量上限 ` +
      `${cap.tokens} token（这次所用模型窗口的 ${cap.ratio}），加载不了。` +
      '可以把细节拆进 references/ 按需读取，让正文变短。'
    );
  }

  /** 已加载的（最久没用的在前）里放得下的：从最近用过的往前数，单个就超了的跳过，合计超了就停。没有上限时是全部 */
  function fitting(loaded: Row[], cap: Cap | undefined): Set<Row> {
    if (!cap) return new Set(loaded);
    const kept = new Set<Row>();
    let left = cap.tokens;
    for (const row of loaded.toReversed()) {
      if (overCap(row, cap)) continue;
      left -= tokensOf(row);
      if (left < 0) break;
      kept.add(row);
    }
    return kept;
  }

  /**
   * load_skill 与 /skills 共用，交回合计超了卸下的技能，最久没用的排在前面。单个就超了的不占合计，不卸：正文的位置已写明放不下，
   * 换成窗口大的模型时照常生效
   */
  function activate(row: Row, sessionId: string, platform: string | undefined, cap?: Cap): Row[] {
    touch(sessionId, row.info.alias);
    contributeActivation(row.info.alias);
    if (!cap) return [];
    const loaded = loadedUsable(sessionId, platform);
    const kept = fitting(loaded, cap);
    const unloaded = loaded.filter(each => !kept.has(each) && !overCap(each, cap));
    for (const each of unloaded) sessionLoaded.get(sessionId)?.delete(each.info.alias);
    if (unloaded.length) releaseUnused();
    return unloaded;
  }

  // ── 这个会话启用的技能：按调用所在的会话取 enabledSkills 的生效值（没有会话时取全局层），'*' 即全部 ──
  function enabledFor(sessionId: string, platform: string | undefined) {
    const enabled = new Set(fields.get(sessionId, { platform }).enabledSkills);
    return ({ info }: Row) => enabled.has('*') || enabled.has(info.name) || enabled.has(info.alias);
  }

  /** 会话选的工具里有 load_skill：工具服务在、分组与开关选上了它 */
  function seesLoadSkill(sessionId: string, platform: string | undefined): boolean {
    if (!tools.present) return false;
    const definitions = tools.use.getDefinitions({ selection: tools.use.selectionOf(sessionId, platform) });
    return definitions.some(d => d.function.name === 'load_skill');
  }

  const enabledSkills = (id: string, platform?: string) => visible(id).filter(enabledFor(id, platform));
  /** 清单与 /skills 只列会话能用 load_skill 加载的技能 */
  const usableSkills = (id: string, platform?: string) =>
    seesLoadSkill(id, platform) ? enabledSkills(id, platform) : [];

  // ── 注入源标记 ──
  const DISCOVERY_SOURCE = 'skills-discovery';
  const ACTIVATION_SOURCE_PREFIX = 'skills-activation:';

  // 一项登记供所有加载它的会话共用，最后一个使用者卸下时撤回。
  const activations = new Map<string, () => void>();
  function releaseUnused() {
    const unused = new Map(activations);
    for (const [id, loaded] of sessionLoaded) {
      if (!loaded.size) sessionLoaded.delete(id);
      for (const alias of loaded) unused.delete(alias);
    }
    for (const [alias, release] of unused) {
      release();
      activations.delete(alias);
    }
  }
  // 组装器每次组装新建一份消息快照，同一次组装的各条 build 拿到同一个数组：按它取，每次组装只筛选、按窗口裁剪一次。
  const perPrompt = new WeakMap<PromptContributionView['messages'], Map<string, string>>();
  function contributeActivation(alias: string): void {
    if (activations.has(alias)) return;
    // 局部键不能带斜杠，先转义百分号以保持一一对应。
    const localId = ACTIVATION_SOURCE_PREFIX + alias.replaceAll('%', '%25').replaceAll('/', '%2F');
    const release = contributions.use.contribute('agent:prompt', {
      id: localId,
      anchor: 'knowledge',
      rebuildEachCall: true,
      build(view) {
        // 只放这个会话能用的，按这次调用的窗口只放最近用过、放得下的几个；没放的（加载时没有窗口可比，或换了窗口小的模型）写明
        // 是哪一种：指令已经回了「已加载」，不说的话谁也不知道它没生效
        if (!view.sessionId) return null;
        let blocks = perPrompt.get(view.messages);
        if (!blocks) {
          const loaded = loadedUsable(view.sessionId, view.platform);
          const cap = capOf(view.contextWindow);
          const kept = fitting(loaded, cap);
          blocks = new Map(
            loaded.map(row => [
              row.info.alias,
              kept.has(row)
                ? activationText(row)
                : (overCap(row, cap) ??
                  `skill「${row.info.exposed}」这次没有放进来：已加载的技能合计超过总量上限，先放了最近用过的。要用它时再调用 load_skill。`),
            ]),
          );
          perPrompt.set(view.messages, blocks);
        }
        return blocks.get(alias) ?? null;
      },
    });
    activations.set(alias, release);
  }

  // 加载着的技能作为会话状态交给检查点，回滚对话时跟着回去（次序即用过的先后）
  contributions.use.contribute('checkpoint:state', {
    id: 'loaded',
    read: sessionId => [...(sessionLoaded.get(sessionId) ?? [])],
    write(sessionId, value) {
      const loaded = new Set((value ?? []) as string[]);
      sessionLoaded.set(sessionId, loaded);
      for (const alias of loaded) contributeActivation(alias);
      releaseUnused();
    },
  });

  // 收到之后就有的来源：等它们的目录第一遍读完，再登记下面的两项贡献（「启用的技能」的可选项、技能清单）、/skills 指令、服务、
  // 钩子与工具，它们对外时技能表已读好。两个页面与会话状态（checkpoint:state）在上面已登记，读完之前就对外。之后才出现的来源
  // 在下一次读时接上，读完才出现
  sync();
  await Promise.all(
    [...sources.values()].flatMap(source => [...source.dirs.values()].map(state => state.follower.ready)),
  );
  // 给命令只读的根随激活关闭由门面撤回，这里只关监听
  caps.lifecycle.use.onDispose(() => {
    for (const source of sources.values()) for (const state of source.dirs.values()) state.follower.close();
  });

  // 「启用的技能」下拉的可选项：'*'（全部技能）在前，其余每条登记一项，值是 alias，说明写技能的说明与来源
  contributions.use.contribute('webui:options', {
    id: 'skills',
    list: () => [
      { value: '*', label: t('allSkills') },
      ...rows().map(({ info }) => ({
        value: info.alias,
        label: info.name,
        description: t('optionDescription', { description: info.description, source: info.source }),
      })),
    ],
  });

  // ── Discovery: agent:prompt 贡献（knowledge 槽）列出这个会话能用的技能，每个一行「露出的名字：描述」，描述照技能写的原样；
  // 最多列 maxListed 个，其余由她用 list_skills 查；关了 discoveryEnabled 的不列 ──
  contributions.use.contribute('agent:prompt', {
    id: DISCOVERY_SOURCE,
    rebuildEachCall: true,
    anchor: 'knowledge',
    build(view) {
      const { discoveryEnabled, maxListed } = live();
      if (!discoveryEnabled || !view.sessionId || !view.tools.has('load_skill')) return null;
      const usable = enabledSkills(view.sessionId, view.platform);
      if (usable.length === 0) return null;
      const more = usable.length - maxListed;
      return [
        '可用的技能（名称：描述）。任务用得上某个技能时，先调用 load_skill(name) 加载它的完整指令：',
        ...usable.slice(0, maxListed).map(({ info }) => `${info.exposed}：${info.description}`),
        ...(more > 0 ? [`另有 ${more} 个没有列出，用 list_skills 按关键词查。`] : []),
      ].join('\n');
    },
  });

  // /skills：不带参数列出这个会话能用的技能（与清单同一份）；带名字的加载它（只认列出的那些，与 load_skill 同一份），名字后面还有话
  // 的让这条消息以那段话接着往下走。不排队：接着走的那条按到的先后进这个会话
  commands.use
    .command('skills [name:string] [message:raw]', t('skillsCommandDescription'), {
      policy: { level: 0, confirm: false },
      immediate: true,
    })
    .argument('name', t('skillsNameArgument'))
    .argument('message', t('skillsMessageArgument'))
    .action(({ session: { sessionId, platform } }, name, message) => {
      if (name === undefined) {
        const usable = usableSkills(sessionId, platform);
        if (usable.length === 0) return t('noUsableSkills');
        return textLines([
          t('usableSkillsHeader', { count: usable.length }),
          ...usable.map(({ info }) => t('usableSkillLine', { name: info.exposed, description: info.description })),
        ]);
      }
      const canLoad = seesLoadSkill(sessionId, platform);
      const row = findEnabled(String(name), sessionId, platform);
      if (!canLoad || !row) return t('unknownSkill', { name: String(name), prefix: commands.use.prefix });
      activate(row, sessionId, platform);
      return message === undefined ? t('skillLoaded', { name: row.info.exposed }) : { continueWith: String(message) };
    });

  const service: SkillsService = {
    get maxSkillBytes() {
      return live().maxSkillBytes;
    },
    list: () => rows().map(row => row.info),
    async listFresh() {
      await settleDirs(() => true);
      return service.list();
    },
    find: (name, sessionId) => find(name, sessionId)?.info,
  };
  provide.use(skills, service);

  // 回合开始：重取各来源的目录，等这个会话看得见的读完，新出现的来源与目录在这一回合就有
  hooks.use.middleware('agent:turn:before', async (data, next) => {
    const place = placeOf(data.sessionId);
    await settleDirs(at => at === undefined || at === place);
    await next();
  });

  // /clear 与删除会话（都经 memory:clear，删除会话不带类型）：已加载的技能是会话上下文的一部分，随消息历史一起清
  hooks.use.middleware('memory:clear', async (data, next) => {
    if (!data.types || data.types.includes('context')) {
      if (data.scope === 'all') sessionLoaded.clear();
      else if (data.sessionId) sessionLoaded.delete(data.sessionId);
      releaseUnused();
    }
    await next();
  });

  // ── 「使用」组的工具：查、加载技能与读它的附属文件 ──
  const summary = t('groupSummary');
  tools.use.registerGroup({ name: 'skills', label: t('groupLabel'), summary, description: summary.source });

  // 1. load_skill —— 核心：把指定技能的 SKILL.md 正文注入下一次模型调用上下文；技能清单叫模型直接调它，不折进工具搜索
  tools.use.register({
    policy: { level: 0, confirm: false },
    groups: ['skills'],
    direct: true,
    definition: {
      type: 'function',
      function: {
        name: 'load_skill',
        description:
          '加载指定 skill 的完整 SKILL.md 内容到当前会话上下文。加载后下一次模型调用会自动看到该 skill 的详细指令与附属资源清单。技能可先用 list_skills 检索；当某个技能的 description 匹配当前任务时调用本工具。已加载的技能合计有上限，超了卸下最久没用的，返回里写明卸了哪个。',
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string', description: '要加载的 skill 名称（清单里写的名字）' },
          },
          required: ['name'],
        },
      },
    },
    handler: async (args, callCtx) => {
      const name = (args.name as string).trim();
      if (!name) return JSON.stringify({ error: 'name 不能为空' });
      const { sessionId, platform } = callCtx;
      const row = find(name, sessionId);
      if (!row) return JSON.stringify({ error: `skill「${name}」不存在` });
      if (!enabledFor(sessionId, platform)(row)) {
        return JSON.stringify({ error: `skill「${name}」不在这个会话启用的技能里` });
      }
      const { skill } = row;
      // 有这次调用的模型窗口时按它的上限：单个就超了的不加载，加上之后超了的从最久没用的起卸
      const cap = capOf(callCtx.contextWindow);
      const tooLong = overCap(row, cap);
      if (tooLong) return JSON.stringify({ error: tooLong });
      const unloadedNames = activate(row, sessionId, platform, cap).map(each => each.info.exposed);
      return JSON.stringify({
        ok: true,
        message:
          `skill「${name}」已激活，详细指令将在下一次模型调用时注入上下文。` +
          (unloadedNames.length > 0
            ? `已加载的技能合计超过上限，卸下了最久没用的：${unloadedNames.join('、')}；要用时再调用 load_skill。`
            : ''),
        ...(unloadedNames.length > 0 && { unloaded: unloadedNames }),
        scripts: skill.scripts,
        references: skill.references,
        assets: skill.assets,
        other: skill.other,
      });
    },
  });

  // 2. list_skills —— 按关键词筛选
  tools.use.register({
    policy: { level: 0, confirm: false },
    parallel: true,
    groups: ['skills'],
    definition: {
      type: 'function',
      function: {
        name: 'list_skills',
        description:
          '列出这个会话启用的 skills，可按关键词模糊匹配 name/description。一页放不下时少给几个。翻页：下次调用传 offset = 上次结果的 next_offset，直到 has_more=false。',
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
      const {
        keyword: query = '',
        limit: size = 0,
        offset: start = 0,
      } = args as {
        keyword?: string;
        limit?: number;
        offset?: number;
      };
      if (!Number.isFinite(size) || !Number.isFinite(start))
        return JSON.stringify({ error: 'limit、offset 须为有限数' });
      const enabled = enabledSkills(callCtx.sessionId, callCtx.platform);
      const keyword = query.trim().toLowerCase();
      const filtered = enabled.filter(
        ({ info }) => !keyword || `${info.exposed} ${info.description}`.toLowerCase().includes(keyword),
      );
      const limit = Math.max(1, Math.floor(size || 30));
      const offset = Math.max(0, Math.floor(start));
      return fitPage(filtered, { offset, limit, maxTokens: callCtx.resultMaxTokens }, (given, paging) => ({
        total: enabled.length,
        ...paging,
        skills: given.map(({ info, skill }) => ({
          name: info.exposed,
          description: info.description,
          source: info.source,
          ...fileCounts(skill),
        })),
      }));
    },
  });

  // 3. skill_list_files
  tools.use.register({
    policy: { level: 0, confirm: false },
    parallel: true,
    groups: ['skills'],
    definition: {
      type: 'function',
      function: {
        name: 'skill_list_files',
        description: '列出某 skill 目录下所有附属文件（不含 SKILL.md）的相对路径。',
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string', description: '目标 skill 名称' },
          },
          required: ['name'],
        },
      },
    },
    handler: async (args, callCtx) => {
      const name = args.name as string;
      const row = findEnabled(name, callCtx.sessionId, callCtx.platform);
      const files = row ? (await listFiles(row.info.dir)).filter(isAttachment) : [];
      return JSON.stringify({ name, count: files.length, files });
    },
  });

  // 4. skill_read_file：真实路径落在技能文件夹外的拒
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
            name: { type: 'string', description: '目标 skill 名称' },
            relPath: { type: 'string', description: '相对 skill 根的路径' },
          },
          required: ['name', 'relPath'],
        },
      },
    },
    handler: async (args, callCtx) => {
      const { name, relPath } = args as { name: string; relPath: string };
      const row = findEnabled(name, callCtx.sessionId, callCtx.platform);
      if (!row) return JSON.stringify({ error: 'skill 不存在或文件不存在' });
      let content: string;
      try {
        if (!isAttachment(relPath) || !(await listFiles(row.info.dir)).includes(relPath)) return notAttached;
        const path = join(await realpath(row.info.dir), relPath);
        if ((await realpath(path)) !== path || !(await stat(path)).isFile()) return notAttached;
        content = await readFile(path, 'utf8');
      } catch (err) {
        return JSON.stringify({ error: isNotFound(err) ? 'skill 不存在或文件不存在' : errorText(err) });
      }
      // 读这个会话已加载的技能的附属文件算用过它
      if (sessionLoaded.get(callCtx.sessionId)?.has(row.info.alias)) touch(callCtx.sessionId, row.info.alias);
      return JSON.stringify({ name, relPath, content });
    },
  });
}
