// ============================================================
// @aalis/plugin-publish-review —— 发布审核：把本机文件夹里的静态网页交给作品站发出去，管理已发的作品
//
// 改动的工具三个：site_publish 新建、site_update 按版本更新、site_unpublish 下线。要不要人批由权限守卫按门槛判，工具只交一次
// 判定：读文件夹的那一项（与文件工具同一种判定），更新与下线另加这件作品的判定。作品的主人是新建它的那一轮的人，记在本插件的
// 私有目录（不发到作品站），连同记下时的版本：版本对不上（在别处改过）的不算。文件夹在范围内、不用问时，每个要发的文件也要这样，
// 否则整个不发、不再交判定（受保护的文件不借文件夹的判定发出去）。读出要发的文件：以点开头的不发；其余的都要是静态网页的类型、
// 不是符号链接（它可以指到文件夹之外），合计不超过上限，根上要有 index.html，有不合的整个不发并写明是哪些。令牌在作品站的配置里，
// 本插件与模型都碰不到。
// ============================================================

import type { Judgment, OperationPolicy, UserIdentity } from '@aalis/api-authority';
import { contributions } from '@aalis/api-contributions';
import {
  LIMITS,
  listDestinations,
  type SiteFile,
  STATIC_EXTENSIONS,
  selectDestination,
  sitePathProblem,
  WORK_NAME,
  type WorksManagement,
  type WorksSite,
  worksSite,
} from '@aalis/api-publish';
import { reach } from '@aalis/api-reach';
import { isStorageNotFound, type LocalFiles, localCall, storage } from '@aalis/api-storage';
import { type ToolCallContext, tools } from '@aalis/api-tools';
import { webuiServer } from '@aalis/api-webui';
import { definePlugin, lifecycle, logger, optional, type ProviderEntry, services } from '@aalis/core';
import { toSource } from '@aalis/schema-i18n';
import { identityKey, parseIdentityKey } from '@aalis/schema-message';
import { t } from './texts.js';
import { createUploadPage } from './upload.js';
import { registerWorksPage } from './webui.js';

const GROUP = 'works-publish';
function managed(entry: ProviderEntry<WorksSite>) {
  return entry.use.management;
}
function destination(
  site: { list(): ProviderEntry<WorksSite>[] },
  preferred: readonly (string | undefined)[],
  target?: unknown,
) {
  return selectDestination(site.list(), preferred, target === undefined ? undefined : String(target));
}

type Holders = readonly [UserIdentity, ...UserIdentity[]];
/** 一件作品的主人记录在私有目录里的位置：按远端身份（十六进制，身份里可能有斜杠）与作品名各一份 */
const holdingPath = (identity: string, name: string) =>
  `uploaders/${Buffer.from(identity).toString('hex')}/${name}.json`;
/** 读出的主人记录：people 是「平台:账号」、至少一个，version 是记下时的版本（由调用方与现在的版本比）；形状不对的当作没有 */
function parseHolding(raw: string): { holders: Holders; version: unknown } | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof value !== 'object' || value === null) return undefined;
  const { people, version } = value as Record<string, unknown>;
  if (!Array.isArray(people)) return undefined;
  const parsed = people.map(key => (typeof key === 'string' ? parseIdentityKey(key) : undefined));
  const [first, ...rest] = parsed;
  if (!first || rest.some(who => who === undefined)) return undefined;
  return { holders: [first, ...(rest as UserIdentity[])], version };
}
/** 对一件作品做的事（更新、下线）的判定：有主人的带主人（这一轮的人都在其中才算范围内），没有的在范围外 */
const workJudgment = (holders: Holders | undefined): Judgment => ({
  ok: true,
  inRange: false,
  ...(holders && { holders }),
});

