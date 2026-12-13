// ============================================================
// @aalis/plugin-custom-tools — 用户工具
//
// 用户工具分两级：全局是本插件的内容目录 self:/custom-tools/（数据目录的 self/custom-tools），项目是各项目工作区里的
// .aalis/tools。每个工具一个文件夹，tool.yaml 写 name、description、parameters、command，命令要用的脚本放同一文件夹。合法的经
// 工具注册表登记（让位，项目的限场所，分组 custom-tools，带上文件夹：工具页上的删除与项目的提升交到这里）；不合法的不登记，
// 发「需要处理」写明文件与原因。跑起来与 exec 同：经 prepareCommand 交判定，在沙箱里或本机起 /bin/sh -c <command>（Windows 为
// cmd /c），工作目录是会话的当前目录；参数不拼进命令行，只经环境变量 ARG_<参数名> 交给命令，TOOL_DIR 是工具文件夹。每一级
// 跟着目录读（挂不上监听的每回合开始时比对），粒度是工具文件夹：tool.yaml 没变的不重登（重登会中止在跑的调用）。「工具编写」组
// 的五个工具写这两级，判定与写法同用户技能。
// ============================================================

import { Buffer } from 'node:buffer';
import { basename, join } from 'node:path';
import type {} from '@aalis/api-agent'; // declaration merging 激活点（agent:turn:before 钩子）——删掉会丢键类型，不可删
import { hooks } from '@aalis/api-hooks';
import { processService } from '@aalis/api-process';
import { type ReachRequest, reach } from '@aalis/api-reach';
import { commandResult, prepareCommand, sandbox } from '@aalis/api-sandbox';
import { sessionManager } from '@aalis/api-session-manager';
import { type LocalFiles, localCall, storage } from '@aalis/api-storage';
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

/** 校验 tool.yaml 的内容，交回定义；不合法时抛错，消息是原因 */
function checkDef(raw: unknown): ToolDef {
  if (!isRecord(raw)) throw new Error('tool.yaml 要是一个对象，写 name、description、parameters、command');
  const { name, description, command, parameters = { type: 'object', properties: {} } } = raw;
  if (typeof name !== 'string' || !NAME.test(name)) throw new Error('name 要由字母、数字、_ 与 - 组成，1 到 64 个字符');
  if (typeof description !== 'string' || !description.trim()) throw new Error('description 要是非空字符串');
  if (typeof command !== 'string' || !command.trim()) throw new Error('command 要是非空字符串');
  if (!isRecord(parameters) || parameters.type !== 'object' || !isRecord(parameters.properties))
    throw new Error('parameters 要写成 type: object、带 properties 对象的 JSON Schema');
  const { required } = parameters;
  if (required !== undefined && (!Array.isArray(required) || !required.every(key => typeof key === 'string')))
    throw new Error('parameters.required 要是字符串数组');
  for (const [key, schema] of Object.entries(parameters.properties)) {
    if (!PARAM.test(key))
      throw new Error(`参数名 ${key} 要由字母、数字与 _ 组成、不以数字开头（它是环境变量 ARG_${key}）`);
    if (key === APPROVAL_PARAM) throw new Error(`参数名 ${APPROVAL_PARAM} 留给出沙箱申请`);
    // 参数表原样发给模型：写法不是对象的（如 text: string）会让整条请求被模型服务拒掉
    if (!isRecord(schema)) throw new Error(`参数 ${key} 的写法要是对象，如 { type: string, description: ... }`);
  }
  return {
    declaration: { name, description, parameters: parameters as ToolDef['declaration']['parameters'] },
    command,
  };
}

/** 一个工具文件夹读成的：合法的带原文与定义，不合法的带原因 */
type Found = { text: string; def: ToolDef } | { error: string };

/** 已登记的一个工具：tool.yaml 的原文（没变的不重登）、定义与撤回 */
interface Registered {
  text: string;
  def: ToolDef;
  off: () => void;
}

/** 一级目录：不带场所是全局，带的是那个项目的 .aalis/tools；登记与「需要处理」都按工具文件夹 */
interface Level {
  dir: string;
  place?: string;
  follower: DirFollower;
  registered: Map<string, Registered>;
  notices: Map<string, NoticeHandle>;
}

