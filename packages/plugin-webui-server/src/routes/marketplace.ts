import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Network } from '@aalis/api-network';
import type { PackageManagerService } from '@aalis/api-package-manager';
import type { DependencyNode, MarketplacePackage, PackageCategory, SystemComponent } from '@aalis/api-webui';
import {
  declaredProvidesOf,
  type Logger,
  liveSeats,
  type PluginManagerService,
  type ServiceSelection,
  type Services,
} from '@aalis/core';
import { TextError, type TextRef, textClauses, textOf, toSource } from '@aalis/schema-i18n';
import { classifyDepSpec, compareVersions, type DepOrigin, isRegistryDep, isUpgrade } from '@aalis/util-dep-spec';
import type express from 'express';
import { displayNameOf, type LocalScanEntry } from '../client-discovery.js';
import { isRecord } from '../is-record.js';
import { clientGone, route } from '../route.js';
import { t } from '../texts.js';
import { mapMarketplace } from './marketplace-concurrency.js';

// 纯 npm 路线：npm registry 的 keyword 检索即天然索引，无自建服务器、无静态索引。
// 安装/卸载/更新走 package-manager（npm install / uninstall）。
// 注：npm 的 search API 并非所有镜像都支持（淘宝等国内源不支持），故检索源基址可配置
// （marketplaceRegistry），默认官方源；国内用户可配代理/支持 search 的镜像。
// 检索源只管「有哪些包」：卡片上的最新版、可更新、提供的服务、系统组件的 latest 与装前依赖图，一律按包名向
// 安装实际使用的源（package-manager 报告的 npm registry）查，否则两源版本不同步时会显示装不到的版本。
// 市场收录五类：功能插件 aalis-plugin / 工具库 aalis-util / 契约 aalis-api / 数据规范 aalis-schema / 前端 aalis-interface。
// 每类单独检索；搜索源的全文/相似词结果仍须核对声明的关键词。
const AALIS_KEYWORDS = ['aalis-plugin', 'aalis-util', 'aalis-api', 'aalis-schema', 'aalis-interface'];
const SEARCH_TIMEOUT_MS = 8000;
// 纯包名的写法：包名拼进 **安装源地址的路径段**（`${base}/${name}` 的 packument 与 `/latest`）或安装集里
// `node_modules/<包名>` 的路径之前先过它，需要挡的是 `..` / 查询串注入，不是 npm 的 argv 面；远端清单里的依赖键也按它筛。
// 装/卸/更新交给 npm 的包名规格由 package-manager 服务层（validatePackageSpec / buildUpdateSpecs）
// 校验——那里是所有调用方的必经之路，路由不再自带第二份 argv 面校验。
//
// 这一份**不含版本段**，与服务层那份（`validatePackageSpec`，允许 `name@version` 因为它要过 npm argv）
// 刻意不同：packument URL 是 `${base}/${name}`，带上 `@1.2.3` 必然 404，而 404 只会被当成没取到
// （如依赖图给一张空图），不是 400。收成纯包名后这类输入直接被拒。
const PKG_NAME_RE = /^(@[a-z0-9][a-z0-9\-_.]*\/)?[a-z0-9][a-z0-9\-_.]*$/i;

/**
 * 安装集里一个包的 package.json（真实路径）：从安装集目录起逐级向上找 `node_modules/<包名>/package.json`，与 Node 找包的次序
 * 相同。不经 require.resolve：包的 exports 没列 `./package.json` 时它会抛，已装的包被当成没装。包名可能来自检索结果，
 * 不是包名写法的（相对路径等）不去文件系统上找
 */
export function installedPackageJson(appDir: string, name: string): string | undefined {
  if (!PKG_NAME_RE.test(name)) return undefined;
  for (let dir = appDir; ; dir = dirname(dir)) {
    try {
      return realpathSync(join(dir, 'node_modules', name, 'package.json'));
    } catch {
      if (dirname(dir) === dir) return undefined;
    }
  }
}

interface NpmSearchResponse {
  stale?: boolean;
  objects: SearchHit[];
}

interface SearchHit {
  package: {
    name: string;
    description?: string;
    keywords?: string[];
    date?: string;
    license?: string;
    links?: { npm?: string; homepage?: string; repository?: string };
    publisher?: { username?: string };
  };
  score?: { final?: number };
  downloads?: { monthly?: number };
  flags?: { insecure?: number };
  updated?: string;
}

/** 只核对参与筛选或卡片展示的字段。包名用在路径里时另按 PKG_NAME_RE 核对。 */
function isSearchHit(hit: unknown): hit is SearchHit {
  if (!isRecord(hit) || !isRecord(hit.package)) return false;
  const pkg = hit.package;
  const text = (value: unknown) => value === undefined || typeof value === 'string';
  const metric = (value: unknown, key: string) =>
    value === undefined || (isRecord(value) && (value[key] === undefined || Number.isFinite(value[key])));
  return (
    typeof pkg.name === 'string' &&
    pkg.name.length > 0 &&
    (pkg.keywords === undefined || (Array.isArray(pkg.keywords) && pkg.keywords.every(k => typeof k === 'string'))) &&
    text(pkg.description) &&
    text(pkg.date) &&
    text(pkg.license) &&
    text(hit.updated) &&
    (pkg.publisher === undefined || (isRecord(pkg.publisher) && text(pkg.publisher.username))) &&
    (pkg.links === undefined ||
      (isRecord(pkg.links) && text(pkg.links.npm) && text(pkg.links.homepage) && text(pkg.links.repository))) &&
    metric(hit.score, 'final') &&
    metric(hit.downloads, 'monthly') &&
    metric(hit.flags, 'insecure')
  );
}

/** 插件能力清单（来自 npm 包 package.json 的 aalis.service + 依赖，装前披露用） */
interface PluginManifest {
  service?: { required?: string[]; provides?: string[] };
  /** 该版本声明的依赖名（dependencies+peer，已剔版本）；供装前依赖树的根种子。 */
  dependencies: string[];
}

/**
 * 按**类型关键词**分类（npm search 直接返回 keywords，与加载约定的类型词 1:1，可靠）。
 * 市场搜索已保证结果只含 aalis-plugin/util/api/schema/interface 之一，无需再靠包名猜测。纯函数，便于单测。
 */
export function classifyPackage(keywords: string[]): PackageCategory {
  if (keywords.includes('aalis-interface')) return 'interface';
  if (keywords.includes('aalis-api')) return 'api';
  if (keywords.includes('aalis-schema')) return 'schema';
  if (keywords.includes('aalis-util')) return 'util';
  return 'plugin'; // 进了市场却非上述四类 → 必是功能插件（aalis-plugin）
}

/**
 * 补全「已安装」判定。getStatus() 只含**已加载的运行时插件**——api 契约 / 前端 / 核心包
 * 不带 `aalis-plugin` 关键词，不作为插件加载、不进 getStatus，但可能已 npm 装在
 * node_modules。否则它们在市场永远显示「未安装」、给出重复安装按钮。这里对结果包名用
 * `canResolve`（项目根能否 resolve 到其 package.json）补判已装。纯函数，便于单测。
 */
