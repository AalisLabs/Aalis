// ============================================================
// @aalis/plugin-publish-review —— 发布审核：把本机文件夹里的静态网页交给作品站发出去，默认先要 owner 批准
//
// 工具 site_publish 收一个文件夹与作品名。读之前交触及判定，门槛与文件工具相同：判定为在范围内的谁都能读，其余的只限 owner，
// 要问的由权限守卫出卡。读出要发的文件：以点开头的不发；其余的都要是静态网页的类型、不是符号链接（它可以指到文件夹之外），合计不超过
// 上限，根上要有 index.html，有不合的整个不发并写明是哪些。限定授权内可直发，其余发出一张只有 owner 能批的审批卡，卡上写网址、每个文件与大小；
// 批了才把读出的字节交给作品站，发出去的就是卡上那些。令牌在作品站的配置里，本插件与模型都碰不到。
// ============================================================

import { isAbsolute } from 'node:path';
import { approvals } from '@aalis/api-approval';
import { authority, type Judgment } from '@aalis/api-authority';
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
import { type LocalFiles, localCall, storage } from '@aalis/api-storage';
import { type ToolCallContext, tools } from '@aalis/api-tools';
import { webuiServer } from '@aalis/api-webui';
import { config, definePlugin, optional, type ProviderEntry } from '@aalis/core';
import { defineConfig, parseConfig } from '@aalis/schema-config';
import { toSource } from '@aalis/schema-i18n';
import { t } from './texts.js';
import { createUploadPage } from './upload.js';
import { registerWorksPage } from './webui.js';

const TOOL = 'site_publish';
const GROUP = 'works-publish';
const configSchema = defineConfig({
  scopedGrants: {
    type: 'textarea',
    label: t('scopedGrantsLabel'),
    default: '[]',
    onInvalid: 'error',
    description: t('scopedGrantsDescription'),
  },
});
interface Grant {
  sessionId: string;
  platform: string;
  userId: string;
  path: string;
  destinationId: string;
  identity: string;
  name: string;
  allowUpdate?: boolean;
}
function grantsOf(raw: string): Grant[] {
  const parsed: unknown = JSON.parse(raw);
  if (
    !Array.isArray(parsed) ||
    !parsed.every(
      g =>
        g &&
        typeof g === 'object' &&
        ['sessionId', 'platform', 'userId', 'path', 'destinationId', 'identity', 'name'].every(
          k => typeof g[k] === 'string',
        ) &&
        isAbsolute(g.path) &&
        (g.allowUpdate === undefined || typeof g.allowUpdate === 'boolean'),
    )
  ) {
    throw new Error('限定发布授权须为包含准确会话、真实绝对目录、目的地、远端身份和作品名的 JSON 数组');
  }
  return parsed as Grant[];
}
function managed(entry: ProviderEntry<WorksSite>) {
  return entry.use.management;
}
function destination(site: { list(): ProviderEntry<WorksSite>[] }, target?: unknown) {
  return selectDestination(site.list(), target === undefined ? undefined : String(target));
}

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

