// ============================================================
// @aalis/plugin-publish-review —— 发布审核：把本机文件夹里的静态网页交给作品站发出去，管理已发的作品
//
// 改动的工具三个：site_publish 新建、site_update 按版本更新、site_unpublish 下线。要不要人批由权限守卫按门槛判，工具只交一次
// 判定：读文件夹的那一项（与文件工具同一种判定），更新与下线另加这件作品的判定。作品的主人是新建它的那一轮的人，记在本插件的
// 私有目录（不发到作品站），连同发布写入的版本：版本对不上（在别处改过）的不算。文件夹在范围内、不用问时，每个要发的文件也要这样，
// 否则整个不发、不再交判定（受保护的文件不借文件夹的判定发出去）。本地存储不列断开的符号链接，发布工具不发也不报。
// 工具跳过以点开头的项。其余列出的项中有符号链接就整个不发。文件要是静态网页的类型，合计不超过上限，根上要有 index.html，
// 有不合的整个不发并写明是哪些。令牌在作品站的配置里，本插件与模型都碰不到。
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
  type WorksSite,
  worksSite,
} from '@aalis/api-publish';
import { reach } from '@aalis/api-reach';
import { isStorageNotFound, type LocalFiles, localCall, readLocalFileWithin, storage } from '@aalis/api-storage';
import { type RegisteredTool, type ToolCallContext, tools } from '@aalis/api-tools';
import { webuiServer } from '@aalis/api-webui';
import { definePlugin, lifecycle, logger, optional, services } from '@aalis/core';
import { toSource } from '@aalis/schema-i18n';
import { identityKey, parseIdentityKey } from '@aalis/schema-message';
import { t } from './texts.js';
import { createUploadPage } from './upload.js';
import { checkedSite, registerWorksPage } from './webui.js';

const GROUP = 'works-publish';
type Holders = [UserIdentity, ...UserIdentity[]];
/** 一件作品的主人记录在私有目录里的位置：按远端身份（十六进制，身份里可能有斜杠）与作品名各一份 */
const holdingPath = (identity: string, name: string) =>
  `uploaders/${Buffer.from(identity).toString('hex')}/${name}.json`;
/** 读出的主人记录：people 是「平台:账号」、至少一个，version 是那次发布写入的版本（由调用方与现在的版本比）；形状不对的当作没有 */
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
  if (!parsed.length || parsed.includes(undefined)) return undefined;
  return { holders: parsed as Holders, version };
}
/** 对一件作品做的事（更新、下线）的判定：有主人的带主人（这一轮的人都在其中才算范围内），没有的在范围外 */
const workJudgment = (holders: Holders | undefined): Judgment => ({
  ok: true,
  inRange: false,
  ...(holders && { holders }),
});

const sizeLimit = `${(LIMITS.bytes / 1024 / 1024).toFixed(1)} MB`;

interface Listed {
  /** 能发的文件：相对文件夹的路径与真实路径 */
  files: Array<{ rel: string; path: string }>;
  /** 不能发的，一条一句 */
  problems: string[];
}