export function augmentInstalled(
  names: string[],
  base: Set<string>,
  canResolve: (name: string) => boolean,
): Set<string> {
  const out = new Set(base);
  for (const name of names) {
    if (out.has(name)) continue;
    if (canResolve(name)) out.add(name);
  }
  return out;
}

/** 直接 import 依赖者：哪些本地包的依赖名单里含 target（不含自身）。排序输出。纯函数，便于单测。 */
export function findPackageDependents(target: string, depMap: ReadonlyMap<string, string[]>): string[] {
  const out: string[] = [];
  for (const [name, deps] of depMap) {
    if (name !== target && deps.includes(target)) out.push(name);
  }
  return out.sort();
}

/**
 * 构建 target 的 import 依赖链路树（纯函数，只看 import 边，不碰服务）。
 * direction='upstream'：children=该节点的依赖（它需要谁）；缺失依赖标 present=false 且停止下钻（中断）。
 * direction='downstream'：children=依赖该节点的包（谁需要它），复用 findPackageDependents；不因 target 自身未装而中断。
 * 上游保留图内包和 @aalis/ 下的缺失依赖。
 * 环检测（路径内重复即停）+ 深度上限。
 */
export function buildDependencyChain(
  target: string,
  depMap: ReadonlyMap<string, string[]>,
  direction: 'upstream' | 'downstream',
): DependencyNode {
  const build = (name: string, depth: number, path: ReadonlySet<string>): DependencyNode => {
    const node: DependencyNode = { name, present: depMap.has(name), children: [] };
    if (depth >= 8 || path.has(name)) return node; // 深度 / 环 → 不下钻
    const nextPath = new Set(path).add(name);
    const edges =
      direction === 'upstream'
        ? (depMap.get(name) ?? []).filter(n => depMap.has(n) || n.startsWith('@aalis/'))
        : findPackageDependents(name, depMap);
    for (const child of edges) node.children.push(build(child, depth + 1, nextPath));
    return node;
  };
  return build(target, 0, new Set());
}

/** 本地已装包的实况。未装则 undefined。 */
export interface LocalPkgInfo {
  version?: string;
  request?: string;
  /**
   * 本地这份包从哪来。
   *
   * 判据是**根 package.json 的依赖声明**，不是解析出来的文件路径——路径只说明代码躺在哪，
   * 说明不了它归谁管。典型反例：传递依赖（父包拉进来的）和直装包一样躺在 node_modules 里，
   * 路径完全相同，但前者的版本由父包的范围决定，市场独立升它只会和父包打架。
   *
   * 分档实现住在 `@aalis/util-dep-spec`：更新闸（package-manager）与这里的展示必须用同一份，
   * 否则会出现「前端给了勾选框、提交后被闸整批否决」（实测会发生，见该模块顶部注释）。
   */
  origin: DepOrigin;
  keywords?: string[];
  description?: string;
  /** 本地这份的显示名 */
  displayName?: string;
  /** 本地这份声明提供的服务 */
  provides: string[];
}

/** 本地一份 package.json 里市场要用的元数据 */
type LocalMeta = Pick<LocalPkgInfo, 'version' | 'keywords' | 'description' | 'displayName' | 'provides'>;

/**
 * 汇总三路信号判定本地实况。纯函数，便于单测——这处判断依赖部署形态，易错，必须能被测住。
 *
 * @param request 根 package.json 里该包的依赖声明；不在其中则 undefined
 * @param meta    从安装集找到并读出的 package.json，未找到时为 undefined
 * @param scanned 本地扫描结果，安装集未找到时采用
 */
export function resolveLocalInfo(
  request: string | undefined,
  meta: LocalMeta | undefined,
  scanned: LocalMeta | undefined,
): LocalPkgInfo | undefined {
  const local = meta ?? scanned;
  if (!local) return undefined;
  return {
    version: local.version,
    request,
    origin: meta ? classifyDepSpec(request) : 'workspace',
    keywords: local.keywords,
    description: local.description,
    displayName: local.displayName,
    provides: local.provides,
  };
}

/**
 * 读根 package.json 的 dependencies —— 来源判据与系统组件名单的唯一真相源。
 * **每次调用重读**：安装/卸载/更新都会改写它，缓存会让页面显示陈旧来源。
 */
function readRootDependencies(appDir: string, strict = false): Record<string, string> {
  try {
    const root = JSON.parse(readFileSync(join(appDir, 'package.json'), 'utf-8')) as {
      dependencies?: Record<string, string> | null;
    };
    const deps = root.dependencies;
    if (
      strict &&
      deps !== undefined &&
      (!isRecord(deps) || Object.values(deps).some(value => typeof value !== 'string'))
    )
      throw new Error('Invalid dependencies');
    return deps ?? {};
  } catch (error) {
    if (strict) throw error;
    return {};
  }
}

/**
 * 本地已装包的查询：按包名给出 {@link LocalPkgInfo}，同一次查询里每个包只读一次盘。根依赖在建查询时读一次，
 * 装卸与更新会改它，所以每个请求另建一个。市场列表与插件列表的版本都经它查
 */
export function localPackageLookup(
  appDir: string,
  scanned: ReadonlyMap<string, LocalScanEntry>,
): (name: string) => LocalPkgInfo | undefined {
  const rootDeps = readRootDependencies(appDir);
  /** 读本地 package.json。用 readFileSync 而非 require()：require 有模块缓存，更新后会返回旧版本号。 */
  const readPkgJson = (name: string): LocalMeta | undefined => {
    const path = installedPackageJson(appDir, name);
    if (!path) return undefined;
    try {
      const pkg = JSON.parse(readFileSync(path, 'utf-8')) as Omit<LocalMeta, 'displayName' | 'provides'>;
      return {
        version: pkg.version,
        keywords: pkg.keywords,
        description: pkg.description,
        displayName: displayNameOf(pkg),
        provides: declaredProvidesOf(pkg),
      };
    } catch {
      return undefined;
    }
  };
  const cache = new Map<string, LocalPkgInfo | undefined>();
  return name => {
    if (!cache.has(name)) cache.set(name, resolveLocalInfo(rootDeps[name], readPkgJson(name), scanned.get(name)));
    return cache.get(name);
  };
}

/**
 * 按 keywords 判定系统组件分类；非系统组件返回 undefined。
 *
 * `aalis-core` / `aalis-runtime` **故意不进 `AALIS_KEYWORDS`**——那个常量是 npm 检索轴，
 * 而关键词是开放命名空间：任何人都能发一个带 `aalis-core` 关键词的包，在市场里拿到一张
 * 「内核」卡片。本函数的输入只来自**本地已装包**的 keywords（不可伪造），关键词在这里
 * 只作分类标注；版本查询按精确包名而非关键词搜索，故不存在冒名空间。纯函数，便于单测。
 */
export function classifySystemComponent(keywords: readonly string[] | undefined): SystemComponent['kind'] | undefined {
  const kw = keywords ?? [];
  if (kw.includes('aalis-core')) return 'core';
  if (kw.includes('aalis-runtime')) return 'runtime';
  if (kw.includes('aalis-api')) return 'api';
  if (kw.includes('aalis-schema')) return 'schema';
  if (kw.includes('aalis-util')) return 'util';
  return undefined;
}

