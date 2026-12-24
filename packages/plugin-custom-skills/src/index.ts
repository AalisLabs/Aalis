// ============================================================
// @aalis/plugin-custom-skills — 用户技能
//
// 用户技能分两级：全局是本插件的内容目录 self:/custom-skills/（数据目录的 self/custom-skills），项目是各项目工作区里的
// .aalis/skills。两级都经 skills:source 交给技能注册表：声明让位（与插件带的技能同名时插件的露出原名），给删除与提升（设置页用）。
// 「技能编写」组的六个工具写这两级：会话在项目工作区里时新建落这个项目，别的落全局；改、删、提升只认这两级里的技能。写之前
// 经 localCall 按要写的每个文件交判定（删除与提升按整个文件夹），过了经本机文件视图写。写完标记来源变动，下一回合重读。
// 激活时建全局目录，项目里的 .aalis/ 只在写技能时随之建出。
// ============================================================

import { Buffer } from 'node:buffer';
import { basename, join } from 'node:path';
import { contributions } from '@aalis/api-contributions';
import { type ReachRequest, reach } from '@aalis/api-reach';
import { sessionManager } from '@aalis/api-session-manager';
import {
  parseSkillMd,
  type SkillInfo,
  type SkillSource,
  skillAlias,
  skills,
  validSkillFields,
} from '@aalis/api-skills';
import { type LocalFiles, localCall, storage } from '@aalis/api-storage';
import { type RegisteredTool, type ToolCallContext, tools } from '@aalis/api-tools';
import type {} from '@aalis/api-webui'; // 加载插件定义的 subsystem 字段声明
import { type BoundOf, definePlugin, optional } from '@aalis/core';
import {
  checkExactRelPath,
  isNotFound,
  moveWithin,
  projectDirs,
  readWithin,
  removeWithin,
  splitFrontmatter,
} from '@aalis/util-content-dirs';
import { stringify as stringifyYaml } from 'yaml';
import { t } from './texts.js';

const GROUP = 'skill-authoring';
const NEXT_TURN = '下一回合生效';

/** 文件名的上限：常见文件系统按 UTF-8 计 255 字节。文件夹名就是整个文件名，后面不再接别的 */
const NAME_MAX_BYTES = 255;
const GRAPHEMES = new Intl.Segmenter('und', { granularity: 'grapheme' });

/**
 * 技能的文件夹名：取名字的前 100 个 UTF-16 码元，再按完整的字（连同组合符号）截到 UTF-8 下不超过 NAME_MAX_BYTES，只留各种文字的
 * 字母（含组合符号）、数字、-、_，别的换成 _。先截再洗：前 100 个码元拆开的半个字符不是字母，随之换成 _；洗只把一个码点换成一个
 * 字节的 _ 或去掉，不会变长，洗完照样不超过上限
 */
function folderOf(name: string): string {
  let head = '';
  let bytes = 0;
  for (const { segment } of GRAPHEMES.segment(name.slice(0, 100))) {
    bytes += Buffer.byteLength(segment);
    if (bytes > NAME_MAX_BYTES) break;
    head += segment;
  }
  const cleaned = head
    .replace(/[^\p{L}\p{M}\p{N}_-]/gu, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '');
  return cleaned || 'skill';
}

const json = JSON.stringify;
/** 报错交给模型的原文 */
const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

const uses = {
  contributions,
  /** 找技能、查撞名、SKILL.md 的大小上限 */
  skills,
  /** 全局目录是内容目录；写经本机文件视图 */
  storage,
  /** 写之前按要写的路径交判定 */
  reach,
  /** 「技能编写」组的工具 */
  tools: optional(tools),
  /** 会话的场所与项目工作区：缺席时只有全局一级 */
  sessionManager: optional(sessionManager),
};

export default definePlugin({
  name: '@aalis/plugin-custom-skills',
  displayName: t('displayName'),
  subsystem: 'skills',
  uses,
  apply: run,
});

