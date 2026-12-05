// 全动态前端发现（纯逻辑，注入 fs/path 便于单测）。
//
// 按 `aalis.client:true` 标记 + 存在 `dist/index.html` 收录前端候选——**不硬编码任何前端包名**
// （忒修斯之船：任意第三方前端，带标记+dist 即被发现）。
// 覆盖三种拓扑：monorepo（扫 packages 同级目录）/ 独立项目（扫 node_modules/@aalis 作用域 + 根 deps）。

import { declaredProvidesOf } from '@aalis/api-plugin-source';

interface ClientCandidate {
  id: string;
  label: string;
  dir: string;
}

export interface DiscoveryEnv {
  existsSync: (p: string) => boolean;
  /** 读目录子项；不可读返回 [] */
  readdirSync: (p: string) => string[];
  /** 读 + parse JSON；失败返回 undefined */
  readJson: (p: string) => unknown;
  join: (...parts: string[]) => string;
  dirname: (p: string) => string;
  /** 把 deps 包名解析到其 package.json 路径；失败返回 undefined */
  resolvePkgJson: (id: string) => string | undefined;
}

interface PkgLike {
  name?: unknown;
  description?: unknown;
  aalis?: { client?: unknown };
}

/**
 * 包清单（package.json）顶层的 `displayName`：给人看的包名，非空字符串才认。前端发现与市场的卡片（本地已装的、安装源上的
 * 清单）同一读法
 */
export function displayNameOf(manifest: unknown): string | undefined {
  const displayName = (manifest as { displayName?: unknown } | null | undefined)?.displayName;
  return typeof displayName === 'string' && displayName !== '' ? displayName : undefined;
}

/**
 * 发现所有前端包：在 scanDirs 各目录下逐子目录、以及 depIds（项目根 deps）里，收录 package.json
 * 标了 `aalis.client:true` 且其 `dist/index.html` 存在的包。按包名去重，再按 id 排序（确定性输出）。
 * 活跃前端由 webui-client 服务解析决定（偏好 > 优先级 > 位次），本函数只负责发现、不做偏好判断、
 * 不认任何具体名字。
 */
export function discoverClients(scanDirs: string[], depIds: string[], env: DiscoveryEnv): ClientCandidate[] {
  const out: ClientCandidate[] = [];
  const seen = new Set<string>();

  const consider = (pkgJsonPath: string | undefined): void => {
    if (!pkgJsonPath || !env.existsSync(pkgJsonPath)) return;
    const pkg = env.readJson(pkgJsonPath) as PkgLike | undefined;
    if (!pkg || pkg.aalis?.client !== true || typeof pkg.name !== 'string' || seen.has(pkg.name)) return;
    const dir = env.join(env.dirname(pkgJsonPath), 'dist');
    if (!env.existsSync(env.join(dir, 'index.html'))) return;
    seen.add(pkg.name);
    const label = displayNameOf(pkg) || (typeof pkg.description === 'string' && pkg.description) || pkg.name;
    out.push({ id: pkg.name, label, dir });
  };

  // ① 扫描目录：monorepo 的 packages 同级目录 / 独立项目的 node_modules/@aalis 作用域
  for (const base of scanDirs) {
    if (!env.existsSync(base)) continue;
    for (const entry of env.readdirSync(base)) consider(env.join(base, entry, 'package.json'));
  }
  // ② 第三方前端：项目根 deps 里按包名解析（覆盖独立项目把第三方 client 列为 dep 的情形）
  for (const id of depIds) consider(env.resolvePkgJson(id));

  return out.sort((a, b) => a.id.localeCompare(b.id));
}

/** 本地扫到的一个包：它自身的元数据 + 它依赖了谁。 */
export interface LocalScanEntry {
  /** 该包 package.json 的 version。缺字段则 undefined。 */
  version?: string;
  /** 该包的 keywords。离线降级路径靠它筛出 aalis 组件——缺了这些包就整批看不见。 */
  keywords?: string[];
  description?: string;
  /** 显示名（{@link displayNameOf}）：市场卡片给工作区包写它 */
  displayName?: string;
  /** 声明提供的服务（{@link declaredProvidesOf}）：市场按服务搜靠它 */
  provides: string[];
  /** `dependencies/peer/optional` 的并集**包名**（不含版本区间）。 */
  deps: string[];
}

/**
 * 扫描本地物理存在的包 → `name → {version, deps}`（与 discoverClients 共用 scanDirs/env）。
 * 三用，一次扫盘：① keys 即「本地已装包名」，补市场已装判定（require.resolve 在 pnpm 工作区
 * 从仓库根解析不到未提升的工作区包）；② `deps` 供依赖图（谁依赖谁）——**只取依赖名、不看版本
 * 区间**（`workspace:^`/`^1.0.0` 一律按名），故无需 semver；③ `version`/`keywords`/`description`/`displayName`/`provides` 供市场卡片：
 * 工作区包这条路径 require.resolve 走不通，不带 version 就只能退回显示 npm latest；不带
 * keywords 则**离线降级列表整批看不见它们**（toLocalPackages 按 keywords 筛 aalis 组件）。
 * scope 无关（不挑 @aalis）。纯函数便于单测。
 */
export function collectLocalPackageDeps(
  scanDirs: string[],
  env: Pick<DiscoveryEnv, 'existsSync' | 'readdirSync' | 'readJson' | 'join'>,
): Map<string, LocalScanEntry> {
  const out = new Map<string, LocalScanEntry>();
  for (const base of scanDirs) {
    if (!env.existsSync(base)) continue;
    for (const entry of env.readdirSync(base)) {
      const pkg = env.readJson(env.join(base, entry, 'package.json')) as
        | {
            name?: unknown;
            version?: unknown;
            keywords?: unknown;
            description?: unknown;
            dependencies?: Record<string, unknown>;
            peerDependencies?: Record<string, unknown>;
            optionalDependencies?: Record<string, unknown>;
          }
        | undefined;
      if (!pkg || typeof pkg.name !== 'string') continue;
      const deps = new Set<string>([
        ...Object.keys(pkg.dependencies ?? {}),
        ...Object.keys(pkg.peerDependencies ?? {}),
        ...Object.keys(pkg.optionalDependencies ?? {}),
      ]);
      out.set(pkg.name, {
        version: typeof pkg.version === 'string' ? pkg.version : undefined,
        keywords: Array.isArray(pkg.keywords)
          ? pkg.keywords.filter((k): k is string => typeof k === 'string')
          : undefined,
        description: typeof pkg.description === 'string' ? pkg.description : undefined,
        displayName: displayNameOf(pkg),
        provides: declaredProvidesOf(pkg),
        deps: [...deps],
      });
    }
  }
  return out;
}

/**
 * 从本轮发现结果里挑出**尚未登记**的候选。
 *
 * 前端发现要能重复跑（装完一个 `aalis-interface` 包后立刻重跑，否则它不出现在服务偏好的
 * 可选项里、必须重启才看得见）。而重复 `fork().provide('webui-client', …)` 会在服务容器里
 * 堆同名重复项 —— 所以幂等是硬要求，不是优化。纯函数，便于单测。
 */
export function pickFreshClients<T extends { id: string }>(known: Iterable<string>, discovered: readonly T[]): T[] {
  const seen = new Set(known);
  return discovered.filter(c => !seen.has(c.id));
}