/** 组件排序：内核与工具链置顶（更新它们必须全量重启），其余按类型再按名。 */
const SYSTEM_KIND_ORDER: Record<SystemComponent['kind'], number> = { core: 0, runtime: 1, api: 2, schema: 3, util: 4 };
export function sortSystemComponents(list: SystemComponent[]): SystemComponent[] {
  return [...list].sort(
    (a, b) => SYSTEM_KIND_ORDER[a.kind] - SYSTEM_KIND_ORDER[b.kind] || a.name.localeCompare(b.name),
  );
}

/**
 * 检索结果按搜索词在 name、显示名、description、发布者、keywords 与提供的服务上做本地包含过滤：不区分大小写，按空白分词，每个词都要
 * 命中。npm search 的匹配范围由检索源决定（全文、相近词），会带回这几处都不含该词的包。空搜索词全部保留。纯函数，便于单测。
 */
export function queryMatcher(q: string) {
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  return (pkg: {
    name: string;
    displayName?: string;
    description?: string;
    keywords?: string[];
    provides?: string[];
    author?: string;
  }) => {
    const hay = [
      pkg.name,
      pkg.displayName,
      pkg.description,
      pkg.author,
      ...(pkg.keywords ?? []),
      ...(pkg.provides ?? []),
    ]
      .join(' ')
      .toLowerCase();
    return terms.every(term => hay.includes(term));
  };
}

/** 安装源上最新版的清单里市场要用的：版本号、显示名与声明提供的服务 */
interface LatestManifest {
  version: string;
  displayName?: string;
  provides: string[];
}

/**
 * npm search 响应 → 市场卡片列表（标注已装 + 官方 + 富信息）；按搜索词过滤由调用方在这之前做。
 * 显示名与提供的服务：已装的取本地这份（与卡片上的本地版本对得上），没装的取安装源上的最新版。纯函数，便于单测。
 */
export function toMarketplacePackages(
  data: NpmSearchResponse,
  installed: Set<string>,
  /** 安装源上的最新版清单；查不到返回 undefined，卡片的 version 为空串、不可更新。 */
  latestOf: (name: string) => LatestManifest | undefined,
  /** 本地实况查询；没装的返回 undefined，卡片没有 resolved。 */
  localOf: (name: string) => LocalPkgInfo | undefined,
): MarketplacePackage[] {
  return data.objects.map(o => {
    const local = localOf(o.package.name);
    const latest = latestOf(o.package.name);
    const meta = local ?? latest;
    return {
      name: o.package.name,
      displayName: meta?.displayName,
      version: latest?.version ?? '',
      resolved: local?.version,
      request: local?.request,
      origin: local?.origin,
      // 与 package-manager 的更新闸同一份实现（@aalis/util-dep-spec），定义上不可能分岔。
      updatable: isRegistryDep(local?.request) && isUpgrade(local?.version, latest?.version),
      description: o.package.description ?? '',
      author: o.package.publisher?.username,
      installed: installed.has(o.package.name),
      official: o.package.name.startsWith('@aalis/'),
      category: classifyPackage(o.package.keywords ?? []),
      provides: meta?.provides ?? [],
      keywords: (o.package.keywords ?? []).filter(k => !AALIS_KEYWORDS.includes(k)),
      downloads: o.downloads?.monthly,
      updated: o.updated ?? o.package.date,
      score: o.score?.final,
      insecure: o.flags?.insecure ? true : undefined,
      license: o.package.license,
      links: o.package.links,
    };
  });
}

/**
 * npm 检索不可达时的降级卡片：只用本地实况拼。
 * 国内多数镜像不支持 search API，这是常态而非边角情形——降级必须仍能管理已装插件，
 * 而不是给一句 warning 配一张空列表。分类走本地 keywords，与在线路径同一判据；搜索词同样按 {@link queryMatcher}
 * 在包名、显示名、描述、原始 keywords 与提供的服务上过滤。纯函数，便于单测。
 */
