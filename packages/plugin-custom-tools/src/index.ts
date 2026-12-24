// ============================================================
// @aalis/plugin-custom-tools — 用户工具
//
// 用户工具分两级：全局是本插件的内容目录 self:/custom-tools/（数据目录的 self/custom-tools），项目是各项目工作区里的
// .aalis/tools。每个工具一个文件夹，tool.yaml 写 name、description、parameters、command，命令要用的脚本放同一文件夹。合法的经
// 工具注册表登记（让位，项目的限场所，分组 custom-tools，带上文件夹：工具页上的删除与项目的提升交到这里）；不合法的不登记，
// 发「需要处理」写明文件与原因。跑起来与 exec 同：经 prepareCommand 交判定，在沙箱里或本机起 /bin/sh -c <command>（Windows 为
// cmd /c），工作目录是会话的当前目录；参数不拼进命令行，只经环境变量 ARG_<参数名> 交给命令，TOOL_DIR 是工具文件夹。每一级
// 跟着目录读（监听着，每回合开始时再比对一次），粒度是工具文件夹：tool.yaml 没变的不重登（重登会中止在跑的调用）。「工具编写」组
// 的五个工具写这两级，判定与写法同用户技能。
// ============================================================

import { Buffer } from 'node:buffer';
import { basename, join, posix } from 'node:path';
import type {} from '@aalis/api-agent'; // declaration merging 激活点（agent:turn:before 钩子）——删掉会丢键类型，不可删
import { hooks } from '@aalis/api-hooks';
import { processService } from '@aalis/api-process';
import { type ReachRequest, reach } from '@aalis/api-reach';
import { commandResult, prepareCommand, sandbox } from '@aalis/api-sandbox';
import { sessionManager } from '@aalis/api-session-manager';
import { type LocalFiles, localCall, readLocalFileWithin, storage } from '@aalis/api-storage';
import { APPROVAL_PARAM, type RegisteredTool, type ToolCallContext, tools } from '@aalis/api-tools';
import { type NoticeHandle, webuiServer } from '@aalis/api-webui';
import { type BoundOf, config, definePlugin, lifecycle, logger, optional } from '@aalis/core';
import { defineConfig, parseConfig } from '@aalis/schema-config';
import {
  checkRelPath,
  type DirFollower,
  followDir,
  isNotFound,
  listFiles,
  listFolders,
  moveWithin,
  projectDirs,
  readWithin,
  removeWithin,
} from '@aalis/util-content-dirs';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { t } from './texts.js';

const TOOLS_GROUP = 'custom-tools';
const AUTHORING_GROUP = 'tool-authoring';
const FILE = 'tool.yaml';
const NEXT_TURN = '下一回合生效';
const NAME = /^[A-Za-z0-9_-]{1,64}$/;
/** 参数名要能当环境变量名的一段 */
const PARAM = /^[A-Za-z_][A-Za-z0-9_]*$/;
const isWin = process.platform === 'win32';

const configSchema = defineConfig({
  maxFileBytes: {
    type: 'number',
    label: t('maxFileBytesLabel'),
    default: 200_000,
    description: t('maxFileBytesDescription'),
  },
  maxOutputSize: { type: 'number', label: t('maxOutputSizeLabel'), default: 65536 },
});