/** 列出文件夹 root（真实路径）里要发到目的地 site 的文件；数过上限就不再往下列 */
async function listFiles(view: LocalFiles, root: string, site: WorksSite): Promise<Listed> {
  const listed: Listed = { files: [], problems: [] };
  let total = 0;
  const walk = async (dir: string, prefix: string): Promise<void> => {
    for (const entry of await view.list(dir)) {
      if (entry.name.startsWith('.')) continue;
      const rel = prefix + entry.name;
      // 列出的路径是上级的真实路径接上名字，取真实路径换了的就是链接
      if ((await view.stat(entry.path)).path !== entry.path) listed.problems.push(`${rel}：是符号链接`);
      else if (entry.isDirectory) await walk(entry.path, `${rel}/`);
      else {
        const problem = sitePathProblem(rel, site);
        if (problem) listed.problems.push(`${rel}：${problem}`);
        else {
          total += entry.size;
          if (total > LIMITS.bytes) throw new Error(`文件合计超过 ${sizeLimit}，没有发`);
          listed.files.push({ rel, path: entry.path });
        }
      }
      if (listed.files.length + listed.problems.length > LIMITS.files)
        throw new Error(`文件多于 ${LIMITS.files} 个，没有发`);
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
    const entries = () => site.list();
    const destination = (id?: string) => selectDestination(entries(), preferred(), id);
    const currentSite = (id: string, identity: string) =>
      checkedSite(entries, id, identity, () => new Error('目的地已变化，请重新操作')).management;
    // 站点可能先公开或删掉一版，再交回结果。同一作品的发布与下线依次做，各自连同主人记录；判主人时等前面的做完
    const changing = new Map<string, Promise<unknown>>();
    const waitForChange = (path: string) => Promise.allSettled([changing.get(path)]);
    async function change<T>(path: string, work: () => Promise<T>): Promise<T> {
      const current = waitForChange(path).then(work);
      changing.set(path, current);
      try {
        return await current;
      } finally {
        if (changing.get(path) === current) changing.delete(path);
      }
    }
    /** 下线一件作品并删掉主人记录；记录删不掉只记 warn：版本对不上作品站的记录本来就不算 */
    const takeDown = (identity: string, name: string, unpublish: () => Promise<void>) => {
      const path = holdingPath(identity, name);
      return change(path, async () => {
        await unpublish();
        await storage.use.own.delete(path).catch(err => {
          if (!isStorageNotFound(err))
            logger.use.warn(
              `作品 ${name} 已下线，主人记录没有删掉：${err instanceof Error ? err.message : String(err)}`,
            );
        });
      });
    };
    registerWorksPage(webui.use, entries, preferred, takeDown);
    lifecycle.use.onDispose(createUploadPage(webui.use, entries, preferred));
    // 更新与下线按作品的主人判：说明交给权限的实现列出
    contributions.use.contribute('authority:scope', {
      id: 'work:operate',
      label: t('workScopeLabel'),
      rule: t('workScopeRule'),
    });

    /** 这件作品现在的主人：记录的版本是 version 时才算 */
    async function holdersOf(path: string, version: string): Promise<Holders | undefined> {
      // 查询版本期间也可能有发布开始，站点已经返回的版本仍要等主人写入。
      await waitForChange(path);
      let raw: string;
      try {
        raw = String(await storage.use.own.readFile(path, 'utf8'));
      } catch (err) {
        if (isStorageNotFound(err)) return undefined;
        throw err;
      }
      const holding = parseHolding(raw);
      return holding?.version === version ? holding.holders : undefined;
    }
    /**
     * 发出去之后记下主人与这次写入的版本（publish 交回的，不另读：另读到的可能已是别处写的）；记不下只记 warn：作品已经发出去了，
     * 之后这件作品只是没有主人
     */
    async function recordHolders(path: string, name: string, holders: readonly UserIdentity[], version: string) {
      try {
        const people = holders.map(who => identityKey(who.platform, who.userId));
        await storage.use.own.writeFile(path, JSON.stringify({ people, version }));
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
    type WorkArgs = { name: string; destination?: string };
    function register(
      name: string,
      description: string,
      properties: Record<string, unknown>,
      required: string[],
      policy: OperationPolicy,
      handler: RegisteredTool['handler'],
      scope: Pick<RegisteredTool, 'touches' | 'inOrder'> = {},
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
      '列出当前可用作品站的登记 ID、名称、偏好与站点身份',
      {},
      [],
      { level: 0, confirm: false },
      async () => JSON.stringify(listDestinations(entries(), preferred())),
    );
    register(
      'site_list',
      '列出当前目的地的作品；仅查询已允许公开的作品',
      { destination: { type: 'string' } },
      [],
      { level: 0, confirm: false },
      async (args, ctx) => {
        const entry = destination(args.destination as string | undefined);
        const result = await entry.use.management.list(ctx.signal);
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
        const { name, destination: id } = args as WorkArgs;
        const entry = destination(id);
        return JSON.stringify((await entry.use.management.get(name, ctx.signal)) ?? null);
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
        const { name, destination: id } = args as WorkArgs;
        if (!WORK_NAME.test(name)) throw new Error('作品名不合写法');
        const entry = destination(id);
        const { identity } = entry.use.management;
        const path = holdingPath(identity, name);
        await waitForChange(path);
        const before = await currentSite(entry.id, identity).get(name, ctx.signal);
        if (!before) throw new Error('作品不存在');
        const holders = await holdersOf(path, before.version);
        const verdict = await ctx.approveFor([workJudgment(holders)]);
        if (!verdict.ok) throw new Error(toSource(verdict.reason));
        await takeDown(identity, name, () =>
          currentSite(entry.id, identity).unpublish(name, before.version, ctx.signal),
        );
        return JSON.stringify({ removed: before.url });
      },
      { touches: ['work:operate'], inOrder: true },
    );

    /** 新建与更新共用：读文件夹、交判定、核文件、发出去；更新另交作品的判定，发出去之后记录跟上新版本 */
    async function publishFolder(args: Record<string, unknown>, ctx: ToolCallContext, mode: 'create' | 'update') {
      type PublishArgs = WorkArgs & { path: string; expectedVersion?: string };
      const { name, destination: id, path: directory, expectedVersion } = args as PublishArgs;
      const entry = destination(id);
      const initialIdentity = entry.use.management.identity;
      if (!WORK_NAME.test(name)) {
        throw new Error(`作品名 ${name} 不合写法：只能用小写字母、数字与连字符，1 到 28 个字符，首尾不是连字符`);
      }
      // 这个目的地发不了这个名字的（如与生产分支同名），交判定、读文件之前就拒
      await entry.use.urlOf(name, ctx.signal);
      const path = holdingPath(initialIdentity, name);
      if (mode === 'update') await waitForChange(path);
      // 新建的，前面还有没做完的时发之前才看重不重名：它们可能正在下线同名的那一件
      const before =
        mode === 'create' && ctx.queued
          ? undefined
          : await currentSite(entry.id, initialIdentity).get(name, ctx.signal);
      if (mode === 'create' && before) throw new Error('作品已存在；更新用 site_update 并给当前版本');
      if (mode === 'update' && (!before || before.version !== expectedVersion))
        throw new Error('作品版本不匹配；请重新查询后更新');
      const holders = before ? await holdersOf(path, before.version) : undefined;

      const local = await localCall({ reach: reach.use, storage: storage.use }, ctx);
      const dir = local.credential.at(directory);
      let judgments: readonly Judgment[] = [];
      const view = await local.credential.require([{ effect: 'read', path: dir }], async j => {
        judgments = j;
        return ctx.approveFor(mode === 'update' ? [...j, workJudgment(holders)] : j);
      });
      if (!view.allowed) throw new Error(view.message);
      const fs = storage.use.local(local.credential);
      const realDir = (await fs.stat(dir)).path;
      const { files, problems } = await listFiles(fs, realDir, entry.use);
      if (problems.length > 0) throw new Error(`这些文件发不了，整个文件夹没有发：\n${problems.join('\n')}`);
      if (!files.some(file => file.rel === 'index.html')) throw new Error('文件夹根上没有 index.html，没有发');

      // 文件夹在范围内、不用问时，每个要发的真实文件也要这样：受保护的文件不借文件夹的判定发出去。不给批准函数，有一个要问的
      // 就整个不发，不另出卡
      if (judgments.every(j => j.ok && j.inRange && !j.ask)) {
        const fileVerdict = await local.credential.require(
          files.map(file => ({ effect: 'read' as const, path: file.path })),
        );
        if (!fileVerdict.allowed) throw new Error(`整个文件夹没有发：${fileVerdict.message}`);
      }
      const read: SiteFile[] = [];
      let total = 0;
      for (const file of files) {
        const bytes = await readLocalFileWithin(fs, file.path, LIMITS.bytes - total);
        if (typeof bytes === 'number') throw new Error(`文件实际合计超过 ${sizeLimit}，没有发`);
        total += bytes.byteLength;
        read.push({ path: file.rel, bytes });
      }

      return change(path, async () => {
        ctx.signal?.throwIfAborted();
        const latest = await currentSite(entry.id, initialIdentity).get(name, ctx.signal);
        if (mode === 'create' && latest) throw new Error('作品已存在，请重新操作');
        if (mode === 'update' && latest?.version !== before?.version) throw new Error('作品版本已变化，请重新操作');
        const published = await currentSite(entry.id, initialIdentity).publish(
          name,
          read,
          before?.version ?? null,
          ctx.signal,
        );
        const owners = before ? holders : ctx.people;
        if (owners?.length) await recordHolders(path, name, owners, published.version);
        return JSON.stringify({ url: published.url, files: read.length });
      });
    }

    const fileRule =
      `只发网页、样式、脚本与图片（${STATIC_EXTENSIONS.join('、')}），文件夹根上要有 index.html；以点开头的文件与文件夹不发；` +
      `断开的符号链接不发也不报。列出的项有别的类型、符号链接，或多于 ${LIMITS.files} 个文件、合计超过 ${sizeLimit} 时整个不发并写明原因。`;
    const folder = {
      path: { type: 'string', description: '要发的文件夹：绝对路径，或相对当前目录的路径' },
      name: {
        type: 'string',
        description: '作品名，也是网址的一段：小写字母、数字与连字符，1 到 28 个字符，首尾不是连字符',
      },
      destination: { type: 'string', description: '目的地登记 ID，有多个目的地且没有有效偏好时必填' },
    };
    // 新建与更新读本机：两行门槛都只有 owner（owner 可在权限页调低范围内的一行）；更新另按作品的主人判
    register(
      'site_publish',
      `把本机一个文件夹里的静态网页发到网上，作为一件新作品，交回网址。${fileRule}已有同名作品时不发，更新用 site_update。`,
      folder,
      ['path', 'name'],
      { level: 'owner', confirm: false },
      (args, ctx) => publishFolder(args, ctx, 'create'),
      { touches: ['local:read'], inOrder: true },
    );
    register(
      'site_update',
      `用本机一个文件夹里的静态网页换掉一件已发的作品，网址不变。${fileRule}要给 site_get 查到的当前版本。`,
      { ...folder, expectedVersion: { type: 'string', description: 'site_get 查到的当前版本' } },
      ['path', 'name', 'expectedVersion'],
      { level: 'owner', confirm: false },
      (args, ctx) => publishFolder(args, ctx, 'update'),
      { touches: ['local:read', 'work:operate'], inOrder: true },
    );
  },
});
