// ============================================================
// @aalis/plugin-publish-cloudflare —— Cloudflare Pages 发布：把作品发到 Cloudflare Pages
//
// 一个 Direct Upload 的 Pages 项目装全部作品：每件作品发到与作品同名的分支，网址是这个分支的别名
// https://<作品名>.<项目的子域>，一件作品一个源（浏览器按源隔开脚本与本地存储）。同名的再发是在同一个分支上建新部署，别名
// 随之指过去，新部署成功后删掉这件作品更早的部署（每个部署另有自己的网址，不删的话旧内容照样能打开）。下线删掉这个分支上的
// 全部部署，网址随之打不开。生产分支不发作品：发到它上面会换掉项目的主站，网址也不是分支别名。
//
// 发一次：读远端状态 → 取上传凭据 → 传文件 → 建部署 → 等部署落定。建部署是提交点：之前调用方中止、插件停用或重载都放弃、
// 不建；之后一律按发布成功交回网址与新建的部署（作为版本），等部署落定只为报告状态。文件在资产存储里的键每次都随机取：
// 服务端不核对键与内容、同一个键以第一次写入为准，按内容算的键别人能预先算出、抢先传别的内容上去。键不复用，所以不登记
// 已传的键，也不先问缺哪些。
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
import { config, definePlugin, type Logger, lifecycle, logger, provide } from '@aalis/core';
import { type ConfigOf, defineConfig, parseConfig } from '@aalis/schema-config';
import { t } from './texts.js';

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
    description: t('apiTokenDescription'),
  },
  apiBase: {
    type: 'string',
    label: t('apiBaseLabel'),
    format: 'base-url',
    pattern: '[^/]$',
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
  environment?: string;
  /** 只有分支上最新一次成功的部署带分支别名，更早的是 null */
  aliases?: string[] | null;
  created_on?: string;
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
const successful = (d: Deployment) => d.latest_stage?.name === 'deploy' && d.latest_stage.status === 'success';
/** 还没落定：没成功，也没停在失败、取消、跳过这几种终态 */
const pending = (d: Deployment) =>
  !successful(d) && !['failure', 'canceled', 'skipped'].includes(d.latest_stage?.status ?? '');

function pagesSite(
  cfg: ConfigOf<typeof configSchema>,
  net: Pick<Network, 'fetchFixed'>,
  activation: AbortSignal,
  log: Logger,
): WorksSite {
  const project = `${cfg.apiBase}/accounts/${cfg.accountId}/pages/projects/${cfg.projectName}`;
  const apiIdentity = new URL(cfg.apiBase);

  /** 一次操作的中止信号：调用方的与这次激活的合起来，插件停用或重载时在途的操作随之停下 */
  const signalOf = (signal?: AbortSignal) => (signal ? AbortSignal.any([signal, activation]) : activation);

  /** 发一个请求，交回应答里的 result；不成时抛错，原因带上 Cloudflare 回的（去掉令牌与这次用的凭据） */
  async function call<T>(
    step: string,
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
    const body = (await response.json().catch(() => undefined)) as
      | { success?: boolean; result?: T; result_info?: PageInfo; errors?: Array<{ code?: number; message?: string }> }
      | undefined;
    if (response.ok && body?.success) {
      if (pageInfo) Object.assign(pageInfo, body.result_info);
      return body.result as T;
    }
    const reasons = body?.errors?.map(e => [e.code, e.message].filter(Boolean).join(' ')).join('；');
    throw new Error(
      `Cloudflare ${step}失败（HTTP ${response.status}）：${reasons || response.statusText}`
        .replaceAll(cfg.apiToken, '<令牌>')
        .replaceAll(credential, '<令牌>'),
    );
  }

  /**
   * 全部预览部署，新的在前，每页 25 条。翻页期间新建的部署排到最前、把列过的挤到下一页，按 id 去重；有部署被删时后面的前移，
   * 可能漏掉一项，所以去重后的条数要等于第一页报的总数，不等就报不完整
   */
  async function deployments(signal: AbortSignal): Promise<Deployment[]> {
    const listed = new Map<string, Deployment>();
    let expected: number | undefined;
    for (let page = 1; ; page++) {
      const info: PageInfo = {};
      const batch = await call<Deployment[]>(
        '列部署',
        // 每页超过 25 条 Cloudflare 回 8000024
        `${project}/deployments?env=preview&page=${page}&per_page=25`,
        cfg.apiToken,
        signal,
        {},
        info,
      );
      if (!Array.isArray(batch)) throw new Error('Cloudflare 部署列表认不出');
      const { total_pages: pages, total_count: total, per_page: perPage = 0 } = info;
      if (
        info.page !== page ||
        info.count !== batch.length ||
        !Number.isSafeInteger(perPage) ||
        perPage < 1 ||
        (pages !== undefined && !(Number.isSafeInteger(pages) && pages >= 0)) ||
        (total !== undefined && !(Number.isSafeInteger(total) && total >= 0))
      )
        throw new Error('Cloudflare 部署分页信息缺失或不一致');
      if (page === 1) expected = total;
      for (const d of batch) {
        if (!d || typeof d.id !== 'string') throw new Error('Cloudflare 部署列表里有一项认不出');
        listed.set(d.id, d);
      }
      if (pages !== undefined ? page >= pages : batch.length < perPage) {
        if (expected !== undefined && listed.size !== expected) {
          throw new Error('Cloudflare 部署分页结果不完整（翻页期间可能有部署被删），稍后再试');
        }
        return [...listed.values()];
      }
      if (batch.length === 0) throw new Error('Cloudflare 部署分页提前结束');
    }
  }

  async function state(signal: AbortSignal) {
    const { subdomain, production_branch } =
      (await call<Record<string, unknown> | null>('读项目', project, cfg.apiToken, signal)) ?? {};
    if (!filled(subdomain) || !filled(production_branch)) throw new Error('Cloudflare 项目信息认不出');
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
      if (!name || !WORK_NAME.test(name) || name === production_branch || d.environment !== 'preview') continue;
      // 自定义域名或其他分支的别名也指向该部署，不能替它们删除。
      if ((d.aliases ?? []).some(alias => alias !== workUrl(name))) {
        unsafe.add(name);
        continue;
      }
      const group = byName.get(name) ?? [];
      group.push(d);
      byName.set(name, group);
    }
    // 被别的别名占着的名字整个不归到作品：作品表不列它，写操作见它在 unsafe 里就拒绝
    for (const name of unsafe) byName.delete(name);
    for (const group of byName.values()) group.sort((a, b) => (b.created_on ?? '').localeCompare(a.created_on ?? ''));
    return { byName, unsafe, workUrl, production_branch };
  }

  /**
   * 读远端状态，核这个名字此刻能不能动：合作品名的写法、不是生产分支、没有别的分支或自定义域名的别名指着它。交回这件作品的
   * 部署（新的在前）、在线的那次（最新一次成功的）与网址
   */
  async function usable(name: string, signal: AbortSignal) {
    if (!WORK_NAME.test(name)) throw new Error('作品名不合法');
    const { byName, unsafe, workUrl, production_branch } = await state(signal);
    if (name === production_branch) throw new Error(`作品名 ${name} 与 Pages 项目的生产分支同名，换一个名字`);
    if (unsafe.has(name)) throw new Error('作品分支存在其他别名，不能操作');
    const group = byName.get(name) ?? [];
    return { group, latest: group.find(successful), url: workUrl(name) };
  }

  /** 动手前读到的那样此刻没变：在线的还是那次、没有进行中的部署、没被别的别名占着；变了就停下。交回此刻这件作品的部署 */
  async function unchanged(name: string, latest: Deployment | undefined, action: string, signal: AbortSignal) {
    const now = await usable(name, signal);
    if (now.group.some(pending) || now.latest?.id !== latest?.id) throw new Error(`${action}期间作品版本已变化`);
    return now.group;
  }

  async function remove(list: readonly Deployment[], signal: AbortSignal): Promise<void> {
    for (const d of list) {
      await call('删除部署', `${project}/deployments/${d.id}?force=true`, cfg.apiToken, signal, { method: 'DELETE' });
    }
  }

  const locks = new Map<string, Promise<unknown>>();
  async function serialized<T>(name: string, operation: () => Promise<T>): Promise<T> {
    const previous = locks.get(name) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(operation);
    locks.set(name, current);
    try {
      return await current;
    } finally {
      if (locks.get(name) === current) locks.delete(name);
    }
  }

  /** 隔 POLL_MS 查一次，直到部署落定（成功或别的终态）；等满 DEPLOY_TIMEOUT_MS、中止或读状态失败时抛错 */
  async function settled(deployment: Deployment, signal: AbortSignal): Promise<Deployment> {
    const deadline = Date.now() + DEPLOY_TIMEOUT_MS;
    while (pending(deployment)) {
      if (Date.now() > deadline) throw new Error(`等了 ${DEPLOY_TIMEOUT_MS / 1000} 秒还没落定`);
      await sleep(POLL_MS, undefined, { signal });
      deployment = await call<Deployment>('查部署', `${project}/deployments/${deployment.id}`, cfg.apiToken, signal);
    }
    return deployment;
  }

  /**
   * 传文件、建部署、等它落定，交回新建的部署的 id 与它成功了没有。建部署是提交点：之前 signal 中止就放弃、不建，建部署的请求
   * 本身不接 signal（发出去了由服务端定）；之后等部署落定只为报告状态，落在别的终态报没成功，等满时限、中止或读状态失败时记
   * 一条日志、交回没成功，不报失败
   */
  async function upload(
    name: string,
    files: readonly SiteFile[],
    signal: AbortSignal,
    beforeCreate?: () => Promise<void>,
  ): Promise<{ id: string; live: boolean }> {
    const { jwt } =
      (await call<Record<string, unknown> | null>('取上传凭据', `${project}/upload-token`, cfg.apiToken, signal)) ?? {};
    if (!filled(jwt)) throw new Error('Cloudflare 上传凭据认不出');
    const keyed = files.map(file => ({
      file,
      key: Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString('hex'),
    }));
    await call('上传文件', `${cfg.apiBase}/pages/assets/upload`, jwt, signal, {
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
    const form = new FormData();
    form.set('manifest', JSON.stringify(Object.fromEntries(keyed.map(({ file, key }) => [`/${file.path}`, key]))));
    form.set('branch', name);
    await beforeCreate?.();
    signal.throwIfAborted();
    const created = await call<Deployment | null>('建部署', `${project}/deployments`, cfg.apiToken, undefined, {
      method: 'POST',
      body: form,
    });
    if (!filled(created?.id)) throw new Error('Cloudflare 新建的部署认不出');
    let deployment: Deployment;
    try {
      deployment = await settled(created, signal);
    } catch (err) {
      log.warn(`作品 ${name} 的部署 ${created.id} 已建好、还在部署，没等到结果，照样按发布成功交回网址:`, err);
      return { id: created.id, live: false };
    }
    if (successful(deployment)) return { id: created.id, live: true };
    const { name: stage, status } = deployment.latest_stage ?? {};
    throw new Error(`部署没成功：停在 ${stage} 阶段（${status}）`);
  }

  return {
    async urlOf(name, signal) {
      return (await usable(name, signalOf(signal))).url;
    },
    // 根上名为 _worker.js 的文件或文件夹是 Cloudflare Pages 留给服务端脚本的名字
    pathProblem: path => (path.split('/')[0] === '_worker.js' ? '是 Cloudflare Pages 的特殊文件名' : undefined),
    async deploy(name, files, signal) {
      const op = signalOf(signal);
      const { url } = await usable(name, op);
      await upload(name, files, op);
      return url;
    },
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
        return serialized(name, async () => {
          const op = signalOf(signal);
          const { group, latest, url } = await usable(name, op);
          if (group.some(pending)) throw new Error('作品部署进行中，暂不能发布');
          if ((latest?.id ?? null) !== expectedVersion) throw new Error('作品版本已变化或已存在');
          let older: readonly Deployment[] = [];
          const { id, live } = await upload(name, files, op, async () => {
            older = await unchanged(name, latest, '上传', op);
          });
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
        return serialized(name, async () => {
          const op = signalOf(signal);
          const { group, latest } = await usable(name, op);
          if (group.some(pending)) throw new Error('作品部署进行中，暂不能下线');
          if (latest && latest.id !== expectedVersion) throw new Error('作品版本已变化');
          // 按这一遍列出的删，在线的那次最后删：删到一半失败时作品仍按原版本在线，再下线一次接着删
          await remove(group.filter(d => d !== latest).reverse(), op);
          if (!latest) return;
          // 删在线的那次之前再核一次：期间别处发了新版本就停下，在线的不删
          await unchanged(name, latest, '下线', op);
          await remove([latest], op);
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
    const cfg = parseConfig(configSchema, config.use);
    provide.use(worksSite, pagesSite(cfg, network.use, lifecycle.use.signal, logger.use), {
      label: cfg.label || cfg.projectName,
    });
  },
});