/** 一个工具的定义：tool.yaml 的四样，前三样即交给模型的函数声明（parameters 已补上缺省） */
interface ToolDef {
  declaration: {
    name: string;
    description: string;
    parameters: { type: 'object'; properties: Record<string, unknown> };
  };
  command: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const schemaTypes = new Set<unknown>(['string', 'number', 'integer', 'boolean', 'array', 'object', 'null']);

function checkSchema(schema: unknown, path = 'parameters'): void {
  if (!isRecord(schema)) throw new Error(`参数 ${path} 的写法要是对象，如 { type: string, description: ... }`);
  const { type, properties, required, items, enum: choices } = schema;
  if (choices !== undefined && (!Array.isArray(choices) || !choices.length))
    throw new Error(`参数 ${path} 的 enum 要是非空数组`);
  const root = path === 'parameters';
  if (root) {
    if (type !== 'object' || properties === undefined)
      throw new Error('parameters 要写成 type: object、带 properties 对象的 JSON Schema');
  } else {
    const valid = Array.isArray(type)
      ? type.length > 0 && new Set(type).size === type.length && type.every(name => schemaTypes.has(name))
      : type === undefined || schemaTypes.has(type);
    if (!valid) throw new Error(`参数 ${path} 的 type 要是 JSON Schema 类型名或不重复的非空类型名数组`);
  }
  if (properties !== undefined) {
    if (!isRecord(properties)) throw new Error(`${path}.properties 要是对象`);
    /** 按大写认的参数名：Windows 的环境变量名不分大小写，只差大小写的两个参数是同一个 ARG_ */
    const folded = new Map<string, string>();
    for (const [name, child] of Object.entries(properties)) {
      if (root && !PARAM.test(name))
        throw new Error(`参数名 ${name} 要由字母、数字与 _ 组成、不以数字开头（它是环境变量 ARG_${name}）`);
      if (root && name === APPROVAL_PARAM) throw new Error(`参数名 ${APPROVAL_PARAM} 留给出沙箱申请`);
      if (root) {
        const same = folded.get(name.toUpperCase());
        if (same !== undefined)
          throw new Error(`参数名 ${same} 与 ${name} 只差大小写：Windows 的环境变量名不分大小写，两个 ARG_ 是同一个`);
        folded.set(name.toUpperCase(), name);
      }
      checkSchema(child, `${path}.${name}`);
    }
  }
  if (required !== undefined) {
    if (!Array.isArray(required) || !required.every(key => typeof key === 'string'))
      throw new Error(`${path}.required 要是字符串数组`);
    for (const key of required) {
      if (!properties || !Object.hasOwn(properties, key))
        throw new Error(`${path}.required 中的 ${key} 没有在同层 properties 中声明`);
    }
  }
  if (items !== undefined) checkSchema(items, `${path}.items`);
}

/** 校验 tool.yaml 的内容，交回定义；不合法时抛错，消息是原因 */
function checkDef(raw: unknown): ToolDef {
  if (!isRecord(raw)) throw new Error('tool.yaml 要是一个对象，写 name、description、parameters、command');
  const { name, description, command, parameters = { type: 'object', properties: {} } } = raw;
  if (typeof name !== 'string' || !NAME.test(name)) throw new Error('name 要由字母、数字、_ 与 - 组成，1 到 64 个字符');
  if (typeof description !== 'string' || !description.trim()) throw new Error('description 要是非空字符串');
  if (typeof command !== 'string' || !command.trim()) throw new Error('command 要是非空字符串');
  // JSON 会把非有限数写成 null。序列化时一并排除这类值和循环引用。
  try {
    JSON.stringify(parameters, (_, value) => {
      if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('数值必须有限');
      return value;
    });
  } catch (err) {
    throw new Error(`parameters 无法序列化为 JSON：${errorText(err)}`);
  }
  checkSchema(parameters);
  return {
    declaration: { name, description, parameters: parameters as ToolDef['declaration']['parameters'] },
    command,
  };
}

/** 一个工具文件夹读成的：合法的带原文与定义，不合法的带原因 */
type Found = { text: string; def: ToolDef } | { error: string };

/** 已登记的一个工具：tool.yaml 的原文（没变的不重登）、名字与撤回 */
interface Registered {
  text: string;
  name: string;
  off: () => void;
}

/** 一级目录：不带场所是全局，带的是那个项目的 .aalis/tools；登记与「需要处理」都按工具文件夹 */
interface Level {
  dir: string;
  place: string | undefined;
  follower: DirFollower;
  registered: Map<string, Registered>;
  notices: Map<string, NoticeHandle>;
}

/** 报错交给模型与写进「需要处理」的原文 */
const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

const uses = {
  /** 登记用户工具与「工具编写」组；查撞名与找目标 */
  tools,
  /** 全局目录是内容目录；写经本机文件视图 */
  storage,
  /** 跑命令与写之前交判定；全局目录登记成给命令只读的根 */
  reach,
  /** 没有沙箱或出沙箱时在本机起命令 */
  process: processService,
  /** 命令按档位在沙箱里起；不在时按在沙箱外执行交判定 */
  sandbox: optional(sandbox),
  /** 会话的场所与项目工作区：缺席时只有全局一级 */
  sessionManager: optional(sessionManager),
  /** tool.yaml 不合法时的「需要处理」 */
  webui: optional(webuiServer),
  /** agent:turn:before 对一遍项目、比对目录 */
  hooks,
  /** 关掉各级的监听；自己的实例 id 认出自己的登记 */
  lifecycle,
  logger,
  config,
};

export default definePlugin({
  name: '@aalis/plugin-custom-tools',
  displayName: t('displayName'),
  subsystem: 'tools',
  configSchema,
  uses,
  apply: run,
});

async function run(caps: BoundOf<typeof uses>): Promise<void> {
  const logger = caps.logger.use;
  const cfg = parseConfig(configSchema, caps.config.use, logger);
  const self = caps.lifecycle.use.id;
  const content = caps.storage.use.content;
  await content.mkdir('');
  const globalDir = await content.resolveLocalPath('');
  // 隔离档里命令读得到全局工具的脚本；项目的在项目目录里，围栏本来读得到。随激活关闭由门面撤回
  caps.reach.use.shareReadRoot(globalDir);
  const placeOf = (sessionId: string) =>
    caps.sessionManager.present ? caps.sessionManager.use.placeOf(sessionId).key : undefined;

  caps.tools.use.registerGroup({
    name: TOOLS_GROUP,
    label: t('toolsGroupLabel'),
    summary: t('toolsGroupSummary'),
    description: '用户在数据目录与项目里用 tool.yaml 写的命令工具，跑起来与 exec 同',
  });

  /** 读一个工具文件夹；没有 tool.yaml 的不是工具 */
  async function readFolder(folder: string): Promise<Found | undefined> {
    let text: string;
    try {
      text = await readWithin(folder, FILE, cfg.maxFileBytes);
    } catch (err) {
      if (isNotFound(err)) return undefined;
      return { error: errorText(err) };
    }
    try {
      return { text, def: checkDef(parseYaml(text)) };
    } catch (err) {
      return { error: errorText(err) };
    }
  }

  /** 判定或选择期间目录里的工具可能已被替换，动手前按登记名核对。 */
  async function currentTool(folder: string, name: string): Promise<ToolDef> {
    const current = await readFolder(folder);
    if (!current) throw new Error('工具已不在：删掉了、挪走了，或没建成，请重新查看');
    if ('error' in current || current.def.declaration.name !== name) throw new Error('工具定义已变化，请重新查看');
    return current.def;
  }

  /** 读一级目录：同一级两个文件夹写了同一个名字的，文件夹名在前的算，后一个不合法 */
  async function readLevel(dir: string): Promise<Map<string, Found>> {
    const found = new Map<string, Found>();
    const taken = new Map<string, string>();
    for (const folder of await listFolders(dir)) {
      const read = await readFolder(folder);
      if (!read) continue;
      if ('def' in read) {
        const { name } = read.def.declaration;
        const first = taken.get(name);
        if (first !== undefined) {
          found.set(folder, { error: `名字 ${name} 已由同一级的 ${first} 用了` });
          continue;
        }
        taken.set(name, folder);
      }
      found.set(folder, read);
    }
    return found;
  }

  /** 跑一个用户工具：与 exec 同一条执行规则，参数只经环境变量交给命令 */
  function handlerOf(folder: string, def: ToolDef): RegisteredTool['handler'] {
    return (args, callCtx) =>
      // 判定不准（没有本地效果的在这里就拒）、起进程失败与已中止时起进程都在这里抛出，由 commandResult 整理
      commandResult(
        async () => {
          const credential = await caps.reach.use.forCall(callCtx);
          const start = await prepareCommand(
            { sandbox: caps.sandbox, proc: caps.process.use },
            { credential, approve: callCtx.approveFor, escape: callCtx.escape },
          );
          // 没给的参数写成不设：基础环境（终端交来的快照、登录环境）里同名的变量冒充不了这次的参数
          const env: Record<string, string | undefined> = { TOOL_DIR: folder };
          for (const key of Object.keys(def.declaration.parameters.properties)) {
            const value = args[key];
            env[`ARG_${key}`] =
              value === undefined ? undefined : typeof value === 'string' ? value : JSON.stringify(value);
          }
          return start({
            cmd: isWin ? 'cmd' : '/bin/sh',
            args: [isWin ? '/c' : '-c', def.command],
            cwd: credential.at(undefined),
            env,
            signal: callCtx.signal,
          });
        },
        { signal: callCtx.signal, output: callCtx.output, maxOutputSize: cfg.maxOutputSize },
      );
  }

  /** 读成的整体换掉这一级：先撤没了的、变了的与不合法的，再登新的；不合法的发「需要处理」，合法了或没了的清掉 */
  function applyLevel(level: Level, found: Map<string, Found>): void {
    for (const [folder, reg] of level.registered) {
      const now = found.get(folder);
      if (now && 'def' in now && now.text === reg.text) continue;
      reg.off();
      level.registered.delete(folder);
    }
    for (const [folder, notice] of level.notices) {
      const now = found.get(folder);
      if (now && 'error' in now) continue;
      notice.clear();
      level.notices.delete(folder);
    }
    for (const [folder, now] of found) {
      if ('error' in now) {
        // 同一个 id 再发一次是替换，原因变了的照新的
        level.notices.set(
          folder,
          caps.webui.use.notify({
            id: `invalid:${folder}`,
            level: 'action',
            title: t('invalidTitle', { file: join(folder, FILE) }),
            detail: t('invalidDetail', { reason: now.error }),
          }),
        );
        continue;
      }
      if (level.registered.has(folder)) continue;
      const { def } = now;
      const off = caps.tools.use.register({
        definition: { type: 'function', function: def.declaration },
        // 与 exec 同：命令在哪跑、要不要问由判定按档位定
        policy: { level: 'owner', inScope: 0, confirm: false },
        touches: ['local:exec', 'local:read', 'local:write', 'local:network'],
        sandboxed: true,
        background: {},
        groups: [TOOLS_GROUP],
        yields: true,
        // 工具卡与审批卡写 tool.yaml 里的命令原文：参数不拼进命令行，只经环境变量交给它，拼出来的不是真正执行的那条
        display: { kind: 'command', command: def.command, result: { exitCode: 'exitCode' } },
        ...(level.place !== undefined && { place: level.place }),
        folder: folderOf(level, folder, def.declaration.name),
        handler: handlerOf(folder, def),
      });
      level.registered.set(folder, { text: now.text, name: def.declaration.name, off });
    }
  }

  // 目录名与工具名可以不同。审批通过后，所有目录共用一条队列，撞名检查、落盘和重读登记依次完成。
  let pendingWrite: Promise<void> | undefined;
  function changeFolder(levels: Level[], act: () => Promise<void>): Promise<void> {
    pendingWrite = Promise.allSettled([pendingWrite]).then(async () => {
      await act();
      await Promise.all(levels.map(level => level.follower.reread()));
    });
    return pendingWrite;
  }

  function removeTool(level: Level, folder: string, name: string, remove: () => Promise<unknown>) {
    return changeFolder([level], async () => {
      await currentTool(folder, name);
      await remove();
    });
  }

  /** 轮到时来源不在、全局里有它的：先做的一次已经提升了它，或它本来就在全局 */
  function promoteTool(level: Level, folder: string, name: string, move: () => Promise<unknown>) {
    return changeFolder([level, global], async () => {
      await currentTool(folder, name).catch((err: unknown) => {
        throw inGlobal(name) ? new Error(alreadyGlobal(name)) : err;
      });
      await checkClash(name, global, { level, folder });
      await move();
    });
  }

  /** 管理页由主人直接批准，删除与移动限在相应目录内。只有项目工具能提升。 */
  function folderOf(level: Level, folder: string, name: string): RegisteredTool['folder'] {
    const remove = () => removeTool(level, folder, name, () => removeWithin(level.dir, folder));
    if (level.place === undefined) return { dir: folder, remove };
    const promote = () => promoteTool(level, folder, name, () => moveWithin(level.dir, folder, globalDir));
    return { dir: folder, remove, promote };
  }

  /** 接上一级目录：跟着它读（每回合开始时再比对一次） */
  function attachLevel(dir: string, place: string | undefined): Level {
    const level: Level = {
      dir,
      place,
      registered: new Map(),
      notices: new Map(),
      follower: followDir(dir, {
        file: FILE,
        read: () => readLevel(dir),
        apply: found => applyLevel(level, found),
        onError: (kind, err) =>
          logger.warn(
            kind === 'read'
              ? `读用户工具目录失败，保留上一版的工具 ${dir}：${errorText(err)}`
              : `用户工具目录的监听出错，下一回合重新挂 ${dir}：${errorText(err)}`,
          ),
      }),
    };
    return level;
  }

  function detachLevel(level: Level): void {
    level.follower.close();
    for (const reg of level.registered.values()) reg.off();
    for (const notice of level.notices.values()) notice.clear();
  }

  const global = attachLevel(globalDir, undefined);
  const inGlobal = (name: string) => [...global.registered.values()].some(reg => reg.name === name);
  const alreadyGlobal = (name: string) => `工具 ${name} 已经在全局`;
  /** 项目各级：键是场所键 */
  const projectLevels = new Map<string, Level>();
  /** 按此刻的项目工作区接上新登记的、撤下取消登记的（连同它的工具与「需要处理」） */
  function syncProjects(): void {
    const now = projectDirs(caps.sessionManager.present ? caps.sessionManager.use.listWorkspaces() : [], 'tools');
    for (const [place, level] of projectLevels) {
      if (now.some(project => project.place === place && project.dir === level.dir)) continue;
      detachLevel(level);
      projectLevels.delete(place);
    }
    for (const { dir, place } of now) if (!projectLevels.has(place)) projectLevels.set(place, attachLevel(dir, place));
  }
  syncProjects();
  // 登记与「需要处理」随激活关闭由门面撤回，这里只关监听
  caps.lifecycle.use.onDispose(() => {
    global.follower.close();
    for (const level of projectLevels.values()) level.follower.close();
  });
  await Promise.all([global, ...projectLevels.values()].map(level => level.follower.ready));

  // 回合开始：对一遍项目；这个会话看得见的各级比对一次，新登记的项目在这一回合就有
  caps.hooks.use.middleware('agent:turn:before', async (data, next) => {
    const project = projectOf(data.sessionId);
    await Promise.all([global.follower.settle(), project?.follower.settle()]);
    await next();
  });

  // ── 写工具的工具 ──

  function projectOf(sessionId: string): Level | undefined {
    syncProjects();
    const place = placeOf(sessionId);
    return place === undefined ? undefined : projectLevels.get(place);
  }

  type Entry = ReturnType<typeof caps.tools.use.getAll>[number];
  type Target = { entry: Pick<Entry, 'name' | 'place'>; folder: string; level: Level };
  /** 落全局的看全部项目，落项目的看全局与本项目。提升只排除要挪走的那个文件夹。 */
  async function checkClash(name: string, { place }: Level, source?: Pick<Target, 'level' | 'folder'>) {
    // 新建时 projectOf 已同步项目，提升时在这里同步。
    if (source) syncProjects();
    if (place === undefined) await Promise.all(Array.from(projectLevels.values(), project => project.follower.ready));
    const clash = (from: string) => new Error(`已有同名的工具 ${name}（来自 ${from}），换一个名字`);
    const hit = caps.tools.use
      .getAll()
      .find(
        entry =>
          entry.name === name &&
          !(source && entry.pluginName === self && entry.place === source.level.place) &&
          (place === undefined || entry.place === undefined || entry.place === place),
      );
    if (hit) throw clash(`${hit.pluginName}${hit.place ? `，只在 ${hit.place}` : ''}`);
    if (!source) return;
    // 同级重名的后一个定义没有登记，移走前一个就会生效。
    for (const folder of await listFolders(source.level.dir)) {
      if (folder === source.folder) continue;
      const other = await readFolder(folder);
      if (other && 'def' in other && other.def.declaration.name === name) throw clash(folder);
    }
  }

  /** 这个会话里新建叫 name 的工具落在哪：会话的场所是登记了目录的项目时落这个项目，别的落全局 */
  function landingOf(name: string, sessionId: string): Target {
    const level = projectOf(sessionId) ?? global;
    return { entry: { name, place: level.place }, level, folder: join(level.dir, name) };
  }

  const missingTool = JSON.stringify({ error: '工具不存在' });
  /**
   * 只查本会话可见的登记，先按 alias，再按原名（自己的优先）。前面还有没做完的时，找不到的可能正是它们要建的：按新建会落的位置交给
   * act，轮到时由 currentTool 判在不在
   */
  function onTool(act: (target: Target, ctx: ToolCallContext, args: Record<string, unknown>) => Promise<string>) {
    return async (args: Record<string, unknown>, ctx: ToolCallContext) => {
      try {
        const name = args.name as string;
        const all = caps.tools.use.getAll();
        const place = placeOf(ctx.sessionId);
        const seen = all.filter(entry => entry.place === undefined || entry.place === place);
        const entry =
          seen.find(each => each.alias === name) ??
          seen.find(each => each.name === name && each.pluginName === self) ??
          seen.find(each => each.name === name);
        if (!entry) {
          if (!ctx.queued || !NAME.test(name)) return missingTool;
          return await act(landingOf(name, ctx.sessionId), ctx, args);
        }
        if (entry.pluginName !== self) return JSON.stringify({ error: `工具 ${name} 来自 ${entry.pluginName}，只读` });
        const level = entry.place === undefined ? global : projectLevels.get(entry.place);
        const hit = level && [...level.registered].find(([, reg]) => reg.name === entry.name);
        if (!hit) return missingTool;
        return await act({ entry, level, folder: hit[0] }, ctx, args);
      } catch (err) {
        return JSON.stringify({ error: errorText(err) });
      }
    };
  }

  const tooLarge = (file: string, size: number) => new Error(`${file} 超出大小上限 ${size}B > ${cfg.maxFileBytes}B`);
  function checkSize(what: string, size: number): void {
    if (size > cfg.maxFileBytes) throw tooLarge(what, size);
  }

  /** 校验定义并写成 tool.yaml 的原文 */
  function yamlOf(fields: Record<string, unknown>): string {
    checkDef(fields);
    const text = stringifyYaml(fields, { lineWidth: 0 });
    checkSize(FILE, Buffer.byteLength(text));
    return text;
  }

  /** 排队前把目标一起交判定，通过后交回本机文件视图。 */
  async function openLocal(callCtx: ToolCallContext, targets: ReachRequest[]): Promise<LocalFiles> {
    const local = await localCall({ reach: caps.reach.use, storage: caps.storage.use }, callCtx);
    return local.open(targets);
  }

  type ToolInput = { name: string; files?: { relPath: string; content: string }[]; removeFiles?: string[] };
  type DefinitionFields = { description: string; command: string; parameters?: object };

  /** 每个文件各申请一项写入，删除覆盖整个目标。新建直接提供 YAML，更新按需合并字段。 */
  async function writeTool(
    callCtx: ToolCallContext,
    level: Level,
    folder: string,
    change: ToolInput & ({ yaml: string; removeFiles?: never } | { fields: Record<string, unknown> }),
  ): Promise<void> {
    const creating = 'yaml' in change;
    const writeYaml = creating || Object.keys(change.fields).length > 0;
    const yamlPath = join(folder, FILE);
    // 写和删共用同一批路径。先收齐再查上级，文件与目录的冲突不受提交次序影响。
    const paths = new Set([FILE]);
    function target(input: string) {
      const rel = checkRelPath(input);
      // 大小写不敏感的文件系统上，大小写不同也会落到同一个文件。
      const key = rel.toLowerCase();
      if (paths.has(key)) throw new Error(`附件路径冲突：${key}`);
      paths.add(key);
      return join(folder, rel);
    }
    const { files = [], removeFiles = [] } = change;
    const writes = files.map(({ relPath, content }) => {
      const path = target(relPath);
      checkSize(relPath, Buffer.byteLength(content));
      return { path, content };
    });
    const removed = removeFiles.map(target);
    for (const path of paths) {
      for (let dir = posix.dirname(path); dir !== '.'; dir = posix.dirname(dir)) {
        if (paths.has(dir)) throw new Error(`附件路径冲突：${dir} 与 ${path}`);
      }
    }
    const targets: ReachRequest[] = [
      ...(writeYaml ? [{ effect: 'write' as const, path: yamlPath }] : []),
      ...writes.map(({ path }) => ({ effect: 'write' as const, path })),
      ...removed.map(path => ({ effect: 'write' as const, path, whole: true })),
    ];
    const view = await openLocal(callCtx, targets);
    await changeFolder([level], async () => {
      let yaml: string | undefined;
      if (creating) {
        if (level === global) syncProjects();
        await checkClash(change.name, level);
        if (writes.length && (await readFolder(folder))) throw new Error('tool.yaml 已存在');
        yaml = change.yaml;
      } else {
        const { declaration, command } = await currentTool(folder, change.name);
        if (writeYaml) yaml = yamlOf({ ...declaration, command, ...change.fields });
      }
      const ignoreMissing = (err: unknown) => {
        if (!isNotFound(err)) throw err;
      };
      const checkFile = async (path: string, prefix: string) => {
        const entry = await view.stat(path).catch(ignoreMissing);
        if (entry?.isDirectory) throw new Error(`${prefix}${path} 是目录`);
        return entry;
      };
      for (const { path } of writes) await checkFile(path, '附件路径 ');
      const filesToRemove: string[] = [];
      for (const path of removed) {
        if (await checkFile(path, 'removeFiles 只能删除文件，')) filesToRemove.push(path);
      }
      for (const file of writes) await view.writeFile(file.path, file.content);
      // 定义出现就能登记，附件全部就绪后再写入。
      if (yaml !== undefined) await view.writeFile(yamlPath, yaml, creating ? { exclusive: true } : undefined);
      for (const path of filesToRemove) await view.delete(path).catch(ignoreMissing);
    });
  }

  const fileItems = {
    type: 'array',
    items: {
      type: 'object',
      properties: {
        relPath: { type: 'string', description: '相对工具文件夹的路径，如 run.sh' },
        content: { type: 'string', description: '文件文本内容' },
      },
      required: ['relPath', 'content'],
    },
  };
  const defFields = {
    description: { type: 'string', description: '工具说明：做什么、何时用，模型据它决定调不调' },
    parameters: {
      type: 'object',
      description:
        '参数表，JSON Schema：type 为 object、properties 里每个参数一项（参数名只用字母、数字与 _，只差大小写的算重名）。' +
        '不给时没有参数。调用时每个给了的参数经环境变量 ARG_<参数名> 交给命令（字符串原样，其余为 JSON），没给的不设，' +
        '不拼进命令行',
    },
    command: {
      type: 'string',
      description:
        `在 ${isWin ? 'cmd /c' : '/bin/sh -c'} 里跑的命令，工作目录是会话的当前目录；参数从 ARG_<参数名> 取，` +
        '同一文件夹里的脚本经 TOOL_DIR 取，如 sh "$TOOL_DIR/run.sh"',
    },
  };
  // 写工具是碰本机、写下以后自己生效的内容：只限 owner、没有范围内门槛，写之前交判定（声明碰本机的写，看的工具声明读），问不问看档位与判定，
  // 不另声明确认
  const authoring = {
    policy: { level: 'owner', confirm: false },
    touches: ['local:write'],
    inOrder: true,
    groups: [AUTHORING_GROUP],
  } satisfies Pick<RegisteredTool, 'policy' | 'touches' | 'inOrder' | 'groups'>;

  caps.tools.use.registerGroup({
    name: AUTHORING_GROUP,
    label: t('authoringGroupLabel'),
    summary: t('authoringGroupSummary'),
    description: '新建、修改、删除、查看用户工具（tool.yaml 写的命令工具），把项目里的工具提升到全局',
  });

  caps.tools.use.register({
    ...authoring,
    definition: {
      type: 'function',
      function: {
        name: 'custom_tool_create',
        description:
          '新建一个用户工具：工具文件夹里的 tool.yaml 与命令要用的文件。会话在项目工作区里时落这个项目的 .aalis/tools，别的落' +
          `全局；落下之后会与看得见它的会话里的同名工具撞上时报错。跑起来与 exec 同（按档位在沙箱里或本机）。${NEXT_TURN}。`,
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string', description: '工具名，也是文件夹名：字母、数字、_ 与 -，1 到 64 个字符' },
            ...defFields,
            files: {
              ...fileItems,
              description: '可选：同一文件夹里的文件（脚本等）。relPath 禁止 tool.yaml、绝对路径与 `..`',
            },
          },
          required: ['name', 'description', 'command'],
        },
      },
    },
    handler: async (args, callCtx) => {
      try {
        const { name, description, parameters, command, files } = args as ToolInput & DefinitionFields;
        const yaml = yamlOf({ name, description, ...(parameters !== undefined && { parameters }), command });
        const { level, folder } = landingOf(name, callCtx.sessionId);
        if (!callCtx.queued) await checkClash(name, level);
        await writeTool(callCtx, level, folder, { name, yaml, files });
        return JSON.stringify({ ok: true, message: `工具「${name}」已创建在 ${folder}，${NEXT_TURN}` });
      } catch (err) {
        return JSON.stringify({ error: errorText(err) });
      }
    },
  });

  caps.tools.use.register({
    ...authoring,
    definition: {
      type: 'function',
      function: {
        name: 'custom_tool_update',
        description:
          '修改一个用户工具的 description、parameters、command（给了的换掉），写入或覆盖文件夹里的文件，删掉 removeFiles 列的' +
          `文件。名字不能改，改名请重建。${NEXT_TURN}。`,
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string', description: '要修改的工具名（清单里写的名字）' },
            ...defFields,
            files: { ...fileItems, description: '要写入或覆盖的文件：同名直接覆盖，不存在则新增' },
            removeFiles: { type: 'array', items: { type: 'string' }, description: '要删掉的文件（相对工具文件夹）' },
          },
          required: ['name'],
        },
      },
    },
    handler: onTool(async ({ entry, folder, level }, callCtx, args) => {
      const { description, parameters, command, files, removeFiles } = args as ToolInput & Partial<DefinitionFields>;
      // 给了的换掉，名字照旧；一样都没给的不动 tool.yaml
      const fields = Object.fromEntries(
        Object.entries({ description, parameters, command }).filter(([, value]) => value !== undefined),
      );
      // 给了的写错的不为它出卡：没给的留着原来的，这里各填一个字
      yamlOf({ name: entry.name, description: 'x', command: 'x', ...fields });
      await writeTool(callCtx, level, folder, { name: entry.name, fields, files, removeFiles });
      return JSON.stringify({ ok: true, message: `已更新，${NEXT_TURN}` });
    }),
  });

  caps.tools.use.register({
    ...authoring,
    definition: {
      type: 'function',
      function: {
        name: 'custom_tool_delete',
        description: `删除一个用户工具（连同整个文件夹）。${NEXT_TURN}。`,
        parameters: {
          type: 'object',
          properties: { name: { type: 'string', description: '要删除的工具名（清单里写的名字）' } },
          required: ['name'],
        },
      },
    },
    handler: onTool(async ({ entry, folder, level }, callCtx) => {
      const view = await openLocal(callCtx, [{ effect: 'write', path: folder, whole: true }]);
      await removeTool(level, folder, entry.name, () => view.delete(folder));
      return JSON.stringify({ ok: true, message: `已删除，${NEXT_TURN}` });
    }),
  });

  caps.tools.use.register({
    ...authoring,
    definition: {
      type: 'function',
      function: {
        name: 'custom_tool_promote',
        description: `把当前项目里的一个用户工具挪到全局，所有会话都能用；全局或任何项目已有同名工具时报错。${NEXT_TURN}。`,
        parameters: {
          type: 'object',
          properties: { name: { type: 'string', description: '要提升的工具名（清单里写的名字）' } },
          required: ['name'],
        },
      },
    },
    handler: onTool(async (target, callCtx) => {
      const { name } = target.entry;
      // 全局里的，前面还没做完的几次可能删掉它、在项目里同名新建：来源按新建会落的文件夹算
      const { level, folder } = callCtx.queued && target.level === global ? landingOf(name, callCtx.sessionId) : target;
      if (level === global) {
        // 没有来源可挪，不用批，等前面的都做完再看它在不在
        if (callCtx.queued) await openLocal(callCtx, []);
        return inGlobal(name) ? JSON.stringify({ error: alreadyGlobal(name) }) : missingTool;
      }
      const to = join(globalDir, basename(folder));
      const ends: ReachRequest[] = [
        { effect: 'write', path: folder, whole: true },
        { effect: 'write', path: to, whole: true },
      ];
      if (!callCtx.queued) await checkClash(name, global, target);
      const view = await openLocal(callCtx, ends);
      await promoteTool(level, folder, name, () => view.move(folder, to));
      return JSON.stringify({ ok: true, message: `工具「${name}」已挪到 ${to}，${NEXT_TURN}` });
    }),
  });

  caps.tools.use.register({
    policy: authoring.policy,
    touches: ['local:read'],
    groups: authoring.groups,
    definition: {
      type: 'function',
      function: {
        name: 'custom_tool_show',
        description: '看一个用户工具：tool.yaml 的原文、文件夹里的文件与文件夹路径。',
        parameters: {
          type: 'object',
          properties: { name: { type: 'string', description: '要看的工具名（清单里写的名字）' } },
          required: ['name'],
        },
      },
    },
    handler: onTool(async ({ entry, folder }, callCtx) => {
      const path = join(folder, FILE);
      const view = await openLocal(callCtx, [{ effect: 'read', path }]);
      const yaml = await readLocalFileWithin(view, path, cfg.maxFileBytes);
      if (typeof yaml === 'number') throw tooLarge(FILE, yaml);
      const text = yaml.toString();
      const current: unknown = parseYaml(text);
      if (isRecord(current) && current.name !== entry.name) throw new Error('工具定义已变化，请重新查看');
      return JSON.stringify({ name: entry.name, path: folder, files: await listFiles(folder), yaml: text });
    }),
  });
}
