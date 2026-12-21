// ============================================================
// @aalis/plugin-publish-cloudflare —— Cloudflare Pages 发布：把作品发到 Cloudflare Pages
//
// 一个 Direct Upload 的 Pages 项目装全部作品：每件作品发到与作品同名的分支，网址是这个分支的别名
// https://<作品名>.<项目的子域>，一件作品一个源（浏览器按源隔开脚本与本地存储）。同名的再发是在同一个分支上建新部署，别名
// 随之指过去，新部署成功后删掉这件作品更早的部署。下线删掉这个分支上的全部部署，网址随之打不开。生产分支不发作品：发到它
// 上面会换掉项目的主站，网址也不是分支别名。
//
// 发一次：读远端状态 → 取上传凭据 → 传文件 → 建部署 → 等部署落定。文件在资产存储里的键每次都随机取：服务端不核对键与内容、
// 同一个键以第一次写入为准，按内容算的键别人能预先算出、抢先传别的内容上去。键不复用，所以不登记已传的键，也不先问缺哪些。
// 令牌只进发往 API 的请求头；Cloudflare 回的错误原文交出去之前去掉令牌与上传凭据。
// ============================================================

import { setTimeout as sleep } from 'node:timers/promises';
import { type Network, network } from '@aalis/api-network';
import {
  contentTypeOf,
  type PublishedWork,
  type SiteFile,
  WORK_NAME,
  type WorksSite,
  worksSite,
} from '@aalis/api-publish';
import type {} from '@aalis/api-webui'; // 加载插件定义的 subsystem 字段声明
import { config, definePlugin, type LifecycleCap, type Logger, lifecycle, logger, provide } from '@aalis/core';
import { type ConfigOf, defineConfig, parseConfig } from '@aalis/schema-config';
import { TextError, type TextRef, textClauses, textOf } from '@aalis/schema-i18n';
import { t } from './texts.js';

/** Bearer 令牌的写法（RFC 6750 第 2.1 节的 b64token）：夹了换行等字符的放进请求头时，fetch 的报错会带出原值 */
const B64TOKEN = '[A-Za-z0-9._~+/-]+=*';
/** Cloudflare 交回的上传凭据整串按它核 */
const BEARER_TOKEN = new RegExp(`^${B64TOKEN}$`);

const configSchema = defineConfig({
  accountId: {
    type: 'string',
    label: t('accountIdLabel'),
    required: true,
    onInvalid: 'error',
    pattern: '^[0-9a-f]{32}$',
    description: t('accountIdDescription'),
  },
  projectName: {
    type: 'string',
    label: t('projectNameLabel'),
    required: true,
    onInvalid: 'error',
    pattern: '^[a-z0-9][a-z0-9-]*$',
    description: t('projectNameDescription'),
  },
  label: {
    type: 'string',
    label: t('labelLabel'),
    description: t('labelDescription'),
  },
  apiToken: {
    type: 'string',
    label: t('apiTokenLabel'),
    required: true,
    secret: true,
    onInvalid: 'error',
    // 首尾的空白（如密钥文件里块写法带的换行）照收，激活时去掉（见 apply，\s 与 trim 认的是同一组字符）；中间不许有
    pattern: `^\\s*${B64TOKEN}\\s*$`,
    description: t('apiTokenDescription'),
  },
  apiBase: {
    type: 'string',
    label: t('apiBaseLabel'),
    format: 'base-url',
    pattern: '[^/]$',
    onInvalid: 'error',
    default: 'https://api.cloudflare.com/client/v4',
    description: t('apiBaseDescription'),
  },
});

/** 一个请求最多等多久：传 25 MB 也够 */
const REQUEST_TIMEOUT_MS = 5 * 60_000;
/** 等部署完成：隔多久查一次，最多等多久 */
const POLL_MS = 1000;
const DEPLOY_TIMEOUT_MS = 120_000;

interface Deployment {
  id: string;
  /** 只有分支上最新一次成功的部署带分支别名，更早的是 null */
  aliases?: string[] | null;
  modified_on?: string;
  deployment_trigger?: { metadata?: { branch?: string } };
  latest_stage?: { name?: string; status?: string };
}

