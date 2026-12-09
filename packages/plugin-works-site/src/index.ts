// ============================================================
// @aalis/plugin-works-site —— 作品站：把作品发到 Cloudflare Pages
//
// 一个 Direct Upload 的 Pages 项目装全部作品：每件作品发到与作品同名的分支，网址是这个分支的别名
// https://<作品名>.<项目的子域>，一件作品一个源（浏览器按源隔开脚本与本地存储）。同名的再发是在同一个分支上建新部署，别名
// 随之指过去。
// 生产分支不发作品：发到它上面会换掉项目的主站，网址也不是分支别名。
//
// 发一次：读项目 → 取上传凭据 → 传文件 → 建部署 → 等部署完成。文件在资产存储里的键每次都随机取：服务端不核对键与内容、
// 同一个键以第一次写入为准，按内容算的键别人能预先算出、抢先传别的内容上去。键不复用，所以不登记已传的键，也不先问缺哪些。
// 令牌只进发往 API 的请求头；Cloudflare 回的错误原文交出去之前去掉令牌。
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
import { config, definePlugin, provide } from '@aalis/core';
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
  url?: string;
  environment?: string;
  aliases?: string[];
  created_on?: string;
  modified_on?: string;
  deployment_trigger?: { metadata?: { branch?: string; commit_message?: string } };
  latest_stage?: { name?: string; status?: string };
}

const DOWN_MESSAGE = 'aalis-work-unpublished';
const successful = (d: Deployment) => d.latest_stage?.name === 'deploy' && d.latest_stage.status === 'success';
const pending = (d: Deployment) =>
  !successful(d) && !['failure', 'canceled', 'skipped'].includes(d.latest_stage?.status ?? '');
const tombstone = (d: Deployment) => d.deployment_trigger?.metadata?.commit_message === DOWN_MESSAGE;
const downPage = new TextEncoder().encode(
  '<!doctype html><html lang="zh"><meta charset="utf-8"><title>作品已下线</title><body>作品已下线</body></html>',
);