async function run(caps: BoundOf<typeof uses>): Promise<void> {
  const content = caps.storage.use.content;
  await content.mkdir('');
  const globalDir = await content.resolveLocalPath('');
  const projects = () =>
    projectDirs(caps.sessionManager.present ? caps.sessionManager.use.listWorkspaces() : [], 'skills');
  /** 这一级的技能目录：不带场所是全局，带的是那个项目的 .aalis/skills */
  const levelDir = (place: string | undefined) =>
    place === undefined ? globalDir : projects().find(project => project.place === place)?.dir;

  const promotionTarget = (dir: string) => join(globalDir, basename(dir));
  let revision = 0;
  const source: SkillSource = {
    get revision() {
      return revision;
    },
    id: 'custom-skills',
    dirs: () => [{ dir: globalDir }, ...projects()],
    yields: true,
    async remove(skillDir) {
      // 注册表只交本来源登记里的技能文件夹：按它取所在的那一级，删限在那一级的目录之下
      const info = caps.skills.use.list().find(each => each.dir === skillDir);
      const root = info && levelDir(info.place);
      if (!root) throw new Error(`${skillDir} 不是用户技能`);
      await enqueue(async () => {
        await currentSkill(info);
        await removeWithin(root, skillDir);
      });
    },
    async promote(skillDir) {
      // 同 skill_promote：全局或任何项目已有同名的不挪；挪限在所在项目那一级的目录之下
      const info = caps.skills.use.list().find(each => each.dir === skillDir);
      const root = info?.place === undefined ? undefined : levelDir(info.place);
      if (!info || !root) throw new Error(`${skillDir} 不是项目里的用户技能`);
      await enqueue(() => promote(info, promotionTarget(info.dir), () => moveWithin(root, skillDir, globalDir)));
    },
  };
  caps.contributions.use.contribute('skills:source', source);
  /** 这份贡献的全局键：注册表里它交的技能的来源 */
  function sourceKey() {
    const handle = caps.contributions.use.collect('skills:source').find(handle => handle.spec === source);
    if (!handle) throw new Error('用户技能来源已撤下');
    return handle.key;
  }

  /** 新建落在哪：会话的场所是登记了目录的项目工作区时落这个项目，别的落全局 */
  function targetOf(sessionId: string): { dir: string; place?: string } {
    const place = caps.sessionManager.present ? caps.sessionManager.use.placeOf(sessionId).key : undefined;
    return projects().find(project => project.place === place) ?? { dir: globalDir };
  }

  // 确认在队列外。新建、提升、删除和文件变更共用一条写链，上一笔失败不影响下一笔。
  let writes = Promise.resolve();
  function enqueue(act: () => Promise<void>) {
    const next = async () => {
      await act();
      revision++;
    };
    writes = writes.then(next, next);
    return writes;
  }

  async function readSkill({ dir, name }: Pick<SkillInfo, 'dir' | 'name'>) {
    const text = await readWithin(dir, 'SKILL.md', caps.skills.use.maxSkillBytes);
    const { fm, body } = parseSkillMd(text);
    return validSkillFields(fm) && fm.name.trim() === name ? { fm, body, text } : undefined;
  }
  async function currentSkill(info: SkillInfo) {
    const current = await readSkill(info);
    if (!current) throw new Error('SKILL.md 文件头无效或技能名不符');
    return current;
  }

  // 注册表下一回合才读到的新增项也参加查重。原名按可见范围判，别名在整张表里保留。
  const additions = new Map<string, Pick<SkillInfo, 'name' | 'dir' | 'place' | 'alias' | 'source'>>();
  async function checkName(name: string, dir: string, place?: string, except?: SkillInfo) {
    const source = sourceKey();
    const alias = skillAlias(name, source, place);
    const listed = caps.skills.use.list();
    for (const info of listed) additions.delete(info.alias);
    for (const info of [...listed, ...additions.values()]) {
      if (info.dir === except?.dir) continue;
      const sameName = info.name === name && (place === undefined || info.place === undefined || info.place === place);
      if (!sameName && info.alias !== name && info.name !== alias && info.alias !== alias) continue;
      // 只核对撞名且注册表还没收录的文件，已移走或换名的文件不占名。
      if (additions.has(info.alias)) {
        const current = await readSkill(info).catch((err: unknown) => {
          if (!isNotFound(err)) throw err;
        });
        if (!current) continue;
      }
      const from = info.place ? `${info.source}，${info.place}` : info.source;
      throw new Error(`已有同名的技能 ${info.name}（来自 ${from}，位于 ${info.dir}），换一个名字`);
    }
    return { name, dir, place, alias, source };
  }

  async function promote(info: SkillInfo, to: string, move: () => Promise<unknown>) {
    await currentSkill(info);
    const entry = await checkName(info.name, to, undefined, info);
    await move();
    additions.set(entry.alias, entry);
  }

  /** 这个会话里按名字找自己目录里的技能；找不到或是别的来源的，交回给模型的话 */
  function own(name: string, sessionId: string, missing: string): { info: SkillInfo } | { stop: string } {
    const info = caps.skills.use.find(name, sessionId);
    if (!info) return { stop: json({ error: missing }) };
    if (info.source !== sourceKey()) return { stop: json({ error: `技能 ${name} 来自 ${info.source}，只读` }) };
    return { info };
  }

  /** 超过 SKILL.md 的大小上限时交回原因 */
  function tooLarge(what: string, text: string): string | undefined {
    const size = Buffer.byteLength(text);
    const max = caps.skills.use.maxSkillBytes;
    return size > max ? `${what} 超出大小上限 ${size}B > ${max}B` : undefined;
  }

  type Attachment = { relPath: string; content: string };
  type SkillFields = {
    description?: string;
    body?: string;
    license?: string;
    frontmatter?: Record<string, unknown>;
    files?: Attachment[];
  };
  /** 附属文件：相对路径校验、不能是 SKILL.md、不超过大小上限 */
  function attached(dir: string, files: Attachment[] = []) {
    const paths = new Set<string>();
    const attachedFiles = files.map(({ relPath, content }) => {
      const rel = checkExactRelPath(relPath);
      const key = rel.normalize('NFD').toUpperCase();
      if (key.split('/')[0] === 'SKILL.MD')
        throw new Error('SKILL.md 经 description、body、frontmatter 写，不当附属文件');
      if (paths.has(key)) throw new Error(`重复的附属文件路径：${rel}`);
      paths.add(key);
      const big = tooLarge(`附属文件 ${rel}`, content);
      if (big) throw new Error(big);
      return { path: join(dir, rel), content };
    });
    for (const path of paths) {
      for (let i = path.indexOf('/'); i >= 0; i = path.indexOf('/', i + 1)) {
        if (paths.has(path.slice(0, i))) throw new Error(`附属文件与目录冲突：${path}`);
      }
    }
    return attachedFiles;
  }

  /** 要碰的目标一起交判定，过了经本机文件视图做 act；不许时抛错，消息是回给模型的话 */
  async function write(
    callCtx: ToolCallContext,
    targets: ReachRequest[],
    act: (files: LocalFiles) => Promise<void>,
  ): Promise<void> {
    const local = await localCall({ reach: caps.reach.use, storage: caps.storage.use }, callCtx);
    const view = await local.open(targets);
    await enqueue(() => act(view));
  }

  /** 新建与更新要写的文件一起判定，排到之后才读当前文件、合并字段和检查冲突。 */
  async function writeSkill(
    callCtx: ToolCallContext,
    { body, description, license, frontmatter, files }: SkillFields,
    target: SkillInfo | Pick<SkillInfo, 'dir' | 'name' | 'place'>,
  ) {
    const { dir, name, place } = target;
    const extra = attached(dir, files);
    const tooLong = body !== undefined && tooLarge('正文', body);
    if (tooLong) throw new Error(tooLong);
    // 给了的说明写错的不为它出卡：没给的留着原来的，这里填一个字
    const given = { description: 'x', ...frontmatter, ...(description !== undefined && { description }), name };
    if (!validSkillFields(given)) throw new Error('name 和 description 必须是非空文字');
    const skillMd = join(dir, 'SKILL.md');
    await write(
      callCtx,
      [{ effect: 'write', path: skillMd }, ...extra.map(({ path }) => ({ effect: 'write' as const, path }))],
      async view => {
        const current = 'alias' in target ? await currentSkill(target) : undefined;
        const entry = current ? undefined : await checkName(name, dir, place);
        // 新建的文件夹已存在（里面没有 SKILL.md 也算，如删技能时留下的附属文件）：不写进去，原有的文件会并进新技能
        if (entry) {
          const taken = await view.stat(dir).then(
            () => true,
            (err: unknown) => {
              if (isNotFound(err)) return false;
              throw err;
            },
          );
          if (taken) throw new Error(`技能文件夹 ${dir} 已存在，换一个名字，或先移走这个文件夹`);
        }
        const was = current && splitFrontmatter(current.text)!.header;
        let header: string;
        if (description !== undefined || license !== undefined || frontmatter !== undefined) {
          const fm: Record<string, unknown> = { ...current?.fm, ...frontmatter, name: current?.fm.name ?? name };
          if (description !== undefined) fm.description = description;
          if (license !== undefined) fm.license = license;
          header = `---\n${stringifyYaml(fm, { lineWidth: 0 })}---`;
        } else header = was!;
        // 没给正文的照原文留着，换行与开头的空行都不动
        const rest =
          body === undefined && was !== undefined
            ? current!.text.slice(was.length)
            : `\n\n${(body ?? '').replace(/^\n+/, '')}`;
        const md = header + rest;
        const big = tooLarge('SKILL.md', md);
        if (big) throw new Error(big);
        // 目标是目录或上级不是目录时，正文与所有附属文件都不写。
        for (const { path } of extra) {
          try {
            if ((await view.stat(path)).isDirectory) throw new Error(`附属文件与目录冲突：${path}`);
          } catch (err) {
            if (!isNotFound(err)) throw err;
          }
        }
        if (md !== current?.text) await view.writeFile(skillMd, md, entry && { exclusive: true });
        if (entry) additions.set(entry.alias, entry);
        for (const { path, content } of extra) await view.writeFile(path, content);
      },
    );
  }

  const fileItems = {
    type: 'array',
    items: {
      type: 'object',
      properties: {
        relPath: { type: 'string', description: '相对技能文件夹的路径，如 scripts/run.sh' },
        content: { type: 'string', description: '文件文本内容' },
      },
      required: ['relPath', 'content'],
    },
  };
  // 写技能是碰本机、写下以后自己生效的内容（load_skill 注入正文）：只限 owner、没有范围内门槛，写之前交判定（声明碰本机的写），
  // 问不问看档位与判定，不另声明确认
  const authoring = {
    policy: { level: 'owner', confirm: false },
    touches: ['local:write'],
    inOrder: true,
    groups: [GROUP],
  } satisfies Pick<RegisteredTool, 'policy' | 'touches' | 'inOrder' | 'groups'>;

  const summary = t('groupSummary');
  caps.tools.use.registerGroup({ name: GROUP, label: t('groupLabel'), summary, description: summary.source });

  caps.tools.use.register({
    ...authoring,
    definition: {
      type: 'function',
      function: {
        name: 'skill_create',
        description:
          '新建一个用户技能（技能文件夹里的 SKILL.md 与附属文件）。会话在项目工作区里时落这个项目的 .aalis/skills，别的落全局；' +
          '落下之后会与看得见它的会话里的同名技能撞上时报错。name 与 description 必填；description 应包含「何时使用」，模型按它' +
          '判断要不要加载这个技能。可选 files 一次写入 scripts/、references/、assets/ 等附属文件。下一回合生效。',
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string', description: '技能名' },
            description: { type: 'string', description: '技能说明（含何时使用），模型据它决定加不加载' },
            body: { type: 'string', description: 'SKILL.md 正文（markdown 指令）' },
            license: { type: 'string', description: '可选：许可证说明' },
            frontmatter: {
              type: 'object',
              description: '可选：额外 YAML frontmatter 字段（例如 compatibility）。name/description 由专用字段覆盖。',
            },
            files: { ...fileItems, description: '可选：附属文件列表。relPath 禁止 SKILL.md、绝对路径与 `..`' },
          },
          required: ['name', 'description'],
        },
      },
    },
    handler: async (args, callCtx) => {
      const { name: input, description, ...fields } = args as SkillFields & { name: string; description: string };
      const name = input.trim();
      const summary = description.trim();
      if (!name || !summary) return json({ error: 'name 和 description 必填' });
      const target = targetOf(callCtx.sessionId);
      const dir = join(target.dir, folderOf(name));
      if (!callCtx.queued) await checkName(name, dir, target.place);
      await writeSkill(callCtx, { ...fields, description: summary }, { dir, name, place: target.place });
      return json({ ok: true, message: `技能「${name}」已创建在 ${dir}，${NEXT_TURN}` });
    },
  });

  caps.tools.use.register({
    ...authoring,
    definition: {
      type: 'function',
      function: {
        name: 'skill_update',
        description:
          '修改一个用户技能的 description / body / license / frontmatter，写入或覆盖附属文件。下一回合生效。',
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string', description: '要修改的技能名（清单里写的名字）' },
            description: { type: 'string', description: '新的说明' },
            body: { type: 'string', description: '新的 SKILL.md 正文' },
            license: { type: 'string', description: '新的许可证说明' },
            frontmatter: {
              type: 'object',
              description: '额外 frontmatter 字段（覆盖同名旧字段）；name 除外，技能名不可改。',
            },
            files: { ...fileItems, description: '要写入或覆盖的附属文件：同名直接覆盖，不存在则新增' },
          },
          required: ['name'],
        },
      },
    },
    handler: async (args, callCtx) => {
      const { name, ...fields } = args as SkillFields & { name: string };
      const found = own(name, callCtx.sessionId, 'skill 不存在');
      if ('stop' in found) return found.stop;
      await writeSkill(callCtx, fields, found.info);
      return json({ ok: true, message: `已更新，${NEXT_TURN}` });
    },
  });

  caps.tools.use.register({
    ...authoring,
    definition: {
      type: 'function',
      function: {
        name: 'skill_delete',
        description: '删除一个用户技能（连同整个文件夹）。下一回合生效。',
        parameters: {
          type: 'object',
          properties: { name: { type: 'string', description: '要删除的技能名（清单里写的名字）' } },
          required: ['name'],
        },
      },
    },
    handler: async (args, callCtx) => {
      const found = own(args.name as string, callCtx.sessionId, 'skill 不存在');
      if ('stop' in found) return found.stop;
      const { dir } = found.info;
      await write(callCtx, [{ effect: 'write', path: dir, whole: true }], async view => {
        await currentSkill(found.info);
        await view.delete(dir).catch((err: unknown) => {
          throw new Error(`删除技能目录失败 ${dir}：${errorText(err)}`);
        });
      });
      return json({ ok: true, message: `已删除，${NEXT_TURN}` });
    },
  });

  caps.tools.use.register({
    ...authoring,
    definition: {
      type: 'function',
      function: {
        name: 'skill_add_file',
        description:
          '给一个用户技能写入一个附属文件（scripts/、references/、assets/、LICENSE.txt 等），同名覆盖；' +
          'relPath 禁止 SKILL.md、绝对路径与 `..`。下一回合生效。',
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string', description: '目标技能名' },
            ...fileItems.items.properties,
          },
          required: ['name', 'relPath', 'content'],
        },
      },
    },
    handler: async (args, callCtx) => {
      const { name, ...input } = args as Attachment & { name: string };
      const found = own(name, callCtx.sessionId, 'skill 不存在');
      if ('stop' in found) return found.stop;
      const [{ path, content }] = attached(found.info.dir, [input]);
      await write(callCtx, [{ effect: 'write', path }], async view => {
        await currentSkill(found.info);
        await view.writeFile(path, content);
      });
      return json({ ok: true, message: `已写入，${NEXT_TURN}` });
    },
  });

  caps.tools.use.register({
    ...authoring,
    definition: {
      type: 'function',
      function: {
        name: 'skill_remove_file',
        description: '删除一个用户技能下的一个附属文件（不能是 SKILL.md）。下一回合生效。',
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string', description: '目标技能名' },
            relPath: { type: 'string', description: '相对技能文件夹的路径' },
          },
          required: ['name', 'relPath'],
        },
      },
    },
    handler: async (args, callCtx) => {
      const { name, relPath } = args as { name: string; relPath: string };
      const missing = 'skill 不存在或文件不存在';
      const found = own(name, callCtx.sessionId, missing);
      if ('stop' in found) return found.stop;
      const rel = checkExactRelPath(relPath);
      if (rel.normalize('NFD').toUpperCase() === 'SKILL.MD') return json({ error: 'SKILL.md 不能当附属文件删' });
      const path = join(found.info.dir, rel);
      let absent = false;
      await write(callCtx, [{ effect: 'write', path, whole: true }], async view => {
        await currentSkill(found.info);
        try {
          if ((await view.stat(path)).isDirectory) throw new Error('不能把目录当作附属文件删除');
          await view.delete(path);
        } catch (err) {
          if (!isNotFound(err)) throw new Error(`删除附属文件失败 ${rel}：${errorText(err)}`);
          absent = true;
        }
      });
      return json(absent ? { error: missing } : { ok: true, message: `已删除，${NEXT_TURN}` });
    },
  });

  caps.tools.use.register({
    ...authoring,
    definition: {
      type: 'function',
      function: {
        name: 'skill_promote',
        description:
          '把当前项目里的一个用户技能挪到全局，所有会话都能用；全局或任何项目已有同名技能时报错。下一回合生效。',
        parameters: {
          type: 'object',
          properties: { name: { type: 'string', description: '要提升的技能名（清单里写的名字）' } },
          required: ['name'],
        },
      },
    },
    handler: async (args, callCtx) => {
      const found = own(args.name as string, callCtx.sessionId, 'skill 不存在');
      if ('stop' in found) return found.stop;
      const { info } = found;
      if (info.place === undefined) return json({ error: `技能 ${info.name} 已经在全局` });
      const to = promotionTarget(info.dir);
      const ends: ReachRequest[] = [
        { effect: 'write', path: info.dir, whole: true },
        { effect: 'write', path: to, whole: true },
      ];
      if (!callCtx.queued) await checkName(info.name, to, undefined, info);
      await write(callCtx, ends, view => promote(info, to, () => view.move(info.dir, to)));
      return json({ ok: true, message: `技能「${info.name}」已挪到 ${to}，${NEXT_TURN}` });
    },
  });
}