/** 字节数写成给人看的大小 */
function sizeOf(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

interface Listed {
  /** 能发的文件：相对文件夹的路径、真实路径与大小 */
  files: Array<{ rel: string; path: string; size: number }>;
  /** 不能发的，一条一句 */
  problems: string[];
}

/** 列出文件夹 root（真实路径）里要发到目的地 site 的文件；数过上限就不再往下列 */
async function listFiles(view: LocalFiles, root: string, site: WorksSite): Promise<Listed> {
  const listed: Listed = { files: [], problems: [] };
  const walk = async (dir: string, prefix: string): Promise<void> => {
    for (const entry of await view.list(dir)) {
      if (listed.files.length + listed.problems.length > LIMITS.files) return;
      if (entry.name.startsWith('.')) continue;
      const rel = prefix + entry.name;
      // 列出的路径是上级的真实路径接上名字，取真实路径换了的就是链接
      if ((await view.stat(entry.path)).path !== entry.path) listed.problems.push(`${rel}：是符号链接`);
      else if (entry.isDirectory) await walk(entry.path, `${rel}/`);
      else {
        const problem = sitePathProblem(rel, site);
        if (problem) listed.problems.push(`${rel}：${problem}`);
        else listed.files.push({ rel, path: entry.path, size: entry.size });
      }
    }
  };
  await walk(root, '');
  return listed;
}

export default definePlugin({
  name: '@aalis/plugin-publish-review',
  displayName: t('displayName'),
  subsystem: 'tools',
  uses: {
    webui: optional(webuiServer),
    tools: optional(tools),
    site: worksSite,
    services,
    lifecycle,
    reach,
    storage,
    logger,
    contributions: optional(contributions),
  },
  apply({ webui, tools, site, services, lifecycle, reach, storage, logger, contributions }) {
    // 本插件与全局给作品站设的偏好：选中的那一家是其中之一才算明确选定
    const preferred = () => [
      services.use.preferred(worksSite, { for: lifecycle.use.id }),
      services.use.preferred(worksSite),
    ];
    registerWorksPage(webui.use, () => site.list(), preferred);
    lifecycle.use.onDispose(createUploadPage(webui.use, () => site.list(), preferred));
    // 更新与下线按作品的主人判：说明交给权限的实现列出
    if (contributions.present)
      contributions.use.contribute('authority:scope', {
        id: 'work:operate',
        label: t('workScopeLabel'),
        rule: t('workScopeRule'),
      });

    /** 这件作品现在的主人：记录的版本是 version 时才算 */
    async function holdersOf(identity: string, name: string, version: string): Promise<Holders | undefined> {
      let raw: string;
      try {
        raw = String(await storage.use.own.readFile(holdingPath(identity, name), 'utf8'));
      } catch (err) {
        if (isStorageNotFound(err)) return undefined;
        throw err;
      }
      const holding = parseHolding(raw);
      return holding?.version === version ? holding.holders : undefined;
    }
    /** 发出去之后记下主人与新的版本；记不下只记 warn：作品已经发出去了，之后这件作品只是没有主人 */
    async function recordHolders(management: WorksManagement, name: string, holders: Holders, signal?: AbortSignal) {
      try {
        const work = await management.get(name, signal);
        if (!work) return;
        const people = holders.map(who => identityKey(who.platform, who.userId));
        await storage.use.own.writeFile(
          holdingPath(management.identity, name),
          JSON.stringify({ people, version: work.version }),
        );
      } catch (err) {
        logger.use.warn(`作品 ${name} 已发出，主人没有记下：${err instanceof Error ? err.message : String(err)}`);
      }
    }

    tools.use.registerGroup({
      name: GROUP,
      label: t('groupLabel'),
      summary: t('groupSummary'),
      description: '把本机文件夹里的静态网页发到网上',
    });
    function register(
      name: string,
      description: string,
      properties: Record<string, unknown>,
      required: string[],
      policy: OperationPolicy,
      handler: (args: Record<string, unknown>, ctx: ToolCallContext) => Promise<string>,
      scope: { touches?: readonly [string, ...string[]] } = {},
    ) {
      tools.use.register({
        definition: {
          type: 'function',
          function: {
            name,
            description,
            parameters: { type: 'object', properties, required, additionalProperties: false },
          },
        },
        policy,
        ...scope,
        groups: [GROUP],
        handler,
      });
    }
    register(
      'site_destinations',
      '列出当前可用作品站目的地及管理能力',
      {},
      [],
      { level: 0, confirm: false },
      async () => JSON.stringify(listDestinations(site.list(), preferred())),
    );
    register(
      'site_list',
      '列出当前目的地的作品；仅查询已允许公开的作品',
      { destination: { type: 'string' } },
      [],
      { level: 0, confirm: false },
      async (args, ctx) => {
        const entry = destination(site, preferred(), args.destination);
        const m = managed(entry);
        if (!m) throw new Error('这个目的地不支持列出作品');
        const result = await m.list(ctx.signal);
        return JSON.stringify(result);
      },
    );
    register(
      'site_get',
      '查询指定作品',
      { destination: { type: 'string' }, name: { type: 'string' } },
      ['name'],
      { level: 0, confirm: false },
      async (args, ctx) => {
        const entry = destination(site, preferred(), args.destination);
        const m = managed(entry);
        if (!m) throw new Error('这个目的地不支持查询作品');
        return JSON.stringify((await m.get(String(args.name), ctx.signal)) ?? null);
      },
    );
    // 下线：新建它的那一轮的人动自己的作品在范围内，0 级；别人的作品在范围外，只限 owner（范围外一律要确认）
    register(
      'site_unpublish',
      '下线一件作品：删掉它在目的地上的全部内容，网址随之打不开',
      { destination: { type: 'string' }, name: { type: 'string' } },
      ['name'],
      { level: 'owner', inScope: 0, confirm: false },
      async (args, ctx) => {
        const name = String(args.name);
        if (!WORK_NAME.test(name)) throw new Error('作品名不合写法');
        const entry = destination(site, preferred(), args.destination),
          m = managed(entry);
        if (!m) throw new Error('这个目的地不支持下线');
        const identity = m.identity;
        const before = await m.get(name, ctx.signal);
        if (!before) throw new Error('作品不存在');
        const verdict = await ctx.approveFor([workJudgment(await holdersOf(identity, name, before.version))]);
        if (!verdict.ok) throw new Error(toSource(verdict.reason));
        const current = managed(entry);
        if (!current || current.identity !== identity) throw new Error('目的地已变化，请重新操作');
        await current.unpublish(name, before.version, ctx.signal);
        return JSON.stringify({ removed: before.url });
      },
      { touches: ['work:operate'] },
    );

    /** 新建与更新共用：读文件夹、交判定、核文件、发出去；更新另交作品的判定，发出去之后记录跟上新版本 */
    async function publishFolder(args: Record<string, unknown>, ctx: ToolCallContext, mode: 'create' | 'update') {
      const entry = destination(site, preferred(), args.destination);
      const initial = managed(entry);
      const initialIdentity = initial?.identity;
      const name = String(args.name);
      if (!WORK_NAME.test(name)) {
        throw new Error(`作品名 ${name} 不合写法：只能用小写字母、数字与连字符，1 到 28 个字符，首尾不是连字符`);
      }
      if (mode === 'update' && !initial) throw new Error('这个目的地不支持更新');
      const url = await entry.use.urlOf(name, ctx.signal);
      const before = initial ? await initial.get(name, ctx.signal) : undefined;
      if (mode === 'create' && before) throw new Error('作品已存在；更新用 site_update 并给当前版本');
      if (mode === 'update' && (!before || before.version !== args.expectedVersion))
        throw new Error('作品版本不匹配；请重新查询后更新');
      const holders =
        mode === 'update' && initialIdentity !== undefined && before
          ? await holdersOf(initialIdentity, name, before.version)
          : undefined;

      const local = await localCall({ reach: reach.use, storage: storage.use }, ctx);
      const dir = local.credential.at(String(args.path));
      let judgments: readonly Judgment[] = [];
      const view = await local.credential.require([{ effect: 'read', path: dir }], async j => {
        judgments = j;
        return ctx.approveFor(mode === 'update' ? [...j, workJudgment(holders)] : j);
      });
      if (!view.allowed) throw new Error(view.message);
      const fs = storage.use.local(local.credential);
      const realDir = (await fs.stat(dir)).path;
      const { files, problems } = await listFiles(fs, realDir, entry.use);
      if (files.length + problems.length > LIMITS.files) throw new Error(`文件多于 ${LIMITS.files} 个，没有发`);
      if (problems.length > 0) throw new Error(`这些文件发不了，整个文件夹没有发：\n${problems.join('\n')}`);
      if (!files.some(file => file.rel === 'index.html')) throw new Error('文件夹根上没有 index.html，没有发');
      if (files.reduce((sum, file) => sum + file.size, 0) > LIMITS.bytes) {
        throw new Error(`文件合计超过 ${sizeOf(LIMITS.bytes)}，没有发`);
      }

      // 文件夹在范围内、不用问时，每个要发的真实文件也要这样：受保护的文件不借文件夹的判定发出去。不给批准函数，有一个要问的
      // 就整个不发，不另出卡
      if (judgments.every(j => j.ok && j.inRange && !j.ask)) {
        const fileVerdict = await local.credential.require(
          files.map(file => ({ effect: 'read' as const, path: file.path })),
        );
        if (!fileVerdict.allowed) throw new Error(`整个文件夹没有发：${fileVerdict.message}`);
      }
      const read: SiteFile[] = [];
      for (const file of files) read.push({ path: file.rel, bytes: (await fs.readFile(file.path)) as Buffer });
      const total = read.reduce((sum, file) => sum + file.bytes.byteLength, 0);
      if (total > LIMITS.bytes) throw new Error(`文件实际合计超过 ${sizeOf(LIMITS.bytes)}，没有发`);

      const current = managed(entry);
      if (initial) {
        if (!current || current.identity !== initialIdentity) throw new Error('目的地已变化，请重新操作');
        const latest = await current.get(name, ctx.signal);
        if (mode === 'create' && latest) throw new Error('作品已存在，请重新操作');
        if (mode === 'update' && latest?.version !== before?.version) throw new Error('作品版本已变化，请重新操作');
        const published = await current.publish(name, read, before?.version ?? null, ctx.signal);
        const [first, ...rest] = ctx.people;
        const owners = mode === 'create' ? first && ([first, ...rest] as Holders) : holders;
        if (owners) await recordHolders(current, name, owners, ctx.signal);
        return JSON.stringify({ url: published, files: read.length });
      }
      // 只能发布的旧目的地查不了同名作品，发出去就换掉这个名字原有的内容
      if (current) throw new Error('目的地能力已变化，请重新操作');
      if ((await entry.use.urlOf(name, ctx.signal)) !== url) throw new Error('目的地网址已变化，请重新操作');
      return JSON.stringify({ url: await entry.use.deploy(name, read, ctx.signal), files: read.length });
    }

    const fileRule =
      `只发网页、样式、脚本与图片（${STATIC_EXTENSIONS.join('、')}），文件夹根上要有 index.html；以点开头的文件与文件夹不发；` +
      `有别的类型、符号链接，或多于 ${LIMITS.files} 个文件、合计超过 ${sizeOf(LIMITS.bytes)} 时整个不发并写明原因。`;
    const folder = {
      path: { type: 'string', description: '要发的文件夹：绝对路径，或相对当前目录的路径' },
      name: {
        type: 'string',
        description: '作品名，也是网址的一段：小写字母、数字与连字符，1 到 28 个字符，首尾不是连字符',
      },
      destination: { type: 'string', description: '目的地登记 ID；多目的地时须明确指定' },
    };
    // 新建与更新读本机：两行门槛都只有 owner（owner 可在权限页调低范围内的一行）；更新另按作品的主人判
    register(
      'site_publish',
      `把本机一个文件夹里的静态网页发到网上，作为一件新作品，交回网址。${fileRule}已有同名作品时不发，更新用 site_update。`,
      folder,
      ['path', 'name'],
      { level: 'owner', confirm: false },
      (args, ctx) => publishFolder(args, ctx, 'create'),
      { touches: ['local:read'] },
    );
    register(
      'site_update',
      `用本机一个文件夹里的静态网页换掉一件已发的作品，网址不变。${fileRule}要给 site_get 查到的当前版本。`,
      { ...folder, expectedVersion: { type: 'string', description: 'site_get 查到的当前版本' } },
      ['path', 'name', 'expectedVersion'],
      { level: 'owner', confirm: false },
      (args, ctx) => publishFolder(args, ctx, 'update'),
      { touches: ['local:read', 'work:operate'] },
    );
  },
});