function pagesSite(cfg: ConfigOf<typeof configSchema>, net: Pick<Network, 'fetchFixed'>): WorksSite {
  const project = `${cfg.apiBase}/accounts/${cfg.accountId}/pages/projects/${cfg.projectName}`;
  const apiIdentity = new URL(cfg.apiBase);

  /** 发一个请求，交回应答里的 result；不成时抛错，原因带上 Cloudflare 回的 */
  async function call<T>(
    step: string,
    url: string,
    credential: string,
    signal: AbortSignal | undefined,
    init: RequestInit = {},
    pageInfo?: { totalPages?: number; totalCount?: number; page?: number; count?: number; perPage?: number },
  ): Promise<T> {
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const response = await net.fetchFixed(url, {
      ...init,
      headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${credential}` },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    const body = (await response.json().catch(() => undefined)) as
      | {
          success?: boolean;
          result?: T;
          result_info?: {
            total_pages?: number;
            total_count?: number;
            page?: number;
            count?: number;
            per_page?: number;
          };
          errors?: Array<{ code?: number; message?: string }>;
        }
      | undefined;
    if (response.ok && body?.success) {
      if (pageInfo) {
        pageInfo.totalPages = body.result_info?.total_pages;
        pageInfo.totalCount = body.result_info?.total_count;
        pageInfo.page = body.result_info?.page;
        pageInfo.count = body.result_info?.count;
        pageInfo.perPage = body.result_info?.per_page;
      }
      return body.result as T;
    }
    const reasons = body?.errors?.map(e => [e.code, e.message].filter(Boolean).join(' ')).join('；');
    throw new Error(
      `Cloudflare ${step}失败（HTTP ${response.status}）：${reasons || response.statusText}`.replaceAll(
        cfg.apiToken,
        '<令牌>',
      ),
    );
  }

  async function urlOf(name: string, signal?: AbortSignal): Promise<string> {
    const { subdomain, production_branch } = await call<{ subdomain: string; production_branch: string }>(
      '读项目',
      project,
      cfg.apiToken,
      signal,
    );
    if (name === production_branch) throw new Error(`作品名 ${name} 与 Pages 项目的生产分支同名，换一个名字`);
    return `https://${name}.${subdomain}`;
  }

  async function deployments(signal?: AbortSignal): Promise<Deployment[]> {
    const all: Deployment[] = [];
    const seen = new Set<string>();
    let totalPages: number | undefined;
    let totalCount: number | undefined;
    for (let page = 1; ; page++) {
      const info: { totalPages?: number; totalCount?: number; page?: number; count?: number; perPage?: number } = {};
      const batch = await call<Deployment[]>(
        '列部署',
        `${project}/deployments?env=preview&page=${page}&per_page=100`,
        cfg.apiToken,
        signal,
        {},
        info,
      );
      if (!Array.isArray(batch)) throw new Error('Cloudflare 部署列表格式错误');
      const count = info.totalPages;
      if (
        count !== undefined &&
        (!Number.isSafeInteger(count) || count < 0 || (totalPages !== undefined && count !== totalPages))
      )
        throw new Error('Cloudflare 部署分页信息缺失或已变化');
      const items = info.totalCount;
      if (
        items !== undefined &&
        (!Number.isSafeInteger(items) || items < 0 || (totalCount !== undefined && items !== totalCount))
      )
        throw new Error('Cloudflare 部署总数缺失或已变化');
      if (
        info.page !== page ||
        info.count !== batch.length ||
        !Number.isSafeInteger(info.perPage) ||
        (info.perPage ?? 0) < 1
      )
        throw new Error('Cloudflare 部署分页信息缺失或不一致');
      totalPages = count;
      totalCount = items;
      for (const d of batch) {
        if (!d || typeof d.id !== 'string' || seen.has(d.id)) throw new Error('Cloudflare 部署分页重复或格式错误');
        seen.add(d.id);
      }
      all.push(...batch);
      if (count !== undefined ? page >= count : batch.length < (info.perPage ?? 0)) {
        if (items !== undefined && all.length !== items) throw new Error('Cloudflare 部署分页结果不完整');
        return all;
      }
      if (batch.length === 0) throw new Error('Cloudflare 部署分页提前结束');
    }
  }

  async function state(signal?: AbortSignal) {
    const { subdomain, production_branch } = await call<{ subdomain: string; production_branch: string }>(
      '读项目',
      project,
      cfg.apiToken,
      signal,
    );
    const all = await deployments(signal);
    const byName = new Map<string, Deployment[]>();
    const unsafe = new Set<string>();
    for (const d of all) {
      const name = d.deployment_trigger?.metadata?.branch;
      for (const alias of d.aliases ?? []) {
        const match = /^https:\/\/([a-z0-9-]+)\./.exec(alias);
        if (match && alias === `https://${match[1]}.${subdomain}` && match[1] !== name) unsafe.add(match[1]);
      }
      if (!name || !WORK_NAME.test(name) || name === production_branch || d.environment !== 'preview') continue;
      const expected = `https://${name}.${subdomain}`;
      // 自定义域名或其他分支的别名也指向该部署，不能替它们删除。
      if (!Array.isArray(d.aliases) || d.aliases.some(alias => alias !== expected)) {
        unsafe.add(name);
        continue;
      }
      const group = byName.get(name) ?? [];
      group.push(d);
      byName.set(name, group);
    }
    for (const group of byName.values()) group.sort((a, b) => (b.created_on ?? '').localeCompare(a.created_on ?? ''));
    return { byName, unsafe, subdomain, production_branch };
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

  async function upload(
    name: string,
    files: readonly SiteFile[],
    signal?: AbortSignal,
    message?: string,
    beforeCreate?: () => Promise<void>,
  ): Promise<Deployment> {
    await urlOf(name, signal);
    const { jwt } = await call<{ jwt: string }>('取上传凭据', `${project}/upload-token`, cfg.apiToken, signal);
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
    if (message) form.set('commit_message', message);
    await beforeCreate?.();
    let deployment = await call<Deployment>('建部署', `${project}/deployments`, cfg.apiToken, signal, {
      method: 'POST',
      body: form,
    });
    const deadline = Date.now() + DEPLOY_TIMEOUT_MS;
    for (;;) {
      const { name: stage, status } = deployment.latest_stage ?? {};
      if (stage === 'deploy' && status === 'success') return deployment;
      if (status === 'failure' || status === 'canceled') throw new Error(`部署没成功：停在 ${stage} 阶段（${status}）`);
      if (Date.now() > deadline) throw new Error(`部署 ${DEPLOY_TIMEOUT_MS / 1000} 秒内没有完成，停在 ${stage} 阶段`);
      await sleep(POLL_MS, undefined, { signal });
      deployment = await call<Deployment>('查部署', `${project}/deployments/${deployment.id}`, cfg.apiToken, signal);
    }
  }

  return {
    urlOf,
    async deploy(name, files, signal) {
      const url = await urlOf(name, signal);
      await upload(name, files, signal);
      return url;
    },
    management: {
      identity: `cloudflare-pages:${apiIdentity.origin}${apiIdentity.pathname}:${cfg.accountId}:${cfg.projectName}`,
      async list(signal) {
        const { byName, subdomain } = await state(signal);
        const works: PublishedWork[] = [];
        for (const [name, group] of byName) {
          const latest = group.find(successful);
          if (!latest) continue;
          if (tombstone(latest)) {
            const old = group.find(d => successful(d) && !tombstone(d));
            if (old)
              works.push({
                name,
                url: `https://${name}.${subdomain}`,
                version: old.id,
                updatedAt: old.modified_on,
                state: 'cleanup-pending',
              });
          } else {
            works.push({
              name,
              url: `https://${name}.${subdomain}`,
              version: latest.id,
              updatedAt: latest.modified_on,
            });
          }
        }
        return works;
      },
      async get(name, signal) {
        return (await this.list(signal)).find(work => work.name === name);
      },
      publish(name, files, expectedVersion, signal) {
        return serialized(name, async () => {
          const { byName, unsafe, production_branch } = await state(signal);
          if (!WORK_NAME.test(name)) throw new Error('作品名不合法');
          if (name === production_branch) throw new Error('作品名与生产分支同名');
          if (unsafe.has(name)) throw new Error('作品分支存在其他别名，不能操作');
          const group = byName.get(name) ?? [];
          if (group.some(pending)) throw new Error('作品部署进行中，暂不能发布');
          const latest = group.find(successful);
          if (latest && tombstone(latest) && group.some(d => successful(d) && !tombstone(d)))
            throw new Error('作品旧部署仍在清理，暂不能发布');
          const version = latest && !tombstone(latest) ? latest.id : null;
          if (version !== expectedVersion) throw new Error('作品版本已变化或已存在');
          await upload(name, files, signal, undefined, async () => {
            const current = await state(signal);
            const currentGroup = current.byName.get(name) ?? [];
            if (
              current.unsafe.has(name) ||
              currentGroup.some(pending) ||
              currentGroup.find(successful)?.id !== latest?.id
            )
              throw new Error('上传期间作品版本或别名已变化');
          });
          return urlOf(name, signal);
        });
      },
      unpublish(name, expectedVersion, signal) {
        return serialized(name, async () => {
          const { byName, unsafe, production_branch } = await state(signal);
          if (!WORK_NAME.test(name)) throw new Error('作品名不合法');
          if (name === production_branch) throw new Error('作品名与生产分支同名');
          if (unsafe.has(name)) throw new Error('作品分支存在其他别名，不能操作');
          const group = byName.get(name) ?? [];
          if (group.some(pending)) throw new Error('作品部署进行中，暂不能下线');
          const latest = group.find(successful);
          if (!latest) return { entry: 'removed' as const, remainingUrls: [] };
          let marker = latest;
          if (!tombstone(latest)) {
            if (latest.id !== expectedVersion) throw new Error('作品版本已变化');
            marker = await upload(name, [{ path: 'index.html', bytes: downPage }], signal, DOWN_MESSAGE, async () => {
              const current = await state(signal);
              const currentGroup = current.byName.get(name) ?? [];
              if (
                current.unsafe.has(name) ||
                currentGroup.some(pending) ||
                currentGroup.find(successful)?.id !== latest.id
              )
                throw new Error('上传期间作品版本或别名已变化');
            });
          } else {
            const old = group.find(d => successful(d) && !tombstone(d));
            if (old && old.id !== expectedVersion) throw new Error('作品版本已变化');
          }
          for (const old of group) {
            if (old.id === marker.id) continue;
            const current = await state(signal);
            if (
              current.unsafe.has(name) ||
              current.byName.get(name)?.some(pending) ||
              current.byName.get(name)?.find(successful)?.id !== marker.id
            )
              throw new Error('清理期间作品版本或别名已变化');
            await call('删除旧部署', `${project}/deployments/${old.id}?force=true`, cfg.apiToken, signal, {
              method: 'DELETE',
            });
          }
          return { entry: 'replaced' as const, remainingUrls: [] };
        });
      },
    },
  };
}

export default definePlugin({
  name: '@aalis/plugin-works-site',
  displayName: t('displayName'),
  subsystem: 'tools',
  reusable: true,
  configSchema,
  uses: { config, network, provide },
  apply({ config, network, provide }) {
    const cfg = parseConfig(configSchema, config.use);
    provide.use(worksSite, pagesSite(cfg, network.use), { label: cfg.label || cfg.projectName });
  },
});