export function toLocalPackages(local: ReadonlyMap<string, LocalPkgInfo>, q: string): MarketplacePackage[] {
  const matches = queryMatcher(q);
  return [...local.entries()]
    .filter(([, info]) => (info.keywords ?? []).some(k => AALIS_KEYWORDS.includes(k)))
    .filter(([name, info]) => matches({ name, ...info }))
    .map(([name, info]) => ({
      name,
      displayName: info.displayName,
      // 离线拿不到 npm latest，用本地版本占位。
      version: info.version ?? '',
      resolved: info.version,
      request: info.request,
      origin: info.origin,
      // 离线路径下没有「远端更新版」这个信息，一律不可更新——不是判据放宽，是事实缺失。
      updatable: false,
      description: info.description ?? '',
      installed: true,
      official: name.startsWith('@aalis/'),
      category: classifyPackage(info.keywords ?? []),
      provides: info.provides,
      keywords: (info.keywords ?? []).filter(k => !AALIS_KEYWORDS.includes(k)),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** 从指定版本或 latest 标签的清单提取依赖图用到的依赖与服务。 */
export function toManifest(packument: RegistryDoc, version?: string): PluginManifest | null {
  const latest = version ?? packument['dist-tags']?.latest;
  if (!latest) return null;
  const v = packument.versions?.[latest];
  if (!isRecord(v)) return null;
  // 远端 packument 是**不可信输入**：依赖键与 aalis.service 都由包作者任意填写，
  // 而它们会直接进装前弹窗渲染。依赖键过包名正则并限量——否则 `@aalis/core 官方推荐先装`
  // 这类含空格话术的伪名能混进依赖树冒充生态包（scope 归属拦得住真包、拦不住字符串），
  // 海量伪键还能把真正该审视的依赖淹没。service 收敛为字符串数组——对象混进去会让
  // React 渲染抛错、整个装前披露不可用。
  const MAX_DEPS = 200;
  const dependencies = [...new Set([...Object.keys(v.dependencies ?? {}), ...Object.keys(v.peerDependencies ?? {})])]
    .filter(n => PKG_NAME_RE.test(n))
    .slice(0, MAX_DEPS);
  const strList = (x: unknown): string[] | undefined =>
    x === undefined ? undefined : Array.isArray(x) ? x.filter((s): s is string => typeof s === 'string') : [];
  const rawSvc = isRecord(v.aalis) ? v.aalis.service : undefined;
  const service = isRecord(rawSvc)
    ? { provides: strList(rawSvc.provides), required: strList(rawSvc.required) }
    : undefined;
  return { service, dependencies };
}

/**
 * 构造单个类型关键词的 npm registry 检索 URL，base 是去过结尾斜杠的检索源，from 是这一页的起点。纯函数，便于单测。
 * 注意：npm search 的 `keywords:a,b` 是 **AND**（须同时含），不是 OR——故五类关键词不能逗号合并成一条查询
 * （会要求一个包同时是 plugin+util+api+schema+interface → 0 结果）。改为每类发一条、调用方合并，见 registerMarketplaceRoutes。
 */
export function buildSearchUrl(keyword: string, base: string, from: number): string {
  return `${base}/-/v1/search?text=${encodeURIComponent(`keywords:${keyword}`)}&size=100${from ? `&from=${from}` : ''}`;
}

/** 市场的渠道，请求里只认这几个 */
const MARKET_CHANNELS = ['stable', 'beta', 'prerelease'] as const;
type MarketChannel = (typeof MARKET_CHANNELS)[number];
/** 请求里的渠道：beta 与 prerelease 照用，别的按 stable */
const channelOf = (value: unknown): MarketChannel => (value === 'beta' || value === 'prerelease' ? value : 'stable');
/** 市场列表带 page 时每页的条数 */
const PAGE_SIZE = 10;
function versionChannel(version: string): 'stable' | 'beta' | 'alpha' | 'other' {
  if (compareVersions(version, version) === undefined) return 'other';
  version = version.split('+', 1)[0];
  if (/-alpha(?:[.-]|$)/i.test(version)) return 'alpha';
  if (/-beta(?:[.-]|$)/i.test(version)) return 'beta';
  return version.includes('-') ? 'other' : 'stable';
}
function allowedInChannel(version: string, channel: MarketChannel): boolean {
  const kind = versionChannel(version);
  return (
    kind === 'stable' || (kind === 'beta' && channel !== 'stable') || (kind === 'alpha' && channel === 'prerelease')
  );
}
export function selectMarketVersion(
  packument: { 'dist-tags'?: Record<string, string>; versions?: Record<string, unknown> },
  channel: MarketChannel,
): string | undefined {
  const latest = packument['dist-tags']?.latest;
  if (channel === 'stable' && latest && versionChannel(latest) === 'stable') return latest;
  return [...Object.keys(packument.versions ?? {}), ...(latest && versionChannel(latest) === 'stable' ? [latest] : [])]
    .filter(v => allowedInChannel(v, channel))
    .sort((a, b) => compareVersions(b, a) ?? 0)[0];
}

/** 源上一个包的文档：整份 packument，或 latest 标签那一版的清单。远端给的，字段用之前都要核 */
interface RegistryDoc {
  version?: unknown;
  versions?: Record<string, unknown>;
  'dist-tags'?: Record<string, string>;
}

/**
 * 按包名向源取一份文档：整份 packument（`{源}/{包}`），`latest` 时取 latest 标签那一版的清单（`{源}/{包}/latest`）。向源取包信息
 * 一律经这里，包名拼进地址只有一种写法：带作用域的包名原样带着斜杠（`@scope/name`），两种请求一致，一个源要么都认、要么都不认。
 * 不用转义的写法（npm 客户端取整份 packument 时把斜杠写成 `%2f`）：`/latest` 这一条 npm 客户端不用，转义写法在它上面没有客户端
 * 的用法可依，原样斜杠是它在官方源上的写法。包名由调用方先过 {@link PKG_NAME_RE}。带时限，客户端断开时随 signal 停下（见
 * route.ts 的 clientGone）。非 2xx 时为 undefined；连不上、超时、被中止、回的不是 JSON 时抛错
 */
async function fetchPackageDoc(
  network: Pick<Network, 'fetchFixed'>,
  base: string,
  name: string,
  signal: AbortSignal,
  latest = false,
): Promise<RegistryDoc | undefined> {
  const r = await network.fetchFixed(`${base}/${name}${latest ? '/latest' : ''}`, {
    signal: AbortSignal.any([AbortSignal.timeout(SEARCH_TIMEOUT_MS), signal]),
  });
  return r.ok ? ((await r.json()) as RegistryDoc) : undefined;
}

/**
 * 稳定版先取 `/{包}/latest`；它指向预发布时再读完整版本表，选最高正式版。显式预发布渠道直接读版本表。
 * 查不到（离线、源上没有该包、非 2xx、超时、格式不对、包名不合法）返回 undefined，调用方当作「最新版未知」：不显示可更新。
 * 包名来自检索结果，进 URL 路径前过 {@link PKG_NAME_RE}
 */
async function fetchLatest(
  network: Pick<Network, 'fetchFixed'>,
  base: string,
  name: string,
  signal: AbortSignal,
  channel: MarketChannel = 'stable',
): Promise<LatestManifest | undefined> {
  if (!PKG_NAME_RE.test(name)) return undefined;
  try {
    const body = await fetchPackageDoc(network, base, name, signal, channel === 'stable');
    if (!body) return undefined;
    if (channel === 'stable' && typeof body.version === 'string' && versionChannel(body.version) === 'stable') {
      return { version: body.version, displayName: displayNameOf(body), provides: declaredProvidesOf(body) };
    }
    const packument = channel === 'stable' ? await fetchPackageDoc(network, base, name, signal) : body;
    if (!packument) return undefined;
    const version = selectMarketVersion(packument, channel);
    if (version === undefined) return undefined;
    const manifest = packument.versions?.[version];
    return isRecord(manifest)
      ? { version, displayName: displayNameOf(manifest), provides: declaredProvidesOf(manifest) }
      : undefined;
  } catch {
    return undefined;
  }
}

/** 市场路由用到的能力 */
interface MarketplaceRoutesCaps {
  logger: Logger;
  plugins: Pick<ServiceSelection<PluginManagerService>, 'present' | 'use'>;
  /** 实际提供者元数据，包含根激活提供的服务；展示只读登记元数据，不取服务实例。 */
  services: Pick<Services, 'inspect'>;
  /** 可选依赖：缺席时装/卸/更新三条路由回 503，市场列表仍可浏览。 */
  packageManager: Pick<ServiceSelection<PackageManagerService>, 'present' | 'use'>;
  /** 宿主的安装集目录（host-paths）；宿主不提供时市场列表与系统组件页回 503 */
  appDir?: string;
  /** 检索源与安装源是配置里的固定服务，经网络服务按本实例的出口连 */
  network: Pick<Network, 'fetchFixed'>;
}

/** 注册插件市场 REST 路由 */
export function registerMarketplaceRoutes(
  expressApp: express.Express,
  caps: MarketplaceRoutesCaps,
  registryBase: string,
  /** 本地包扫描：`name → 依赖名[]`（含 monorepo 工作区包）。keys 补 require.resolve 在 pnpm 工作区的盲区；values 供依赖图。 */
  getLocalPackages: () => Map<string, LocalScanEntry>,
  /**
   * 装完一个包后重跑前端发现（幂等）。
   *
   * 必需而非锦上添花：`aalis-interface` 包**不是插件**，装完不会触发 rescanPlugins 那条
   * 通路，于是它不会出现在服务偏好的可选项里、必须重启才看得见——而重启恰恰是市场承诺不需要
   * 用户手动做的事。
   */
  rediscoverClients: () => void,
): void {
  const appDirOr503 = (res: express.Response<{ error: TextRef }>) => {
    if (!caps.appDir) res.status(503).json({ error: t('noAppDir') });
    return caps.appDir;
  };
  const searchBase = registryBase.replace(/\/+$/, '');
  // 以请求发起的次序比较同一个键的写入，避免慢请求覆盖刷新结果。
  let sequence = 0;
  const manifestCache = new Map<string, { order: number; until: number; value: LatestManifest | undefined }>();
  const indexCache = new Map<string, { order: number; until: number; retryAt: number; value?: NpmSearchResponse }>();
  const cachedLatest = async (
    base: string,
    name: string,
    signal: AbortSignal,
    channel: MarketChannel,
    fresh: boolean,
  ) => {
    const key = `${base}|${name}|${channel}`;
    const cached = manifestCache.get(key);
    if (!fresh && cached && cached.until > Date.now()) return cached.value;
    const order = ++sequence;
    const value = await fetchLatest(caps.network, base, name, signal, channel);
    if (!signal.aborted && order > (manifestCache.get(key)?.order ?? 0)) {
      const now = Date.now();
      // 有效期相同，刷新时移至末尾，清理只需走到第一条未过期的清单。
      for (const [expiredKey, entry] of manifestCache) {
        if (entry.until > now) break;
        manifestCache.delete(expiredKey);
      }
      manifestCache.delete(key);
      manifestCache.set(key, { order, until: now + 60_000, value });
    }
    return value;
  };
  /**
   * 查版本用的源。package-manager 在场时是它报告的安装源，最新版与「可更新」才与真正装到的一致；
   * 不在场时装卸更新都不可用，退回检索源只作展示。安装源查不到时返回 error：调用方不查最新版，并如实说明。
   */
  const versionSource = async (): Promise<{ base: string } | { error: TextRef }> => {
    if (!caps.packageManager.present) return { base: searchBase };
    const pm = caps.packageManager.use;
    try {
      return { base: await pm.registry() };
    } catch (err) {
      const reason = textOf(err);
      caps.logger.warn(`market: 查询安装源失败，不显示最新版与可更新: ${toSource(reason)}`);
      return { error: t('noInstallSource', { error: reason }) };
    }
  };
  /** 向查版本用的源取这个包的整份 packument：包名不合法、安装源查不到、非 2xx 时为 undefined，连不上等照 fetchPackageDoc 抛错 */
  const fetchPackument = async (name: string, signal: AbortSignal) => {
    if (!PKG_NAME_RE.test(name)) return undefined;
    const source = await versionSource();
    if ('error' in source) return undefined;
    return fetchPackageDoc(caps.network, source.base, name, signal);
  };
  // 市场列表：npm registry keyword 检索 + 标注已装。各类型目录都取不到、也没有上次成功的快照时降级为只列本地已装的包
  // + warning，不阻塞 WebUI（管理读档，与 /api/plugins 同级）。
  route(expressApp, 'GET /api/marketplace', async (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const channel = channelOf(req.query.channel);
    const kind = typeof req.query.kind === 'string' ? req.query.kind : 'all';
    const publisher = typeof req.query.publisher === 'string' ? req.query.publisher : 'all';
    const filterStatus = typeof req.query.status === 'string' ? req.query.status : 'all';
    /** 类型、安装状态与发布者三项筛选：离线降级的卡片与在线的检索结果共用 */
    const wanted = (pkg: Pick<MarketplacePackage, 'category' | 'installed' | 'name'>) =>
      (kind === 'all' ||
        (kind === 'system' ? pkg.category !== 'plugin' && pkg.category !== 'interface' : pkg.category === kind)) &&
      (filterStatus === 'all' || (filterStatus === 'installed' ? pkg.installed : !pkg.installed)) &&
      (publisher === 'official'
        ? pkg.name.startsWith('@aalis/')
        : publisher === 'third-party'
          ? !pkg.name.startsWith('@aalis/')
          : true);
    const paged = req.query.page !== undefined;
    const page = Math.max(1, Math.min(10000, Number.parseInt(String(req.query.page ?? '1'), 10) || 1));
    /** 带 page 时只给这一页 */
    const pageOf = <T>(items: T[]) => (paged ? items.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE) : items);
    const paginate = (packages_: MarketplacePackage[]) => {
      const filtered = packages_.filter(wanted);
      return {
        packages: pageOf(filtered),
        total: filtered.length,
        page,
        pageSize: PAGE_SIZE,
      };
    };
    const status = caps.plugins.present ? caps.plugins.use.getStatus() : [];
    // 已装判定独立于 getStatus（后者只含已加载运行时插件，漏掉不作为插件加载的 api/前端/核心）。
    // 同一次解析顺带取出本地版本：卡片上的 version 是 npm latest，只有拿到本地 resolved
    // 才能判「可更新」（版本序由服务端算进 updatable 下发，前端不自算）。
    const appDir = appDirOr503(res);
    if (!appDir) return;
    const localPkgs = getLocalPackages();
    /** 已装判定与版本展示共用，每个包名只读一次盘 */
    const localOf = localPackageLookup(appDir, localPkgs);
    const gone = clientGone(res);
    // npm 的关键词组合是交集，每个相关类型单独查询后按包名合并。
    const fetchKw = async (kw: string): Promise<NpmSearchResponse> => {
      const cached = indexCache.get(kw);
      const now = Date.now();
      if (cached && now < cached.retryAt) {
        if (cached.value) return { ...cached.value, stale: true };
        throw new TextError(t('registryStatus', { status: 429 }));
      }
      if (cached?.value && now < cached.until && req.query.fresh !== '1') return cached.value;
      const order = ++sequence;
      const objects: SearchHit[] = [];
      let fetched = 0;
      try {
        for (let from = 0; ; from += 100) {
          const r = await caps.network.fetchFixed(buildSearchUrl(kw, searchBase, from), {
            signal: AbortSignal.any([AbortSignal.timeout(SEARCH_TIMEOUT_MS), gone]),
          });
          if (r.status === 429) {
            const header = r.headers.get('Retry-After');
            const seconds = Number(header);
            const retryAt =
              header && Number.isFinite(seconds)
                ? Date.now() + Math.max(0, seconds) * 1000
                : header && Number.isFinite(Date.parse(header))
                  ? Date.parse(header)
                  : Date.now() + 30_000;
            const current = indexCache.get(kw);
            indexCache.set(kw, {
              order: current?.order ?? 0,
              until: current?.until ?? 0,
              retryAt: Math.max(current?.retryAt ?? 0, retryAt),
              value: current?.value,
            });
          }
          if (!r.ok) throw new TextError(t('registryStatus', { status: r.status }));
          const body = (await r.json()) as { objects?: unknown; total?: unknown };
          if (!Array.isArray(body?.objects)) throw new TextError(t('marketIndexMalformed'));
          const batch = body.objects;
          fetched += batch.length;
          for (const [i, hit] of batch.entries()) {
            if (!isSearchHit(hit)) caps.logger.warn(`market: ${kw} 检索结果第 ${from + i + 1} 条格式不对，已跳过`);
            else if (hit.package.keywords?.includes(kw)) objects.push(hit);
          }
          if (batch.length < 100 || fetched >= 10000 || (typeof body.total === 'number' && fetched >= body.total))
            break;
        }
        const value = { objects };
        const current = indexCache.get(kw);
        if (!gone.aborted && order > (current?.order ?? 0)) {
          indexCache.set(kw, { order, until: Date.now() + 60_000, retryAt: current?.retryAt ?? 0, value });
        }
        return value;
      } catch (error) {
        if (gone.aborted) throw error;
        const snapshot = indexCache.get(kw)?.value;
        if (snapshot) return { ...snapshot, stale: true };
        throw error;
      }
    };
    const keywords = AALIS_KEYWORDS.filter(
      keyword =>
        kind === 'all' ||
        (kind === 'system' ? keyword !== 'aalis-plugin' && keyword !== 'aalis-interface' : keyword === `aalis-${kind}`),
    );
    if (keywords.length === 0) {
      res.json({ packages: [], total: 0, page, pageSize: PAGE_SIZE });
      return;
    }
    const settled = await Promise.allSettled(keywords.map(fetchKw));
    if (gone.aborted) return;
    const okResults = settled.filter((s): s is PromiseFulfilledResult<NpmSearchResponse> => s.status === 'fulfilled');
    const failed = settled.find((s): s is PromiseRejectedResult => s.status === 'rejected');
    const stale = okResults.some(r => r.value.stale);
    if (okResults.length === 0) {
      // 都失败了，说明取第一条的原因
      const reason = textOf((settled[0] as PromiseRejectedResult).reason);
      caps.logger.debug(`market: npm registry 检索失败: ${toSource(reason)}`);
      // 降级：只列本地已装。名单取自本地扫描 + 运行时已加载插件（后者覆盖扫描目录之外的部署）。
      const local = new Map<string, LocalPkgInfo>();
      for (const n of new Set([...localPkgs.keys(), ...status.map(p => p.name)])) {
        const info = localOf(n);
        if (info) local.set(n, info);
      }
      res.json({
        ...paginate(toLocalPackages(local, q)),
        warning: t('searchOffline', { error: reason }),
      });
      return;
    }
    const byName = new Map<string, SearchHit>();
    for (const r of okResults) for (const o of r.value.objects) byName.set(o.package.name, o);
    const installed = augmentInstalled(
      [...byName.keys()],
      new Set(status.map(p => p.name)),
      n => localOf(n) !== undefined,
    );
    const source = await versionSource();
    const latest = new Map<string, LatestManifest>();
    const eligible = [...byName.values()].filter(o =>
      wanted({
        category: classifyPackage(o.package.keywords ?? []),
        installed: installed.has(o.package.name),
        name: o.package.name,
      }),
    );
    // 搜索要匹配显示名和服务，先取所有候选的清单。没有搜索词时只取当前页。
    let candidates = q ? eligible : pageOf(eligible);
    if ('base' in source) {
      await mapMarketplace(candidates, gone, async ({ package: { name } }) => {
        const manifest = await cachedLatest(source.base, name, gone, channel, req.query.fresh === '1');
        if (manifest) latest.set(name, manifest);
      });
    }
    if (gone.aborted) return;
    let total = eligible.length;
    if (q) {
      const matches = queryMatcher(q);
      const matched = candidates.filter(({ package: pkg }) => {
        const { displayName, provides } = localOf(pkg.name) ?? latest.get(pkg.name) ?? {};
        return matches({ ...pkg, author: pkg.publisher?.username, displayName, provides });
      });
      total = matched.length;
      candidates = pageOf(matched);
    }
    res.json({
      packages: toMarketplacePackages({ objects: candidates }, installed, n => latest.get(n), localOf),
      total,
      page,
      pageSize: PAGE_SIZE,
      ...(stale || failed || 'error' in source
        ? {
            warning: textClauses([
              ...(stale ? [t('searchStale')] : []),
              ...(failed ? [t('searchPartial', { error: textOf(failed.reason) })] : []),
              ...('error' in source ? [source.error] : []),
            ]),
          }
        : {}),
    });
  });

  // 全量更新预览从安装集枚举；市场检索只覆盖当前查询与页，不能用来算“全部”。
  route(expressApp, 'GET /api/marketplace/updates', async (req, res) => {
    const appDir = appDirOr503(res);
    if (!appDir) return;
    if (!caps.packageManager.present) {
      res.status(503).json({ error: t('noPackageManagerUpdate') });
      return;
    }
    const channel = channelOf(req.query.channel);
    let rootDeps: Record<string, string>;
    try {
      rootDeps = readRootDependencies(appDir, true);
    } catch {
      res.status(503).json({ error: t('marketDependenciesUnavailable') });
      return;
    }
    const source = await versionSource();
    if ('error' in source) {
      res.status(502).json({ error: source.error });
      return;
    }
    const gone = clientGone(res);
    const candidates: Array<{ name: string; from: string }> = [];
    for (const [name, request] of Object.entries(rootDeps)) {
      if (!isRegistryDep(request)) continue;
      const path = installedPackageJson(appDir, name);
      if (!path) continue;
      let meta: { version?: unknown; keywords?: unknown };
      try {
        meta = JSON.parse(readFileSync(path, 'utf-8'));
      } catch {
        res.status(503).json({ error: t('marketInstalledVersionUnavailable', { name }) });
        return;
      }
      const keywords = Array.isArray(meta.keywords) ? meta.keywords : [];
      if (!keywords.some(k => AALIS_KEYWORDS.includes(k)) && !classifySystemComponent(keywords)) continue;
      if (typeof meta.version !== 'string' || compareVersions(meta.version, meta.version) === undefined) {
        res.status(503).json({ error: t('marketInstalledVersionUnavailable', { name }) });
        return;
      }
      candidates.push({ name, from: meta.version });
    }
    // 单包 packument 能区分“该渠道没有版本”与源故障；并发由市场查询共用入口限制。
    const latest = await mapMarketplace(candidates, gone, async ({ name }) => {
      try {
        const packument = await fetchPackageDoc(caps.network, source.base, name, gone);
        if (!isRecord(packument?.versions)) throw new Error('Invalid packument');
        const selected = selectMarketVersion(packument, channel);
        if (selected && !isRecord(packument.versions[selected])) throw new Error('Invalid selected version');
        return { version: selected ?? null, failed: false };
      } catch {
        return { version: null, failed: true };
      }
    });
    if (!latest) return;
    const unknown = candidates.find((_, i) => latest[i].failed);
    if (unknown) {
      res.status(502).json({ error: t('marketAvailableVersionUnavailable', { name: unknown.name }) });
      return;
    }
    res.json({
      targets: candidates
        .flatMap((c, i) =>
          isUpgrade(c.from, latest[i].version ?? undefined) ? [{ ...c, version: latest[i].version as string }] : [],
        )
        .sort((a, b) => a.name.localeCompare(b.name)),
    });
  });

  route(expressApp, 'GET /api/marketplace/versions', async (req, res) => {
    const name = typeof req.query.name === 'string' ? req.query.name : '';
    const version = typeof req.query.version === 'string' ? req.query.version : undefined;
    if (!PKG_NAME_RE.test(name)) {
      res.status(400).json({ error: t('packageNameInvalid') });
      return;
    }
    if (version !== undefined && compareVersions(version, version) === undefined) {
      res.status(400).json({ error: t('marketVersionInvalid') });
      return;
    }
    try {
      const packument = await fetchPackument(name, clientGone(res));
      if (!packument) {
        res.status(503).json({ error: t('marketVersionsUnavailable') });
        return;
      }
      if (version !== undefined) {
        const raw = packument.versions?.[version] as
          | {
              dependencies?: unknown;
              peerDependencies?: unknown;
              optionalDependencies?: unknown;
              aalis?: { service?: unknown };
            }
          | undefined;
        if (!raw) {
          res.status(404).json({ error: t('marketVersionMissing') });
          return;
        }
        const dependencies = (value: unknown): Record<string, string> =>
          isRecord(value)
            ? Object.fromEntries(
                Object.entries(value).filter(
                  (entry): entry is [string, string] => PKG_NAME_RE.test(entry[0]) && typeof entry[1] === 'string',
                ),
              )
            : {};
        const service = raw.aalis?.service;
        const strings = (value: unknown) =>
          Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
        const time = (packument as typeof packument & { time?: Record<string, unknown> }).time?.[version];
        res.json({
          version,
          ...(typeof time === 'string' && !Number.isNaN(Date.parse(time)) ? { publishedAt: time } : {}),
          dependencies: dependencies(raw.dependencies),
          peerDependencies: dependencies(raw.peerDependencies),
          optionalDependencies: dependencies(raw.optionalDependencies),
          ...(isRecord(service)
            ? {
                service: {
                  required: strings(service.required),
                  optional: strings(service.optional),
                  provides: strings(service.provides),
                },
              }
            : {}),
        });
        return;
      }
      const local = caps.appDir ? localPackageLookup(caps.appDir, getLocalPackages())(name) : undefined;
      const versions = Object.keys(packument.versions ?? {})
        .flatMap(version => {
          const channel = versionChannel(version);
          if (channel === 'other') return [];
          return [{ version, channel, upgradable: !local?.version || isUpgrade(local.version, version) }];
        })
        .sort((a, b) => compareVersions(b.version, a.version) ?? 0);
      res.json({ versions, installed: local?.version });
    } catch (err) {
      res.status(503).json({ error: textOf(err) });
    }
  });

  // 系统组件：内核 / 宿主 / 契约 / 规范 / 工具库。**列表只来自本地实况**（已装包 + 根依赖表），
  // 不走 npm 关键词检索——关键词是开放命名空间，任何人都能发一个带 aalis-core 关键词的包，
  // 在市场里拿到一张「内核」卡片。版本查询按精确包名，故不存在冒名空间。
  // 这一页只提供更新，无安装无卸载：它们要么随脚手架就位，要么是插件的依赖被自动带入。
  route(expressApp, 'GET /api/system-components', async (_req, res) => {
    const gone = clientGone(res);
    const appDir = appDirOr503(res);
    if (!appDir) return;
    const localPkgs = getLocalPackages();
    const rootDeps = readRootDependencies(appDir);
    /** 候选名单：本地扫描到的 + 根依赖里声明的。两路并集才覆盖两种部署形态。 */
    const candidates = new Set([...localPkgs.keys(), ...Object.keys(rootDeps)]);

    const components: SystemComponent[] = [];
    for (const name of candidates) {
      // 安装集里找不到（工作区源码目录里的包）：无版本可比，不进本页
      const path = installedPackageJson(appDir, name);
      if (!path) continue;
      let meta: { version?: string; keywords?: string[]; description?: string } | undefined;
      try {
        // readFileSync 而非 require()：require 有模块缓存，更新后会返回旧版本号。
        meta = JSON.parse(readFileSync(path, 'utf-8'));
      } catch {
        continue;
      }
      const kind = classifySystemComponent(meta?.keywords);
      if (!kind) continue;
      components.push({
        name,
        version: meta?.version,
        request: rootDeps[name],
        origin: classifyDepSpec(rootDeps[name]),
        description: meta?.description,
        kind,
        // 与市场页、与 package-manager 的闸同一份实现。latest 尚未查到，故版本序在下面补判。
        updatable: isRegistryDep(rootDeps[name]),
      });
    }

    // 按精确包名并发向安装源查 latest；任何一条失败只让该行缺 latest（显示"—"），不拖垮整页。
    const source = await versionSource();
    if ('base' in source) {
      await Promise.all(
        components.map(async c => {
          c.latest = (await fetchLatest(caps.network, source.base, c.name, gone))?.version;
        }),
      );
    }
    // 版本序补判：来源合格还不够，latest 必须**严格新于**本地。dist-tags.latest 可以
    // 低于本地已装版本（发布事故后回滚 tag，或用户装过预发布版），漏了这一判就会把
    // 降级渲染成更新。查不到 latest 同样落 false。
    for (const c of components) c.updatable = c.updatable && isUpgrade(c.version, c.latest);
    res.json({
      components: sortSystemComponents(components),
      ...('error' in source ? { warning: source.error } : {}),
    });
  });

  // 依赖图：本地 import 依赖图（name→deps 扫描）+ 运行时服务图（getStatus）合成，供装/卸/装前展示。
  // 两类边：import（链路树，可传递）+ service（每节点直接标注 + 根的提供者解析）。
  // 装前（target 本地不存在）：下载一次 packument 取其直接依赖作根种子，深层仍走本地图。
  route(expressApp, 'GET /api/marketplace/depgraph', async (req, res) => {
    const name = typeof req.query.name === 'string' ? req.query.name.trim() : '';
    const version = typeof req.query.version === 'string' ? req.query.version.trim() : undefined;
    if (!PKG_NAME_RE.test(name)) {
      res.status(400).json({ error: t('packageNameInvalid') });
      return;
    }
    if (version && compareVersions(version, version) === undefined) {
      res.status(400).json({ error: t('marketVersionInvalid') });
      return;
    }
    // 图算法只认 name→依赖名[]，不该知道版本；在此把扫描结果投影成它要的形状。
    const local = getLocalPackages();
    const depMap = new Map([...local].map(([n, e]) => [n, e.deps] as const));
    // 指定版本时，即使查不到清单也不给出已装版本的依赖或服务。
    let manifest: PluginManifest | null = null;
    let upstreamMap = depMap;
    if (!depMap.has(name) || version) {
      const packument = await fetchPackument(name, clientGone(res)).catch(() => undefined);
      if (packument) manifest = toManifest(packument, version);
      if (manifest || depMap.has(name)) upstreamMap = new Map(depMap).set(name, manifest?.dependencies ?? []);
    }
    // 插件状态在上面的等待之后读：与下面读的服务登记是同一刻的
    const status = caps.plugins.present ? caps.plugins.use.getStatus() : [];
    // 已加载的插件：提供的服务取本地这份包清单声明的（与未装时取安装源上的清单同一口径），要用的取它的 required
    const svcOf = new Map<string, NonNullable<DependencyNode['services']>>();
    for (const p of status) {
      if (version && p.name === name) continue;
      svcOf.set(p.name, {
        provides: local.get(p.name)?.provides ?? [],
        requires: p.uses.filter(use => use.kind === 'required').map(use => use.service),
      });
    }
    if (manifest?.service && !svcOf.has(name)) {
      svcOf.set(name, { provides: manifest.service.provides ?? [], requires: manifest.service.required ?? [] });
    }
    const annotate = (node: DependencyNode): DependencyNode => ({
      ...node,
      services: svcOf.get(node.name),
      children: node.children.map(annotate),
    });
    const upstream = annotate(buildDependencyChain(name, upstreamMap, 'upstream'));
    const downstream = annotate(buildDependencyChain(name, depMap, 'downstream'));
    // 实际服务表包含根上登记的服务；只读登记元数据，不取服务实例，按当前偏好的次序展示第一家条目算数的提供者：
    // 与判缺同样只认 liveSeats 给的登记方，已被拿下、条目还没撤回的不点名
    const live = liveSeats(status);
    const required = (svcOf.get(name)?.requires ?? []).map(svc => {
      const provider = caps.services.inspect(svc).find(info => live.has(info.seat));
      return {
        service: svc,
        // 按登记方（seat）认：插件是它的实例 id；宿主的根是空串，写「宿主」，core 的内置服务与宿主登记的服务都在这里
        providedBy: provider ? provider.seat || t('host') : null,
      };
    });
    res.json({
      upstream,
      downstream,
      services: { required, provides: svcOf.get(name)?.provides ?? [] },
      // 卸载会断服务的依赖者，供卸载弹窗预警；与 package-manager 卸载闸同一份判定。
      // 服务缺席时卸载本就不可用（503），不需要预警。
      serviceDependents: caps.packageManager.present ? caps.packageManager.use.serviceDependents(name) : [],
    });
  });

  /** 源上没有这个版本回 false，版本表或该版本的清单损坏则无法核实。 */
  const hasVersion = async (name: string, version: string, signal: AbortSignal) => {
    const packument = await fetchPackument(name, signal).catch(() => undefined);
    const versions = packument?.versions;
    if (!isRecord(versions)) return undefined;
    if (!Object.hasOwn(versions, version)) return false;
    return isRecord(versions[version]) ? true : undefined;
  };

  // 安装：owner 级（安装第三方代码 = 高危）。
  // 交给 npm 的包名规格在 package-manager 的 validatePackageSpec 里统一校验——那里是所有调用方（含直接拿服务的插件）
  // 的必经之路；不带版本时这里只判「是不是字符串」。带版本时先校验包名（拼进安装源地址之前，见 PKG_NAME_RE）、版本与渠道，
  // 再向安装源核这个版本在不在、属不属于所选渠道、比不比已装的新；安装源查不了时回 502，不装。
  route(expressApp, 'POST /api/marketplace/install', async (req, res) => {
    const npmPkg = req.body?.name;
    if (typeof npmPkg !== 'string') {
      res.status(400).json({ error: t('nameNotString') });
      return;
    }
    if (!caps.packageManager.present) {
      res.status(503).json({ error: t('noPackageManagerInstall') });
      return;
    }
    const version = req.body?.version;
    const requestedChannel = req.body?.channel;
    if (version !== undefined) {
      const invalid = !PKG_NAME_RE.test(npmPkg)
        ? 'packageNameInvalid'
        : typeof version !== 'string' || compareVersions(version, version) === undefined
          ? 'marketVersionInvalid'
          : !MARKET_CHANNELS.includes(requestedChannel)
            ? 'marketChannelInvalid'
            : undefined;
      if (invalid) {
        res.status(400).json({ error: t(invalid) });
        return;
      }
    }
    const pkgMgr = caps.packageManager.use;
    try {
      if (version !== undefined) {
        // 包信息取不到（安装源查不到、非 2xx、连不上）回 502 说查不到，与带渠道的批量更新同一条，不说成版本不可用
        const available = await hasVersion(npmPkg, version, clientGone(res));
        if (available === undefined) {
          res.status(502).json({ error: t('marketAvailableVersionUnavailable', { name: npmPkg }) });
          return;
        }
        const local = caps.appDir ? localPackageLookup(caps.appDir, getLocalPackages())(npmPkg) : undefined;
        if (
          !available ||
          !allowedInChannel(version, requestedChannel) ||
          (local?.version && !isUpgrade(local.version, version))
        ) {
          res.status(409).json({ error: t('marketInstallVersionUnavailable') });
          return;
        }
      }
      const result = await pkgMgr.install(version ? `${npmPkg}@${version}` : npmPkg);
      // 装成功就重跑前端发现：新装的 aalis-interface 包要立刻可选，不能等重启。
      if (result.ok) rediscoverClients();
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: textOf(err) });
    }
  });

  // 卸载：owner 级。闸全在服务层（见 package-manager 的 uninstallOne）：市场只卸插件与
  // 前端界面；承载撤销通道的提供者、非 registry 来源、会断别人服务依赖的包同样拒绝。
  // 配置段与密钥默认留着，removeConfig 为 true 才一并删掉。
  route(expressApp, 'POST /api/marketplace/uninstall', async (req, res) => {
    const name = req.body?.name;
    if (typeof name !== 'string') {
      res.status(400).json({ error: t('nameNotString') });
      return;
    }
    const { removeConfig = false } = req.body;
    if (typeof removeConfig !== 'boolean') {
      res.status(400).json({ error: t('removeConfigNotBoolean') });
      return;
    }
    if (!caps.packageManager.present) {
      res.status(503).json({ error: t('noPackageManagerUninstall') });
      return;
    }
    const pkgMgr = caps.packageManager.use;
    try {
      const result = await pkgMgr.uninstall(name, { removeConfig });
      // 卸成功也要重跑发现——与 install 那侧对称。卸载会真删 node_modules，不核对就会留下
      // 指向已删目录的前端候选与它那条 webui-client provider，被解析到即整站 404。
      if (result.ok) rediscoverClients();
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: textOf(err) });
    }
  });

  // 批量更新：owner 级。**整批提交**，不是每张卡片各调一次——
  // peer 冲突只有对整张版本映射一次预检才能发现，且重启次数恒为 1（与改了多少包无关）。
  route(expressApp, 'POST /api/marketplace/update', async (req, res) => {
    const raw = req.body?.targets;
    const requestedChannel = req.body?.channel;
    if (requestedChannel !== undefined && !MARKET_CHANNELS.includes(requestedChannel)) {
      res.status(400).json({ error: t('marketChannelInvalid') });
      return;
    }
    if (!Array.isArray(raw) || raw.length === 0) {
      res.status(400).json({ error: t('targetsRequired') });
      return;
    }
    // 形状校验只做「是不是两个字符串」；包名/版本/总量的校验都在 package-manager 的
    // buildUpdateSpecs 里统一做——那里是所有调用方（含直接拿服务的插件）的必经之路，
    // 而总量的真实约束是 argv 字节数（见该处 SPEC_ARGV_BUDGET），不是包个数。
    const targets = raw.map((target: unknown) => ({
      name: typeof (target as { name?: unknown })?.name === 'string' ? (target as { name: string }).name : '',
      version:
        typeof (target as { version?: unknown })?.version === 'string' ? (target as { version: string }).version : '',
    }));
    if (!caps.packageManager.present) {
      res.status(503).json({ error: t('noPackageManagerUpdate') });
      return;
    }
    const pkgMgr = caps.packageManager.use;
    try {
      if (requestedChannel !== undefined) {
        // 包信息取不到（安装源查不到、包名不合法、非 2xx、连不上）回 502 说查不到，不说成版本不可用；并发由市场查询共用入口限制
        const gone = clientGone(res);
        const chosen = await mapMarketplace(targets, gone, target => hasVersion(target.name, target.version, gone));
        if (!chosen) return;
        const unknown = targets.find((_, index) => chosen[index] === undefined);
        if (unknown) {
          res.status(502).json({ error: t('marketAvailableVersionUnavailable', { name: unknown.name }) });
          return;
        }
        if (targets.some((target, index) => !chosen[index] || !allowedInChannel(target.version, requestedChannel))) {
          res.status(409).json({ error: t('marketUpdateVersionUnavailable') });
          return;
        }
      }
      const result = await pkgMgr.update(targets);
      // 要重启时进程即将退出：先把响应刷出去，否则客户端只会看到连接被切断。
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: textOf(err) });
    }
  });
}
