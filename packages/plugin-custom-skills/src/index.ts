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
import { parseSkillMd, type SkillInfo, type SkillSource, skills, validSkillFields } from '@aalis/api-skills';
import { type LocalFiles, localCall, storage } from '@aalis/api-storage';
import { type RegisteredTool, type ToolCallContext, tools } from '@aalis/api-tools';
import type {} from '@aalis/api-webui'; // 加载插件定义的 subsystem 字段声明
import { type BoundOf, definePlugin, optional } from '@aalis/core';
import { checkRelPath, isNotFound, moveWithin, projectDirs, readWithin, removeWithin } from '@aalis/util-content-dirs';
import { stringify as stringifyYaml } from 'yaml';
import { t } from './texts.js';

const GROUP = 'skill-authoring';
const NEXT_TURN = '下一回合生效';

/** 技能的文件夹名：只留 ASCII 字母数字、-、_ 与中文，别的换成 _ */
function folderOf(name: string): string {
  const cleaned = name
    .replace(/[^a-zA-Z0-9_\-一-鿿]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 100);
  return cleaned || 'skill';
}

/** 生成 SKILL.md：frontmatter 去掉空值（undefined、null、空数组）后接正文 */
function buildSkillMd(fm: Record<string, unknown>, body: string): string {
  const clean = Object.fromEntries(
    Object.entries(fm).filter(([, v]) => v !== undefined && v !== null && !(Array.isArray(v) && v.length === 0)),
  );
  return `---\n${stringifyYaml(clean, { lineWidth: 0 }).trimEnd()}\n---\n\n${body.replace(/^\n+/, '')}`;
}

