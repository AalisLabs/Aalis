// ============================================================
// @aalis/api-publish —— 作品发布的契约
//
// 作品是一个文件夹里的静态网页：网页、样式、脚本与图片，根上有 index.html。发布方核对文件与目的地的授权后交给作品站，
// 作品站把这些字节原样发到网上。本包定义作品站服务、能发的文件类型、作品名的写法与一件作品的上限，两边按同一份判。
// ============================================================

import { defineService, type ProviderEntry } from '@aalis/core';
import { isTextRef, toSource } from '@aalis/schema-i18n';

/** 作品里的一个文件 */
export interface SiteFile {
  /** 相对作品根的路径，用 / 分段，每段只有字母、数字、点、下划线与连字符，见 {@link sitePathProblem} */
  readonly path: string;
  readonly bytes: Uint8Array;
}

/** 一个目的地里正在提供的作品。version 由该目的地解释，修改时交回去核对。 */
export interface PublishedWork {
  name: string;
  url: string;
  version: string;
  updatedAt?: string;
}

/** 管理已部署的作品。查询以远端为准；写入前核对调用方看到的版本，null 表示只允许新建。 */
export interface WorksManagement {
  /** 具体远端站点的非密钥标识。重新配置到别的站点时须改变，重命名显示标题时保持不变。 */
  readonly identity: string;
  list(signal?: AbortSignal): Promise<readonly PublishedWork[]>;
  get(name: string, signal?: AbortSignal): Promise<PublishedWork | undefined>;
  /** 成功时交回作品的稳定入口（更新后仍使用这个网址）与这次写入的版本：这次写入在线时 list、get 报的就是它。 */
  publish(
    name: string,
    files: readonly SiteFile[],
    expectedVersion: string | null,
    signal?: AbortSignal,
  ): Promise<{ url: string; version: string }>;
  /** 删掉作品在目的地上的全部内容，网址随之打不开；作品已不在时直接返回。没删完时抛错，可以再调一次接着删。 */
  unpublish(name: string, expectedVersion: string, signal?: AbortSignal): Promise<void>;
}

/** 作品站：把一件作品发到它自己的网址 */
export interface WorksSite {
  /** 早期只支持发布的目的地没有这组接口。 */
  readonly management?: WorksManagement;
  /** 这个目的地在共用规则之外另不收的路径：不收时交回原因，收时为 undefined；没有另外限制的不写。发布方经 {@link sitePathProblem} 一起判 */
  pathProblem?(path: string): string | undefined;
  /** 作品 name（合 {@link WORK_NAME}）发出去之后的网址；这个名字发不了时抛错，消息交给模型 */
  urlOf(name: string, signal?: AbortSignal): Promise<string>;
  /**
   * 把 files 作为作品 name 发出去，换掉这个名字原有的内容，交回网址；失败时抛错，消息交给模型。files 是审核过的一件作品：
   * 路径与类型按 {@link sitePathProblem}（带上这个目的地）都合规、不超过 {@link LIMITS}
   */
  deploy(name: string, files: readonly SiteFile[], signal?: AbortSignal): Promise<string>;
}

export const worksSite = defineService<WorksSite>('works-site');

/**
 * 插件或全局显式选定的提供者才代表发布偏好；有多个站点时不能把排序当作默认授权。
 * preferred 是调用方读到的两格偏好（`services.preferred` 带 `for` 与不带的结果）：选中的那一家是其中之一才算显式选定
 */
function preferredDestination(
  entries: readonly ProviderEntry<WorksSite>[],
  preferred: readonly (string | undefined)[],
): ProviderEntry<WorksSite> | undefined {
  if (entries.length === 1) return entries[0];
  return entries.find(entry => entry.selected && preferred.includes(entry.id));
}

export function selectDestination(
  entries: readonly ProviderEntry<WorksSite>[],
  preferred: readonly (string | undefined)[],
  id?: string,
): ProviderEntry<WorksSite> {
  if (entries.length === 0) throw new Error('没有可用的部署目的地');
  const selected = id ?? preferredDestination(entries, preferred)?.id;
  if (selected === undefined) throw new Error('有多个部署目的地，请指定目的地 ID');
  const matches = entries.filter(entry => entry.id === selected);
  if (matches.length !== 1)
    throw new Error(matches.length === 0 ? '指定的部署目的地不可用' : '部署目的地 ID 重复，请检查插件配置');
  return matches[0];
}

/** 目的地给人看的名称：登记时的 label（文字对象取原文），没有时用登记 ID */
export function destinationLabel({ id, label }: ProviderEntry<WorksSite>): string {
  const name = isTextRef(label) ? toSource(label) : label;
  return typeof name === 'string' && name ? name : id;
}

export function listDestinations(
  entries: readonly ProviderEntry<WorksSite>[],
  preferred: readonly (string | undefined)[],
) {
  const chosen = preferredDestination(entries, preferred);
  return entries.map(entry => {
    const { id, use } = entry;
    const management = use.management;
    return {
      id,
      label: destinationLabel(entry),
      selected: entry === chosen,
      managed: management !== undefined,
      ...(management && { identity: management.identity }),
    };
  });
}

/** 作品名：小写字母、数字与连字符，1 到 28 个字符，首尾不是连字符。作品站拿它当网址的一段，同名的再发即替换 */
export const WORK_NAME = /^[a-z0-9](?:[a-z0-9-]{0,26}[a-z0-9])?$/;

/** 一件作品的上限：文件数与合计字节数 */
export const LIMITS = { files: 200, bytes: 25 * 1024 * 1024 } as const;

/** 能发的文件：扩展名（小写）→ 内容类型。只有网页、样式、脚本与图片 */
const STATIC_TYPES: Readonly<Record<string, string>> = {
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  svg: 'image/svg+xml',
  ico: 'image/x-icon',
};

/** 能发的扩展名，给说明用 */
export const STATIC_EXTENSIONS = Object.keys(STATIC_TYPES);

/** 这个路径的内容类型；不是能发的类型时为 undefined */
export function contentTypeOf(path: string): string | undefined {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  const extension = name.slice(dot + 1).toLowerCase();
  return dot > 0 && Object.hasOwn(STATIC_TYPES, extension) ? STATIC_TYPES[extension] : undefined;
}

const SEGMENT = /^[A-Za-z0-9._-]+$/;

/** 作品里的这个路径不能发的原因：先按共用规则，给了目的地时再按它另外不收的（{@link WorksSite.pathProblem}）；能发时为 undefined */
export function sitePathProblem(path: string, site?: Pick<WorksSite, 'pathProblem'>): string | undefined {
  if (path.split('/').some(segment => !SEGMENT.test(segment) || segment === '.' || segment === '..')) {
    return '路径里只能有字母、数字、点、下划线与连字符';
  }
  if (contentTypeOf(path) === undefined) return `不是能发的类型（只收 ${STATIC_EXTENSIONS.join('、')}）`;
  return site?.pathProblem?.(path);
}