/** 列出文件夹 root（真实路径）里要发的文件；数过上限就不再往下列 */
async function listFiles(view: LocalFiles, root: string): Promise<Listed> {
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
        const problem = sitePathProblem(rel);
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
  configSchema,
  uses: {
    config: config,
    webui: optional(webuiServer),
    tools: optional(tools),
    site: worksSite,
    reach,
    storage,
    approvals,
    authority,
  },
  apply({ config, webui, tools, site, reach, storage, approvals, authority }) {
    registerWorksPage(webui.use, () => site.list());
    createUploadPage(webui.use, () => site.list());
    // 宿主配置的更高门槛由 approveFor 判定；此处只在触及判定已放行、且精确授权命中时省去第二张站点发布卡。
    const grants = grantsOf(parseConfig(configSchema, config.use).scopedGrants);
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
      handler: (args: Record<string, unknown>, ctx: ToolCallContext) => Promise<string>,
      policy = { level: 'owner' as const, inScope: 0, confirm: false },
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
        scoped: true,
        groups: [GROUP],
        handler,
      });
    }
    register(
      'site_destinations',
      '列出当前可用作品站目的地及管理能力',
      {},
      [],
      async (_args, ctx) => {
        const verdict = await ctx.approveFor([{ ok: true, inRange: true }]);
        if (!verdict.ok) throw new Error(toSource(verdict.reason));
        return JSON.stringify(listDestinations(site.list()));
      },
      { level: 'owner', inScope: 0, confirm: false },
    );
    register(
      'site_list',
      '列出当前目的地的作品；仅查询已允许公开的作品',
      { destination: { type: 'string' } },
      [],
      async (args, ctx) => {
        const verdict = await ctx.approveFor([{ ok: true, inRange: true }]);
        if (!verdict.ok) throw new Error(toSource(verdict.reason));
        const entry = destination(site, args.destination);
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
      async (args, ctx) => {
        const verdict = await ctx.approveFor([{ ok: true, inRange: true }]);
        if (!verdict.ok) throw new Error(toSource(verdict.reason));
        const entry = destination(site, args.destination);
        const m = managed(entry);
        if (!m) throw new Error('这个目的地不支持查询作品');
        return JSON.stringify((await m.get(String(args.name), ctx.signal)) ?? null);
      },
    );
    register(
      'site_unpublish',
      '下线一件作品，须由 owner 审批',
      { destination: { type: 'string' }, name: { type: 'string' }, reason: { type: 'string' } },
      ['name', 'reason'],
      async (args, ctx) => {
        const name = String(args.name);
        if (!WORK_NAME.test(name)) throw new Error('作品名不合写法');
        const entry = destination(site, args.destination),
          m = managed(entry);
        const identity = m?.identity;
        if (!m) throw new Error('这个目的地不支持下线');
        const before = await m.get(name, ctx.signal);
        if (!before) throw new Error('作品不存在');
        const control = await ctx.approveFor([{ ok: true, inRange: false }]);
        if (!control.ok) throw new Error(toSource(control.reason));
        const outcome = await approvals.use.request(
          {
            sessionId: ctx.sessionId,
            turnId: ctx.turnId,
            callId: ctx.callId,
            people: ctx.people,
            tool: 'site_unpublish',
            alias: 'site_unpublish',
            args: { name, destination: entry.id },
            rule: '下线作品要 owner 批准',
            approver: 'owner',
            reason: String(args.reason),
            asks: [`目的地 ${entry.id}`, `下线 ${before.url}`, `当前版本 ${before.version}`],
            canAnswer: who => authority.use.isOwner(who.platform, who.userId),
          },
          ctx.signal,
        );
        if (!outcome.approved) throw new Error(outcome.message);
        const current = managed(entry);
        if (!current || current.identity !== identity) throw new Error('目的地已变化，请重新操作');
        return JSON.stringify(await current.unpublish(name, before.version, ctx.signal));
      },
    );
    tools.use.register({
      definition: {
        type: 'function',
        function: {
          name: TOOL,
          description:
            '把本机一个文件夹里的静态网页发到网上，交回网址。只发网页、样式、脚本与图片' +
            `（${STATIC_EXTENSIONS.join('、')}），文件夹根上要有 index.html；以点开头的文件与文件夹不发；` +
            `有别的类型、符号链接，或多于 ${LIMITS.files} 个文件、合计超过 ${sizeOf(LIMITS.bytes)} 时整个不发并写明原因。` +
            '默认由 owner 审批；新建不能覆盖同名作品，更新须提供当前版本。',
          parameters: {
            type: 'object',
            properties: {
              path: { type: 'string', description: '要发的文件夹：绝对路径，或相对当前目录的路径' },
              name: {
                type: 'string',
                description: '作品名，也是网址的一段：小写字母、数字与连字符，1 到 28 个字符，首尾不是连字符',
              },
              destination: { type: 'string', description: '目的地登记 ID；多目的地时须明确指定' },
              mode: { type: 'string', enum: ['create', 'update'], description: '新建或更新；旧调用视为新建' },
              expectedVersion: { type: 'string', description: '更新时所见的准确版本' },
              reason: { type: 'string', description: '为什么发、谁要发的，写在给 owner 的审批卡上' },
            },
            required: ['path', 'name', 'reason'],
            additionalProperties: false,
          },
        },
      },
      // 读本机：与文件工具同一个门槛；发出去另由下面的审批卡把关
      policy: { level: 'owner', inScope: 0, confirm: false },
      scoped: true,
      groups: [GROUP],
      async handler(args, ctx) {
        const { reason, ...shown } = args;
        const entry = destination(site, args.destination);
        const initial = managed(entry);
        const initialIdentity = initial?.identity;
        if (args.mode !== undefined && args.mode !== 'create' && args.mode !== 'update')
          throw new Error('mode 只能是 create 或 update');
        const mode = args.mode === 'update' ? 'update' : 'create';
        const name = String(args.name);
        if (!WORK_NAME.test(name)) {
          throw new Error(`作品名 ${name} 不合写法：只能用小写字母、数字与连字符，1 到 28 个字符，首尾不是连字符`);
        }
        const url = await entry.use.urlOf(name, ctx.signal);
        const before = initial ? await initial.get(name, ctx.signal) : undefined;
        if (before?.state === 'cleanup-pending')
          throw new Error('作品正在等待下线清理；请重试下线，清理完成前不能新建或更新');
        if (initial && mode === 'create' && before) throw new Error('作品已存在；更新须指定 mode=update 和当前版本');
        if (mode === 'update' && (!initial || !before || before.version !== args.expectedVersion))
          throw new Error('作品版本不匹配；请重新查询后更新');

        const local = await localCall({ reach: reach.use, storage: storage.use }, ctx);
        const dir = local.credential.at(String(args.path));
        let judgments: readonly Judgment[] = [];
        const view = await local.credential.require([{ effect: 'read', path: dir }], async j => {
          judgments = j;
          return ctx.approveFor(j);
        });
        if (!view.allowed) throw new Error(view.message);
        const fs = storage.use.local(local.credential);
        const realDir = (await fs.stat(dir)).path;
        const { files, problems } = await listFiles(fs, realDir);
        if (files.length + problems.length > LIMITS.files) throw new Error(`文件多于 ${LIMITS.files} 个，没有发`);
        if (problems.length > 0) throw new Error(`这些文件发不了，整个文件夹没有发：\n${problems.join('\n')}`);
        if (!files.some(file => file.rel === 'index.html')) throw new Error('文件夹根上没有 index.html，没有发');
        if (files.reduce((sum, file) => sum + file.size, 0) > LIMITS.bytes) {
          throw new Error(`文件合计超过 ${sizeOf(LIMITS.bytes)}，没有发`);
        }

        // 每个将公开的真实文件再判一次，防止目录内受保护文件借根目录授权越过边界。
        if (judgments.every(j => j.ok && j.inRange && !j.ask)) {
          const fileVerdict = await local.credential.require(
            files.map(file => ({ effect: 'read' as const, path: file.path })),
            async j => {
              judgments = [...judgments, ...j];
              return ctx.approveFor(j);
            },
          );
          if (!fileVerdict.allowed) throw new Error(fileVerdict.message);
        }
        const read: SiteFile[] = [];
        for (const file of files) read.push({ path: file.rel, bytes: (await fs.readFile(file.path)) as Buffer });
        const total = read.reduce((sum, file) => sum + file.bytes.byteLength, 0);
        if (total > LIMITS.bytes) throw new Error(`文件实际合计超过 ${sizeOf(LIMITS.bytes)}，没有发`);
        const scopeGrant =
          initial &&
          (mode === 'create' ? !before : !!before) &&
          judgments.length === files.length + 1 &&
          judgments.every(j => j.ok === true && j.inRange === true && !j.ask) &&
          ctx.people.length === 1 &&
          grants.some(
            g =>
              g.sessionId === ctx.sessionId &&
              g.platform === ctx.people[0]?.platform &&
              g.userId === ctx.people[0]?.userId &&
              g.path === realDir &&
              g.destinationId === entry.id &&
              g.identity === initialIdentity &&
              g.name === name &&
              (mode === 'create' || g.allowUpdate === true),
          );
        const outcome = scopeGrant
          ? { approved: true, message: '' }
          : await approvals.use.request(
              {
                sessionId: ctx.sessionId,
                turnId: ctx.turnId,
                callId: ctx.callId,
                people: ctx.people,
                tool: TOOL,
                alias: TOOL,
                args: shown,
                rule: initial ? '发布网页要 owner 批准' : '旧作品站无法检查同名覆盖，发布要 owner 批准',
                approver: 'owner',
                reason: String(reason),
                asks: [
                  `目的地 ${entry.id}`,
                  `${mode === 'update' ? `更新版本 ${before?.version}` : '新建作品'}：${url}`,
                  ...read.map(file => `${file.path}（${sizeOf(file.bytes.byteLength)}）`),
                  `共 ${read.length} 个文件，${sizeOf(total)}`,
                ],
                canAnswer: who => authority.use.isOwner(who.platform, who.userId),
              },
              ctx.signal,
            );
        if (!outcome.approved) throw new Error(outcome.message);
        const current = managed(entry);
        if (initial) {
          if (!current || current.identity !== initialIdentity) throw new Error('目的地已变化，请重新操作');
          const latest = await current.get(name, ctx.signal);
          if (latest?.state === 'cleanup-pending')
            throw new Error('作品正在等待下线清理；请重试下线，清理完成前不能新建或更新');
          if (mode === 'create' && latest) throw new Error('作品已存在，请重新操作');
          if (mode === 'update' && latest?.version !== before?.version) throw new Error('作品版本已变化，请重新操作');
          if (mode === 'update' && !before) throw new Error('作品不存在');
          const published = await current.publish(
            name,
            read,
            mode === 'create' ? null : (before?.version ?? null),
            ctx.signal,
          );
          return JSON.stringify({ url: published, files: read.length });
        }
        if (current) throw new Error('目的地能力已变化，请重新操作');
        if ((await entry.use.urlOf(name, ctx.signal)) !== url) throw new Error('目的地网址已变化，请重新操作');
        return JSON.stringify({ url: await entry.use.deploy(name, read, ctx.signal), files: read.length });
      },
    });
  },
});
