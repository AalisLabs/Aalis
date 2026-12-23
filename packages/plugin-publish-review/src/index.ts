// ============================================================
// @aalis/plugin-publish-review —— 发布审核：把静态网页备成稿子、交给作品站发出去，管理已发的作品
//
// 发布分两步：site_prepare 把本机文件夹读成一份内容不再变的稿子（drafts.ts），site_publish 把稿子发出去，新建与更新都由它做；
// 从浏览器传来的（upload.ts）也存成稿子，在作品管理页（webui.ts）预览、发布。备稿之后目的地或线上版本变了的不发。
// 要不要人批由权限守卫按门槛判，工具只交一次判定：备稿交读文件夹的那一项（与文件工具同一种判定），发布与下线交这件作品的：
// 新建按备稿的人，更新与下线按作品的主人。作品的主人是新建它时备稿的人，记在本插件的私有目录（不发到作品站），连同发布写入的
// 版本：版本对不上（在别处改过）的不算。文件夹在范围内、不用问时，每个要发的文件也要这样，否则整个不备、不再交判定（受保护的文件
// 不借文件夹的判定发出去）。本地存储不列断开的符号链接，备稿时不收也不报。工具跳过以点开头的项。其余列出的项中有符号链接就整个
// 不备。文件要是静态网页的类型，合计不超过上限，根上要有 index.html，有不合的整个不备并写明是哪些。令牌在作品站的配置里，本插件
// 与模型都碰不到。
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
import { definePlugin, lifecycle, logger, optional, type ProviderEntry, services } from '@aalis/core';
import { TextError, toSource } from '@aalis/schema-i18n';
import { identityKey, parseIdentityKey } from '@aalis/schema-message';
import { createDraftStore, DRAFT_KEEP_DAYS, type DraftBuild, type DraftHead, MAX_DRAFTS } from './drafts.js';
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
/** 对一件作品做的事（发布、下线）的判定：有主人的带主人（这一轮的人都在其中才算范围内），没有的在范围外 */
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
          if (total > LIMITS.bytes) throw new Error(`文件合计超过 ${sizeLimit}，没有备稿`);
          listed.files.push({ rel, path: entry.path });
        }
      }
      if (listed.files.length + listed.problems.length > LIMITS.files)
        throw new Error(`文件多于 ${LIMITS.files} 个，没有备稿`);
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
      checkedSite(entries, id, identity, () => new TextError(t('destinationReplaced'))).management;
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
    // 关之前等在发、在下线的落定：主人记录与稿子的去留跟得上线上
    lifecycle.use.onDispose(() => Promise.allSettled(changing.values()).then(() => {}));
    const drafts = createDraftStore(
      storage.use.own,
      lifecycle.use.signal,
      () => works.invalidate('drafts'),
      message => logger.use.warn(message),
    );
    const works = registerWorksPage(
      webui.use,
      entries,
      preferred,
      takeDown,
      drafts,
      id => {
        const { signal } = lifecycle.use;
        return publishDraft(id, signal).catch(err => {
          // 没发出去就被停用打断的：断开的原因是内核自己的说法，换成给 owner 看的
          throw err === signal.reason ? new TextError(t('publishStopped')) : err;
        });
      },
      discardDraft,
    );
    lifecycle.use.onDispose(createUploadPage(webui.use, entries, preferred, beginDraft));
    // 发布与下线按作品的主人判：说明交给权限的实现列出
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
      scope: Pick<RegisteredTool, 'touches' | 'parallel'> = {},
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
      { parallel: true },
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
      { parallel: true },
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
      { parallel: true },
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
      { touches: ['work:operate'] },
    );

    /** 稿子的目的地此刻的句柄：不在了、换了站点的不发 */
    const siteOf = ({ destination, identity }: DraftHead) =>
      checkedSite(entries, destination, identity, () => new TextError(t('draftDestinationChanged')));

    /** 开始备一份稿子：核作品名与目的地发不发得了它，记下站点身份与此刻的线上版本 */
    async function beginDraft(
      entry: ProviderEntry<WorksSite>,
      name: string,
      people: readonly UserIdentity[],
      signal?: AbortSignal,
    ): Promise<DraftBuild> {
      if (!WORK_NAME.test(name)) throw new TextError(t('badWorkName', { name }));
      const { identity } = entry.use.management;
      // 这个目的地发不了这个名字的（如与生产分支同名），读文件、传文件之前就拒
      await entry.use.urlOf(name, signal);
      const work = await currentSite(entry.id, identity).get(name, signal);
      return drafts.begin({ name, destination: entry.id, identity, version: work?.version ?? null, people });
    }

    /** 把文件夹备成稿子：读文件夹交判定、核文件，逐个读进稿子 */
    async function prepareFolder(args: Record<string, unknown>, ctx: ToolCallContext) {
      const { name, destination: id, path: directory } = args as WorkArgs & { path: string };
      const entry = destination(id);
      const build = await beginDraft(entry, name, ctx.people, ctx.signal);
      try {
        const local = await localCall({ reach: reach.use, storage: storage.use }, ctx);
        const dir = local.credential.at(directory);
        let judgments: readonly Judgment[] = [];
        const view = await local.credential.require([{ effect: 'read', path: dir }], async j => {
          judgments = j;
          return ctx.approveFor(j);
        });
        if (!view.allowed) throw new Error(view.message);
        const fs = storage.use.local(local.credential);
        const realDir = (await fs.stat(dir)).path;
        const { files, problems } = await listFiles(fs, realDir, entry.use);
        if (problems.length > 0) throw new Error(`这些文件发不了，整个文件夹没有备稿：\n${problems.join('\n')}`);
        if (!files.some(file => file.rel === 'index.html')) throw new Error('文件夹根上没有 index.html，没有备稿');

        // 文件夹在范围内、不用问时，每个要发的真实文件也要这样：受保护的文件不借文件夹的判定发出去。不给批准函数，有一个要问的
        // 就整个不备，不另出卡
        if (judgments.every(j => j.ok && j.inRange && !j.ask)) {
          const fileVerdict = await local.credential.require(
            files.map(file => ({ effect: 'read' as const, path: file.path })),
          );
          if (!fileVerdict.allowed) throw new Error(`整个文件夹没有备稿：${fileVerdict.message}`);
        }
        let total = 0;
        for (const file of files) {
          const bytes = await readLocalFileWithin(fs, file.path, LIMITS.bytes - total);
          if (typeof bytes === 'number') throw new Error(`文件实际合计超过 ${sizeLimit}，没有备稿`);
          total += bytes.byteLength;
          await build.add(file.rel, bytes);
        }
        ctx.signal?.throwIfAborted();
        const { id: draft, version } = await build.commit();
        const target = version === null ? { mode: 'create' } : { mode: 'update', version };
        return JSON.stringify({ draft, files: files.length, bytes: total, ...target });
      } catch (err) {
        await build.discard();
        throw err;
      }
    }

    /**
     * 发一份稿子，新建还是更新由备稿时的线上版本定；会话里的 site_publish 与作品管理页的「发布」都经它。approve 交这件作品的判定
     * （新建按备稿的人，更新按作品的主人），管理页的由 owner 在确认框里点过，不给。发成之后稿子删掉
     */
    async function publishDraft(id: string, signal?: AbortSignal, approve?: (judgment: Judgment) => Promise<void>) {
      const draft = await drafts.live(id);
      const { name, version } = draft;
      const path = holdingPath(draft.identity, name);
      /** 稿子还在，目的地与线上版本和备稿时一样 */
      const ready = async () => {
        await drafts.live(id);
        const work = await siteOf(draft).management.get(name, signal);
        if ((work?.version ?? null) !== version) throw new TextError(t('draftVersionChanged', { name }));
      };
      await waitForChange(path);
      await ready();
      const [first, ...rest] = draft.people;
      const holders = version !== null ? await holdersOf(path, version) : first && ([first, ...rest] satisfies Holders);
      await approve?.(workJudgment(holders));

      return change(path, async () => {
        signal?.throwIfAborted();
        await ready();
        const files: SiteFile[] = [];
        for (const file of draft.files)
          files.push({ path: file.path, bytes: (await drafts.read(draft, file.path)) as Buffer });
        const site = siteOf(draft);
        for (const file of files) {
          const problem = sitePathProblem(file.path, site);
          if (problem) throw new TextError(t('pathProblem', { path: file.path, problem }));
        }
        const { url, version: published } = await site.management.publish(name, files, version, signal);
        if (holders) await recordHolders(path, name, holders, published);
        await drafts.sweep(id);
        works.invalidate('works');
        return { name, url, files: files.length };
      });
    }

    /** 丢掉一份稿子，交回作品名。排进这件作品的改动里：正在发的等到有了结果，发成了就没有这份稿子可丢 */
    async function discardDraft(id: string): Promise<string> {
      const { identity, name } = await drafts.live(id);
      return change(holdingPath(identity, name), async () => {
        await drafts.live(id);
        await drafts.remove(id);
        return name;
      });
    }

    const fileRule =
      `只收网页、样式、脚本与图片（${STATIC_EXTENSIONS.join('、')}），文件夹根上要有 index.html；以点开头的文件与文件夹不收；` +
      `断开的符号链接不收也不报。列出的项有别的类型、符号链接，或多于 ${LIMITS.files} 个文件、合计超过 ${sizeLimit} 时整个不备并写明原因。`;
    // 只读本机、不改线上：与文件工具读文件夹同一档
    register(
      'site_prepare',
      '把本机一个文件夹里的静态网页备成一份稿子，交回稿子编号、文件数与字节数、是新建还是更新哪个版本。只读本机、不改线上，' +
        `备好之后内容不再变；发布用 site_publish。${fileRule}` +
        `同一件作品再备一次就换掉旧的一份；没发的稿子最多留 ${MAX_DRAFTS} 份、${DRAFT_KEEP_DAYS} 天。`,
      {
        path: { type: 'string', description: '要发的文件夹：绝对路径，或相对当前目录的路径' },
        name: {
          type: 'string',
          description: '作品名，也是网址的一段：小写字母、数字与连字符，1 到 28 个字符，首尾不是连字符',
        },
        destination: { type: 'string', description: '目的地登记 ID，有多个目的地且没有有效偏好时必填' },
      },
      ['path', 'name'],
      { level: 'owner', inScope: 0, confirm: false },
      prepareFolder,
      { touches: ['local:read'] },
    );
    // 两行门槛都只有 owner（owner 可在权限页调低范围内的一行）
    register(
      'site_publish',
      '把一份备好的稿子发到网上：新建作品，或换掉同名的作品、网址不变，交回网址。发的就是备稿时的内容；备稿之后线上的版本变了就不发，' +
        '要重新备稿。要人批时在理由里写明目的地、新建还是更新。卡过期或被拒，稿子还在：可以再提，' +
        '或等 owner 在网页的「作品管理」里看过预览再发。',
      {
        draft: { type: 'string', description: 'site_prepare 交回的稿子编号' },
        name: { type: 'string', description: '这份稿子的作品名，与备稿时的一致' },
      },
      ['draft', 'name'],
      { level: 'owner', confirm: false },
      async (args, ctx) => {
        const { draft: id, name } = args as { draft: string; name: string };
        // 审批卡列的是参数，批的人据作品名认是哪一件：对不上的不出卡
        const draft = await drafts.get(id);
        if (draft && draft.name !== name) throw new Error(`稿子 ${id} 是作品 ${draft.name} 的，不是 ${name}`);
        const { url, files } = await publishDraft(id, ctx.signal, async judgment => {
          const verdict = await ctx.approveFor([judgment]);
          if (!verdict.ok) throw new Error(toSource(verdict.reason));
        });
        return JSON.stringify({ url, files });
      },
      { touches: ['work:operate'] },
    );
  },
});