const json = (value: unknown) => JSON.stringify(value);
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
      await removeWithin(root, skillDir);
    },
    async promote(skillDir) {
      // 同 skill_promote：全局或任何项目已有同名的不挪；挪限在所在项目那一级的目录之下
      const info = caps.skills.use.list().find(each => each.dir === skillDir);
      const root = info?.place === undefined ? undefined : levelDir(info.place);
      if (!info || !root) throw new Error(`${skillDir} 不是项目里的用户技能`);
      const clashing = clash(info.name, undefined, info);
      if (clashing) throw new Error(clashText(clashing));
      await moveWithin(root, skillDir, globalDir);
    },
  };
  caps.contributions.use.contribute('skills:source', source);
  /** 这份贡献的全局键：注册表里它交的技能的来源 */
  const sourceKey = () => caps.contributions.use.collect('skills:source').find(handle => handle.spec === source)?.key;

  /** 新建落在哪：会话的场所是登记了目录的项目工作区时落这个项目，别的落全局 */
  function targetOf(sessionId: string): { dir: string; place?: string } {
    const place = caps.sessionManager.present ? caps.sessionManager.use.placeOf(sessionId).key : undefined;
    return projects().find(project => project.place === place) ?? { dir: globalDir };
  }

  /** 落到 place 这一级之后会与之撞名的登记（except 除外）：落全局的看全部同名的，落项目的看处处可见的与这个项目的 */
  const clash = (name: string, place: string | undefined, except?: SkillInfo) =>
    caps.skills.use
      .list()
      .find(
        info =>
          info.dir !== except?.dir &&
          (info.alias === name ||
            (info.name === name && (place === undefined || info.place === undefined || info.place === place))),
      );
  const clashText = (info: SkillInfo) =>
    `已有同名的技能 ${info.name}（来自 ${info.source}${info.place ? `，${info.place}` : ''}，位于 ${info.dir}），换一个名字`;

  /** 这个会话里按名字找自己目录里的技能；找不到或是别的来源的，交回给模型的话 */
  function own(name: unknown, sessionId: string, missing: string): { info: SkillInfo } | { stop: string } {
    if (typeof name !== 'string') throw new Error('技能名须为文字');
    const info = caps.skills.use.find(name, sessionId);
    if (!info) return { stop: json({ ok: false, message: missing }) };
    if (info.source !== sourceKey()) return { stop: json({ error: `技能 ${name} 来自 ${info.source}，只读` }) };
    return { info };
  }

  /** 超过 SKILL.md 的大小上限时交回原因 */
  function tooLarge(what: string, text: string): string | undefined {
    const size = Buffer.byteLength(text);
    const max = caps.skills.use.maxSkillBytes;
    return size > max ? `${what} 超出大小上限 ${size}B > ${max}B` : undefined;
  }

  /** 附属文件：相对路径校验、不能是 SKILL.md、不超过大小上限 */
  function attached(files: unknown): Array<{ rel: string; content: string }> {
    if (files === undefined) return [];
    if (!Array.isArray(files)) throw new Error('files 要是 { relPath, content } 的数组');
    const paths = new Set<string>();
    const attachedFiles = files.map(file => {
      if (typeof file?.relPath !== 'string' || typeof file.content !== 'string')
        throw new Error('附属文件的 relPath 与 content 必须是字符串');
      const rel = checkRelPath(file.relPath);
      if (rel.split('/')[0].toUpperCase() === 'SKILL.MD')
        throw new Error('SKILL.md 经 description、body、frontmatter 写，不当附属文件');
      if (paths.has(rel)) throw new Error(`重复的附属文件路径：${rel}`);
      paths.add(rel);
      const content = file.content;
      const big = tooLarge(`附属文件 ${rel}`, content);
      if (big) throw new Error(big);
      return { rel, content };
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
    await act(await local.open(targets));
    revision++;
  }

  function fields(args: Record<string, unknown>) {
    const { body, license, frontmatter } = args;
    if (body !== undefined && typeof body !== 'string') throw new Error('body 须为文字');
    if (license !== undefined && typeof license !== 'string') throw new Error('license 须为文字');
    if (frontmatter !== undefined && (!frontmatter || typeof frontmatter !== 'object' || Array.isArray(frontmatter)))
      throw new Error('frontmatter 须为对象');
    return { body, license, frontmatter };
  }

  /** 写 SKILL.md 与附属文件：每个文件各交一项写；exclusive 为新建，SKILL.md 已在时报错 */
  function writeSkill(
    callCtx: ToolCallContext,
    dir: string,
    md: string,
    files: unknown,
    exclusive?: true,
  ): Promise<void> {
    const big = tooLarge('SKILL.md', md);
    if (big) throw new Error(big);
    const extra = attached(files).map(({ rel, content }) => ({ path: join(dir, rel), content }));
    const skillMd = join(dir, 'SKILL.md');
    return write(
      callCtx,
      [{ effect: 'write', path: skillMd }, ...extra.map(({ path }) => ({ effect: 'write' as const, path }))],
      async view => {
        // 目标是目录或上级不是目录时，正文与所有附属文件都不写。
        for (const { path } of extra) {
          try {
            if ((await view.stat(path)).isDirectory) throw new Error(`附属文件与目录冲突：${path}`);
          } catch (err) {
            if (!isNotFound(err)) throw err;
          }
        }
        await view.writeFile(skillMd, md, exclusive && { exclusive });
        for (const { path, content } of extra) await view.writeFile(path, content);
      },
    );
  }

  // 同一目录的更新从读文件起排队，按目录区分同名技能与同一技能的不同写法。
  const updates = new Map<string, Promise<void>>();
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
    groups: [GROUP],
  } satisfies Pick<RegisteredTool, 'policy' | 'touches' | 'groups'>;

  caps.tools.use.registerGroup({
    name: GROUP,
    label: t('groupLabel'),
    summary: t('groupSummary'),
    description: '新建、修改、删除用户技能与它的附属文件，把项目里的技能提升到全局',
  });

  caps.tools.use.register({
    ...authoring,
    definition: {
      type: 'function',
      function: {
        name: 'skill_create',
        description:
          '新建一个用户技能（技能文件夹里的 SKILL.md 与附属文件）。会话在项目工作区里时落这个项目的 .aalis/skills，别的落全局；' +
          '落下之后会与看得见它的会话里的同名技能撞上时报错。name 与 description 必填；description 应包含"何时使用"，模型按它' +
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
      try {
        if (!validSkillFields(args)) return json({ error: 'name 和 description 必填' });
        const { body, license, frontmatter } = fields(args);
        const name = args.name.trim();
        const description = args.description.trim();
        const target = targetOf(callCtx.sessionId);
        const clashing = clash(name, target.place);
        if (clashing) return json({ error: clashText(clashing) });
        const fm = {
          ...frontmatter,
          name,
          description,
          ...(license !== undefined && { license }),
        };
        const md = buildSkillMd(fm, body ?? '');
        const dir = join(target.dir, folderOf(name));
        await writeSkill(callCtx, dir, md, args.files, true);
        return json({ ok: true, message: `技能 "${name}" 已创建在 ${dir}，${NEXT_TURN}` });
      } catch (err) {
        return json({ error: errorText(err) });
      }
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
      try {
        const found = own(args.name, callCtx.sessionId, 'skill 不存在');
        if ('stop' in found) return found.stop;
        const { info } = found;
        const { body, license, frontmatter } = fields(args);
        const previous = updates.get(info.dir);
        let release!: () => void;
        const current = new Promise<void>(resolve => {
          release = resolve;
        });
        updates.set(info.dir, current);
        await previous;
        try {
          const old = parseSkillMd(await readWithin(info.dir, 'SKILL.md', caps.skills.use.maxSkillBytes));
          if (!validSkillFields(old.fm) || old.fm.name.trim() !== info.name)
            throw new Error('SKILL.md 文件头无效或技能名不符');
          const fm: Record<string, unknown> = { ...old.fm, ...frontmatter, name: info.name };
          if (args.description !== undefined) fm.description = args.description;
          if (license !== undefined) fm.license = license;
          if (!validSkillFields(fm)) return json({ error: 'name 和 description 必须是非空文字' });
          await writeSkill(callCtx, info.dir, buildSkillMd(fm, body ?? old.body), args.files);
        } finally {
          release();
          if (updates.get(info.dir) === current) updates.delete(info.dir);
        }
        return json({ ok: true, message: `已更新，${NEXT_TURN}` });
      } catch (err) {
        return json({ error: errorText(err) });
      }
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
      try {
        const found = own(args.name, callCtx.sessionId, 'skill 不存在');
        if ('stop' in found) return found.stop;
        const { dir } = found.info;
        await write(callCtx, [{ effect: 'write', path: dir, whole: true }], async view => {
          await view.delete(dir).catch((err: unknown) => {
            throw new Error(`删除技能目录失败 ${dir}: ${errorText(err)}`);
          });
        });
        return json({ ok: true, message: `已删除，${NEXT_TURN}` });
      } catch (err) {
        return json({ error: errorText(err) });
      }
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
            skill: { type: 'string', description: '目标技能名' },
            relPath: { type: 'string', description: '相对技能文件夹的路径，如 scripts/run.sh' },
            content: { type: 'string', description: '文件文本内容' },
          },
          required: ['skill', 'relPath', 'content'],
        },
      },
    },
    handler: async (args, callCtx) => {
      try {
        const found = own(args.skill, callCtx.sessionId, 'skill 不存在');
        if ('stop' in found) return found.stop;
        const [file] = attached([{ relPath: args.relPath, content: args.content }]);
        const path = join(found.info.dir, file.rel);
        await write(callCtx, [{ effect: 'write', path }], async view => {
          await view.writeFile(path, file.content);
        });
        return json({ ok: true, message: `已写入，${NEXT_TURN}` });
      } catch (err) {
        return json({ error: errorText(err) });
      }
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
            skill: { type: 'string', description: '目标技能名' },
            relPath: { type: 'string', description: '相对技能文件夹的路径' },
          },
          required: ['skill', 'relPath'],
        },
      },
    },
    handler: async (args, callCtx) => {
      const missing = 'skill 不存在或文件不存在';
      try {
        const found = own(args.skill, callCtx.sessionId, missing);
        if ('stop' in found) return found.stop;
        if (typeof args.relPath !== 'string') throw new Error('relPath 须为文字');
        const rel = checkRelPath(args.relPath);
        if (rel.toUpperCase() === 'SKILL.MD') return json({ error: 'SKILL.md 不能当附属文件删' });
        const path = join(found.info.dir, rel);
        let absent = false;
        await write(callCtx, [{ effect: 'write', path, whole: true }], async view => {
          try {
            if ((await view.stat(path)).isDirectory) throw new Error('不能把目录当作附属文件删除');
            await view.delete(path);
          } catch (err) {
            if (!isNotFound(err)) throw new Error(`删除附属文件失败 ${rel}: ${errorText(err)}`);
            absent = true;
          }
        });
        return json(absent ? { ok: false, message: missing } : { ok: true, message: `已删除，${NEXT_TURN}` });
      } catch (err) {
        return json({ error: errorText(err) });
      }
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
      try {
        const found = own(args.name, callCtx.sessionId, 'skill 不存在');
        if ('stop' in found) return found.stop;
        const { info } = found;
        if (info.place === undefined) return json({ error: `技能 ${info.name} 已经在全局` });
        const clashing = clash(info.name, undefined, info);
        if (clashing) return json({ error: clashText(clashing) });
        const to = join(globalDir, basename(info.dir));
        const ends: ReachRequest[] = [
          { effect: 'write', path: info.dir, whole: true },
          { effect: 'write', path: to, whole: true },
        ];
        await write(callCtx, ends, async view => {
          await view.move(info.dir, to);
        });
        return json({ ok: true, message: `技能 "${info.name}" 已挪到 ${to}，${NEXT_TURN}` });
      } catch (err) {
        return json({ error: errorText(err) });
      }
    },
  });
}