/** 列表应答带的分页信息 */
interface PageInfo {
  total_pages?: number;
  total_count?: number;
  page?: number;
  count?: number;
  per_page?: number;
}

const filled = (value: unknown): value is string => typeof value === 'string' && value !== '';

/** Cloudflare 明确回了失败：应答是它的写法、success 为 false，不是网关回的（HTTP 502、504 这类） */
class Refused extends TextError {}

/** 发出就可能已生效的请求没成时怎么报：Cloudflare 明确回了失败的照它说的报，没收到明确结果的报 `key` 那一句 */
const unconfirmed = (key: 'maybePublished' | 'maybeRemoved') => (err: unknown) => {
  throw err instanceof Refused ? err : new TextError(t(key, { error: textOf(err) }), { cause: err });
};

/** 等 promise 落定；signal 先结束时随即按它的原因抛出，promise 照旧做完 */
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}
const successful = (d: Deployment) => d.latest_stage?.name === 'deploy' && d.latest_stage.status === 'success';
/** 还没落定：没成功，也没停在失败、取消、跳过这几种终态 */
const pending = (d: Deployment) =>
  !successful(d) && !['failure', 'canceled', 'skipped'].includes(d.latest_stage?.status ?? '');

function pagesSite(
  cfg: ConfigOf<typeof configSchema>,
  net: Pick<Network, 'fetchFixed'>,
  { signal: activation, onDispose }: Pick<LifecycleCap, 'signal' | 'onDispose'>,
  log: Logger,
): WorksSite {
  const project = `${cfg.apiBase}/accounts/${cfg.accountId}/pages/projects/${cfg.projectName}`;
  // 站点身份取 API 地址规整后的源与路径：只改大小写、端口写法或 . 段不算换了目的地
  const apiIdentity = new URL(cfg.apiBase);

  /** 一次操作的中止信号：调用方的与这次激活的合起来，插件停用或重载时在途的操作随之停下 */
  const signalOf = (signal?: AbortSignal) => (signal ? AbortSignal.any([signal, activation]) : activation);

  /** 在途的建部署都有结果时落定：停下时等它，网络服务等本插件关完才关，请求不会被掐断 */
  let creating = Promise.resolve();
  onDispose(() => creating);

  /**
   * 发一个请求，交回应答里的 result。没收全应答（中止、超时、断开）照实抛；收全了不成时抛错，原因带上 Cloudflare 回的（去掉
   * 令牌与这次用的凭据），它明确回了失败的抛 Refused。正文不是 JSON 的当没有内容
   */
  async function call<T>(
    step: TextRef,
    url: string,
    credential: string,
    signal: AbortSignal | undefined,
    init: RequestInit = {},
    pageInfo?: PageInfo,
  ): Promise<T> {
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const response = await net.fetchFixed(url, {
      ...init,
      headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${credential}` },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    const raw = await response.text();
    let body:
      | { success?: boolean; result?: T; result_info?: PageInfo; errors?: Array<{ code?: number; message?: string }> }
      | undefined;
    try {
      body = JSON.parse(raw);
    } catch {}
    if (response.ok && body?.success) {
      if (pageInfo) Object.assign(pageInfo, body.result_info);
      return body.result as T;
    }
    const reasons = body?.errors?.map(e => [e.code, e.message].filter(Boolean).join(' ')).filter(Boolean);
    const Failure = body?.success === false && response.status <= 500 ? Refused : TextError;
    throw new Failure(
      t('callFailed', {
        step,
        status: response.status,
        reason: textClauses(
          (reasons?.length ? reasons : [response.statusText]).map(reason =>
            reason.replaceAll(cfg.apiToken, '<令牌>').replaceAll(credential, '<令牌>'),
          ),
        ),
      }),
    );
  }

  /**
   * 项目的全部部署（生产分支的也在内，由 state 跳过），新的在前，每页 25 条。不按环境筛：Cloudflare 报的总数是不带查询条件时的
   * 条数。翻页期间新建的部署排到最前、把列过的挤到下一页，按 id 去重；有部署被删时后面的前移，可能漏掉一项，所以去重后的条数
   * 要等于第一页报的总数，不等就报不完整
   */
  async function deployments(signal: AbortSignal): Promise<Deployment[]> {
    const listed = new Map<string, Deployment>();
    let expected: number | undefined;
    for (let page = 1; ; page++) {
      const info: PageInfo = {};
      const batch = await call<Deployment[]>(
        t('stepList'),
        // 每页超过 25 条 Cloudflare 回 8000024
        `${project}/deployments?page=${page}&per_page=25`,
        cfg.apiToken,
        signal,
        {},
        info,
      );
      if (!Array.isArray(batch)) throw new TextError(t('badList'));
      const { total_pages: pages, total_count: total, per_page: perPage = 0 } = info;
      if (
        info.page !== page ||
        info.count !== batch.length ||
        !Number.isSafeInteger(perPage) ||
        perPage < 1 ||
        (pages !== undefined && !(Number.isSafeInteger(pages) && pages >= 0)) ||
        (total !== undefined && !(Number.isSafeInteger(total) && total >= 0))
      )
        throw new TextError(t('badPageInfo'));
      if (page === 1) expected = total;
      for (const d of batch) {
        // id 会拼进删除部署的地址：只认字母、数字与连字符，.. 之类会被 URL 规整成项目本身的地址
        if (!d || typeof d.id !== 'string' || !/^[A-Za-z0-9-]+$/.test(d.id)) {
          throw new TextError(t('badListItem'));
        }
        listed.set(d.id, d);
      }
      if (pages !== undefined ? page >= pages : batch.length < perPage) {
        if (expected !== undefined && listed.size !== expected) {
          throw new TextError(t('incompleteList'));
        }
        return [...listed.values()];
      }
      if (batch.length === 0) throw new TextError(t('listEndedEarly'));
    }
  }

  async function state(signal: AbortSignal) {
    const { subdomain, production_branch } =
      (await call<Record<string, unknown> | null>(t('stepProject'), project, cfg.apiToken, signal)) ?? {};
    if (!filled(subdomain) || !filled(production_branch)) throw new TextError(t('badProject'));
    /** 作品的网址：与作品同名的分支的别名。认别名与交出网址都用它 */
    const workUrl = (name: string) => `https://${name}.${subdomain}`;
    const all = await deployments(signal);
    const byName = new Map<string, Deployment[]>();
    const unsafe = new Set<string>();
    for (const d of all) {
      const name = d.deployment_trigger?.metadata?.branch;
      for (const alias of d.aliases ?? []) {
        const match = /^https:\/\/([a-z0-9-]+)\./.exec(alias);
        if (match && alias === workUrl(match[1]) && match[1] !== name) unsafe.add(match[1]);
      }
      if (!name || !WORK_NAME.test(name) || name === production_branch) continue;
      // 自定义域名或其他分支的别名也指向该部署，不能替它们删除。
      if ((d.aliases ?? []).some(alias => alias !== workUrl(name))) unsafe.add(name);
      const group = byName.get(name) ?? [];
      group.push(d);
      byName.set(name, group);
    }
    // 被别的别名占着的名字整个不归到作品：作品表不列它，写操作见它在 unsafe 里就拒绝
    for (const name of unsafe) byName.delete(name);
    return { byName, unsafe, workUrl, production_branch };
  }

  /**
   * 读远端状态，核这个名字此刻能不能动：不是生产分支、没有别的分支或自定义域名的别名指着它（名字合作品名的写法由调用方保证）。
   * 交回这件作品的部署（新的在前）、在线的那次（最新一次成功的）与网址
   */
  async function usable(name: string, signal: AbortSignal) {
    const { byName, unsafe, workUrl, production_branch } = await state(signal);
    if (name === production_branch) throw new TextError(t('productionBranch', { name }));
    if (unsafe.has(name)) throw new TextError(t('aliased'));
    const group = byName.get(name) ?? [];
    return { group, latest: group.find(successful), url: workUrl(name) };
  }

  /** 动手前读到的那样此刻没变：在线的还是那次、没有进行中的部署、没被别的别名占着；变了就停下、报 `changed`。交回此刻这件作品的部署 */
  async function unchanged(name: string, latest: Deployment | undefined, changed: TextRef, signal: AbortSignal) {
    const now = await usable(name, signal);
    if (now.group.some(pending) || now.latest?.id !== latest?.id) throw new TextError(changed);
    return now.group;
  }

  async function remove(list: readonly Deployment[], signal: AbortSignal): Promise<void> {
    for (const d of list) {
      await call(t('stepDelete'), `${project}/deployments/${d.id}?force=true`, cfg.apiToken, signal, {
        method: 'DELETE',
      });
    }
  }

  /**
   * 同名的操作一个接一个做。排队时 signal 结束的这一次随即按它的原因抛出、不再做，排在它后面的照样等前一个做完；锁表在
   * 这一次轮完时删掉自己那项
   */
  const locks = new Map<string, Promise<unknown>>();
  async function serialized<T>(name: string, signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
    const previous = (locks.get(name) ?? Promise.resolve()).catch(() => {});
    const current = previous.then(() => {
      signal.throwIfAborted();
      return operation();
    });
    locks.set(name, current);
    void current
      .catch(() => {})
      .then(() => {
        if (locks.get(name) === current) locks.delete(name);
      });
    await abortable(previous, signal);
    return current;
  }

  /** 隔 POLL_MS 查一次，直到部署落定（成功或别的终态）；signal 结束（含到点）、读状态失败时抛错 */
  async function settled(deployment: Deployment, signal: AbortSignal): Promise<Deployment> {
    while (pending(deployment)) {
      await sleep(POLL_MS, undefined, { signal });
      deployment = await call<Deployment>(
        t('stepStatus'),
        `${project}/deployments/${deployment.id}`,
        cfg.apiToken,
        signal,
      );
    }
    return deployment;
  }

  /** 传文件，交回建部署用的清单：路径 → 资产键 */
  async function upload(files: readonly SiteFile[], signal: AbortSignal): Promise<string> {
    const { jwt } =
      (await call<Record<string, unknown> | null>(
        t('stepCredential'),
        `${project}/upload-token`,
        cfg.apiToken,
        signal,
      )) ?? {};
    if (typeof jwt !== 'string' || !BEARER_TOKEN.test(jwt)) throw new TextError(t('badCredential'));
    const keyed = files.map(file => ({
      file,
      key: Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString('hex'),
    }));
    await call(t('stepUpload'), `${cfg.apiBase}/pages/assets/upload`, jwt, signal, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(
        keyed.map(({ file, key }) => ({
          key,
          value: Buffer.from(file.bytes).toString('base64'),
          metadata: { contentType: contentTypeOf(file.path) },
          base64: true,
        })),
      ),
    });
    return JSON.stringify(Object.fromEntries(keyed.map(({ file, key }) => [`/${file.path}`, key])));
  }

  /**
   * 建部署、等它落定，交回新建的部署的 id 与它成功了没有。建部署是提交点：之前 signal 中止就放弃、不建；建部署的请求本身不接
   * signal（发出去了由服务端定），本插件停下时等它有结果再关（见 creating），没收到明确结果的报作品可能已经上线。
   * 之后等部署落定只为报告状态，落在别的终态报没成功，等满时限、中止或读状态失败时记一条日志、交回没成功，不报失败
   */
  async function deploy(name: string, manifest: string, signal: AbortSignal): Promise<{ id: string; live: boolean }> {
    signal.throwIfAborted();
    const form = new FormData();
    form.set('manifest', manifest);
    form.set('branch', name);
    const request = call<Deployment | null>(t('stepCreate'), `${project}/deployments`, cfg.apiToken, undefined, {
      method: 'POST',
      body: form,
    });
    creating = Promise.allSettled([creating, request]).then(() => {});
    const created = await request.catch(unconfirmed('maybePublished'));
    if (!filled(created?.id)) throw new TextError(t('badDeployment'));
    const limit = AbortSignal.timeout(DEPLOY_TIMEOUT_MS);
    let deployment: Deployment;
    try {
      deployment = await settled(created, AbortSignal.any([signal, limit]));
    } catch (err) {
      log.warn(
        `作品 ${name} 的部署 ${created.id} 已建好、还在部署，没等到结果，照样按发布成功交回网址:`,
        limit.aborted ? `等了 ${DEPLOY_TIMEOUT_MS / 1000} 秒还没落定` : err,
      );
      return { id: created.id, live: false };
    }
    if (successful(deployment)) return { id: created.id, live: true };
    const { name: stage = '?', status = '?' } = deployment.latest_stage ?? {};
    throw new TextError(t('deployFailed', { stage, status }));
  }

  return {
    async urlOf(name, signal) {
      return (await usable(name, signalOf(signal))).url;
    },
    // 根上名为 _worker.js 的文件或文件夹是 Cloudflare Pages 留给服务端脚本的名字
    pathProblem: path => (path.split('/')[0] === '_worker.js' ? '是 Cloudflare Pages 的特殊文件名' : undefined),
    management: {
      identity: `cloudflare-pages:${apiIdentity.origin}${apiIdentity.pathname}:${cfg.accountId}:${cfg.projectName}`,
      async list(signal) {
        const { byName, workUrl } = await state(signalOf(signal));
        const works: PublishedWork[] = [];
        for (const [name, group] of byName) {
          const latest = group.find(successful);
          if (latest)
            works.push({
              name,
              url: workUrl(name),
              version: latest.id,
              updatedAt: latest.modified_on,
            });
        }
        return works;
      },
      async get(name, signal) {
        return (await this.list(signal)).find(work => work.name === name);
      },
      publish(name, files, expectedVersion, signal) {
        const op = signalOf(signal);
        return serialized(name, op, async () => {
          const { group, latest, url } = await usable(name, op);
          if (group.some(pending)) throw new TextError(t('deployingNoPublish'));
          if ((latest?.id ?? null) !== expectedVersion) throw new TextError(t('changedOrExists'));
          const manifest = await upload(files, op);
          const older = await unchanged(name, latest, t('changedWhileUploading'), op);
          const { id, live } = await deploy(name, manifest, op);
          // 新部署成功之后删掉更早的：旧部署各有自己的网址，不删旧内容照样能打开。删不完不算发布失败，下次更新或下线接着删
          if (live) {
            await remove(older, op).catch(err =>
              log.warn(`作品 ${name} 已更新，更早的部署没删完，下次更新或下线时接着删:`, err),
            );
          }
          return { url, version: id };
        });
      },
      unpublish(name, expectedVersion, signal) {
        const op = signalOf(signal);
        return serialized(name, op, async () => {
          const { group, latest } = await usable(name, op);
          if (group.some(pending)) throw new TextError(t('deployingNoRemove'));
          if (latest && latest.id !== expectedVersion) throw new TextError(t('changed'));
          // 按这一遍列出的删，在线的那次最后删：删到一半失败时作品仍按原版本在线，再下线一次接着删
          await remove(
            group.filter(d => d !== latest),
            op,
          );
          if (!latest) return;
          // 删在线的那次之前再核一次：期间别处发了新版本就停下，在线的不删
          await unchanged(name, latest, t('changedWhileRemoving'), op);
          // 停在这之前的没下线；删除发出去之后，没收到明确结果的可能已经下线
          op.throwIfAborted();
          await remove([latest], op).catch(unconfirmed('maybeRemoved'));
        });
      },
    },
  };
}

export default definePlugin({
  name: '@aalis/plugin-publish-cloudflare',
  displayName: t('displayName'),
  subsystem: 'tools',
  reusable: true,
  configSchema,
  uses: { config, network, provide, lifecycle, logger },
  apply({ config, network, provide, lifecycle, logger }) {
    const cfg = parseConfig(configSchema, config.use, logger.use);
    // 令牌去掉首尾空白只在这里做一次：发请求与打码都用 pagesSite 拿到的这一份
    const site = pagesSite({ ...cfg, apiToken: cfg.apiToken.trim() }, network.use, lifecycle.use, logger.use);
    provide.use(worksSite, site, { label: cfg.label || cfg.projectName });
  },
});