const json = (value: unknown) => JSON.stringify(value);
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
  const projects = () =>
    projectDirs(caps.sessionManager.present ? caps.sessionManager.use.listWorkspaces() : [], 'tools');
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
          const env: Record<string, string> = { TOOL_DIR: folder };
          for (const key of Object.keys(def.declaration.parameters.properties)) {
            const value = args[key];
            if (value !== undefined) env[`ARG_${key}`] = typeof value === 'string' ? value : JSON.stringify(value);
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
      level.registered.set(folder, { text: now.text, def, off });
    }
  }

  /**
   * 管理页上 owner 点的删除与提升（项目的才能提升）：限在这一级的目录之下删、挪，提升之前查撞名，同模型的提升工具；不经判定，点下去
   * 本身就是批准。做完当场重读涉及的各级，返回时登记已换好
   */
  function folderOf(level: Level, folder: string, name: string): RegisteredTool['folder'] {
    const remove = async () => {
      await removeWithin(level.dir, folder);
      await level.follower.reread();
    };
    if (level.place === undefined) return { dir: folder, remove };
    const promote = async () => {
      const clashing = clash(name, undefined, { pluginName: self, place: level.place });
      if (clashing) throw new Error(clashText(clashing));
      await moveWithin(level.dir, folder, globalDir);
      await Promise.all([level.follower.reread(), global.follower.reread()]);
    };
    return { dir: folder, remove, promote };
  }

  /** 接上一级目录：跟着它读（挂不上监听的每回合开始时比对、再试挂监听） */
  function attachLevel(dir: string, place: string | undefined): Level {
    const level: Level = {
      dir,
      ...(place !== undefined && { place }),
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
              : `用户工具目录的监听出错，改成每回合比对 ${dir}：${errorText(err)}`,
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
  /** 项目各级：键是场所键 */
  const projectLevels = new Map<string, Level>();
  /** 按此刻的项目工作区接上新登记的、撤下取消登记的（连同它的工具与「需要处理」） */
  function syncProjects(): void {
    const now = projects();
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

  // 回合开始：对一遍项目；这个会话看得见的各级比对一次（挂着监听的等读着的读完），新登记的项目在这一回合就有
  caps.hooks.use.middleware('agent:turn:before', async (data, next) => {
    syncProjects();
    const place = placeOf(data.sessionId);
    const project = place === undefined ? undefined : projectLevels.get(place);
    await Promise.all([global.follower.settle(), project?.follower.settle()]);
    await next();
  });

  // ── 写工具的工具 ──

  /** 新建落在哪：会话的场所是登记了目录的项目工作区时落这个项目，别的落全局 */
  function targetOf(sessionId: string): { dir: string; place?: string } {
    const place = placeOf(sessionId);
    return projects().find(project => project.place === place) ?? { dir: globalDir };
  }

  type Entry = ReturnType<typeof caps.tools.use.getAll>[number];
  /** 落到 place 这一级之后会与之撞名的登记（except 那一级的除外）：落全局的看全部同名的，落项目的看处处可见的与这个项目的 */
  const clash = (name: string, place: string | undefined, except?: Pick<Entry, 'pluginName' | 'place'>) =>
    caps.tools.use
      .getAll()
      .find(
        entry =>
          entry.name === name &&
          !(except && entry.pluginName === except.pluginName && entry.place === except.place) &&
          (place === undefined || entry.place === undefined || entry.place === place),
      );
  const clashText = (entry: Entry) =>
    `已有同名的工具 ${entry.name}（来自 ${entry.pluginName}${entry.place ? `，只在 ${entry.place}` : ''}），换一个名字`;

  /**
   * 这个会话里按名字找自己登记的用户工具：先按 alias 找，再按原名在这个会话看得见的里取次序在前的（自己的优先）；找不到或是
   * 别的插件的，交回给模型的话
   */
  function own(name: string, sessionId: string): { entry: Entry; folder: string } | { stop: string } {
    const all = caps.tools.use.getAll();
    const place = placeOf(sessionId);
    const seen = all.filter(entry => entry.place === undefined || entry.place === place);
    const entry =
      all.find(each => each.alias === name) ??
      seen.find(each => each.name === name && each.pluginName === self) ??
      seen.find(each => each.name === name);
    if (!entry) return { stop: json({ ok: false, message: '工具不存在' }) };
    if (entry.pluginName !== self) return { stop: json({ error: `工具 ${name} 来自 ${entry.pluginName}，只读` }) };
    const level = entry.place === undefined ? global : projectLevels.get(entry.place);
    const hit = level && [...level.registered].find(([, reg]) => reg.def.declaration.name === entry.name);
    if (!hit) return { stop: json({ ok: false, message: '工具不存在' }) };
    return { entry, folder: hit[0] };
  }

  /** 超过单个文件的大小上限时抛错 */
  function checkSize(what: string, text: string): void {
    const size = Buffer.byteLength(text);
    if (size > cfg.maxFileBytes) throw new Error(`${what} 超出大小上限 ${size}B > ${cfg.maxFileBytes}B`);
  }

  /** 校验定义并写成 tool.yaml 的原文 */
  function yamlOf(fields: Record<string, unknown>): string {
    checkDef(fields);
    const text = stringifyYaml(fields, { lineWidth: 0 });
    checkSize(FILE, text);
    return text;
  }

  /** 相对工具文件夹的路径：校验写法，不能是 tool.yaml（大小写不敏感的文件系统上换个大小写也是它） */
  function relOf(input: unknown, why: string): string {
    const rel = checkRelPath(String(input ?? ''));
    if (rel.toLowerCase() === FILE) throw new Error(why);
    return rel;
  }

  /** 同一文件夹里的别的文件：相对路径校验、不能是 tool.yaml、不超过大小上限 */
  function attached(files: unknown): Array<{ rel: string; content: string }> {
    if (files === undefined) return [];
    if (!Array.isArray(files)) throw new Error('files 要是 { relPath, content } 的数组');
    return files.map(file => {
      const rel = relOf(file?.relPath, 'tool.yaml 经 description、parameters、command 写，不当别的文件');
      const content = String(file?.content ?? '');
      checkSize(rel, content);
      return { rel, content };
    });
  }

  /** 要碰的目标一起交判定，过了经本机文件视图做 act；不许时抛错，消息是回给模型的话 */
  async function withLocal(
    callCtx: ToolCallContext,
    targets: ReachRequest[],
    act: (files: LocalFiles) => Promise<void>,
  ): Promise<void> {
    const local = await localCall({ reach: caps.reach.use, storage: caps.storage.use }, callCtx);
    await act(await local.open(targets));
  }

  /** 每个文件各申请一项写入，删除覆盖整个目标。新建直接提供 YAML，更新按需合并字段。 */
  function writeTool(
    callCtx: ToolCallContext,
    folder: string,
    change: {
      yaml?: string;
      update?: { name: string; fields: Record<string, unknown> };
      files: Array<{ rel: string; content: string }>;
      removed?: string[];
    },
  ): Promise<void> {
    const creating = change.yaml !== undefined;
    const yamlPath = join(folder, FILE);
    const removed = (change.removed ?? []).map(rel => join(folder, rel));
    const targets: ReachRequest[] = [
      ...(!creating && !change.update ? [] : [{ effect: 'write' as const, path: yamlPath }]),
      ...change.files.map(file => ({ effect: 'write' as const, path: join(folder, file.rel) })),
      ...removed.map(path => ({ effect: 'write' as const, path, whole: true })),
    ];
    return withLocal(callCtx, targets, async view => {
      let yaml = change.yaml;
      if (change.update) {
        const current = await readFolder(folder);
        if (!current || 'error' in current || current.def.declaration.name !== change.update.name)
          throw new Error('工具定义已变化，请重新查看');
        const { declaration, command } = current.def;
        yaml = yamlOf({ ...declaration, command, ...change.update.fields });
      }
      if (creating && change.files.length && (await readFolder(folder))) throw new Error('tool.yaml 已存在');
      for (const file of change.files) await view.writeFile(join(folder, file.rel), file.content);
      // 定义出现就能登记，附件全部就绪后再写入。
      if (yaml !== undefined) await view.writeFile(yamlPath, yaml, creating ? { exclusive: true } : undefined);
      for (const path of removed)
        await view.delete(path).catch((err: unknown) => {
          if (!isNotFound(err)) throw err;
        });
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
        '参数表，JSON Schema：type 为 object、properties 里每个参数一项（参数名只用字母、数字与 _）。不给时没有参数。' +
        '调用时每个给了的参数经环境变量 ARG_<参数名> 交给命令（字符串原样，其余为 JSON），不拼进命令行',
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
    groups: [AUTHORING_GROUP],
  } satisfies Pick<RegisteredTool, 'policy' | 'touches' | 'groups'>;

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
          '全局；落下之后会与看得见它的会话里的同名工具撞上时报错。跑起来与 exec 同（按档位在沙箱里或本机）。下一回合生效。',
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
        const fields = {
          name: args.name,
          description: args.description,
          ...(args.parameters !== undefined && { parameters: args.parameters }),
          command: args.command,
        };
        const yaml = yamlOf(fields);
        const name = String(fields.name);
        const target = targetOf(callCtx.sessionId);
        const clashing = clash(name, target.place);
        if (clashing) return json({ error: clashText(clashing) });
        const folder = join(target.dir, name);
        await writeTool(callCtx, folder, { yaml, files: attached(args.files) });
        return json({ ok: true, message: `工具 "${name}" 已创建在 ${folder}，${NEXT_TURN}` });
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
        name: 'custom_tool_update',
        description:
          '修改一个用户工具的 description、parameters、command（给了的换掉），写入或覆盖文件夹里的文件，删掉 removeFiles 列的' +
          '文件。名字不能改，改名请重建。下一回合生效。',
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
    handler: async (args, callCtx) => {
      try {
        const found = own(String(args.name ?? ''), callCtx.sessionId);
        if ('stop' in found) return found.stop;
        // 给了的换掉，名字照旧；一样都没给的不动 tool.yaml
        const changes = Object.fromEntries(
          ['description', 'parameters', 'command'].flatMap(key => (args[key] === undefined ? [] : [[key, args[key]]])),
        );
        const update = Object.keys(changes).length ? { name: found.entry.name, fields: changes } : undefined;
        if (args.removeFiles !== undefined && !Array.isArray(args.removeFiles))
          return json({ error: 'removeFiles 要是相对路径的数组' });
        const removed = ((args.removeFiles as unknown[] | undefined) ?? []).map(rel =>
          relOf(rel, 'tool.yaml 不能删，删工具用 custom_tool_delete'),
        );
        await writeTool(callCtx, found.folder, { update, files: attached(args.files), removed });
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
        name: 'custom_tool_delete',
        description: '删除一个用户工具（连同整个文件夹）。下一回合生效。',
        parameters: {
          type: 'object',
          properties: { name: { type: 'string', description: '要删除的工具名（清单里写的名字）' } },
          required: ['name'],
        },
      },
    },
    handler: async (args, callCtx) => {
      try {
        const found = own(String(args.name ?? ''), callCtx.sessionId);
        if ('stop' in found) return found.stop;
        const { folder } = found;
        await withLocal(callCtx, [{ effect: 'write', path: folder, whole: true }], async view => {
          await view.delete(folder);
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
        name: 'custom_tool_promote',
        description:
          '把当前项目里的一个用户工具挪到全局，所有会话都能用；全局或任何项目已有同名工具时报错。下一回合生效。',
        parameters: {
          type: 'object',
          properties: { name: { type: 'string', description: '要提升的工具名（清单里写的名字）' } },
          required: ['name'],
        },
      },
    },
    handler: async (args, callCtx) => {
      try {
        const found = own(String(args.name ?? ''), callCtx.sessionId);
        if ('stop' in found) return found.stop;
        const { entry, folder } = found;
        if (entry.place === undefined) return json({ error: `工具 ${entry.name} 已经在全局` });
        const clashing = clash(entry.name, undefined, entry);
        if (clashing) return json({ error: clashText(clashing) });
        const to = join(globalDir, basename(folder));
        const ends: ReachRequest[] = [
          { effect: 'write', path: folder, whole: true },
          { effect: 'write', path: to, whole: true },
        ];
        await withLocal(callCtx, ends, async view => {
          await view.move(folder, to);
        });
        return json({ ok: true, message: `工具 "${entry.name}" 已挪到 ${to}，${NEXT_TURN}` });
      } catch (err) {
        return json({ error: errorText(err) });
      }
    },
  });

  caps.tools.use.register({
    ...authoring,
    touches: ['local:read'],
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
    handler: async (args, callCtx) => {
      try {
        const found = own(String(args.name ?? ''), callCtx.sessionId);
        if ('stop' in found) return found.stop;
        const { entry, folder } = found;
        const path = join(folder, FILE);
        let yaml = '';
        await withLocal(callCtx, [{ effect: 'read', path }], async view => {
          yaml = String(await view.readFile(path, 'utf-8'));
        });
        return json({ name: entry.name, path: folder, files: await listFiles(folder), yaml });
      } catch (err) {
        return json({ error: errorText(err) });
      }
    },
  });
}
