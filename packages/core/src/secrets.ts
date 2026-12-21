// ============================================================
// secrets —— 配置文档与运行态之间的密钥换算（纯函数，不碰文件）
//
// schema 里 `secret: true` 的字段在文档里是引用 `{ $secret: '<键>' }`，值在宿主的密钥存储；
// 交给 App（也就是插件）之前解析回原值。字段的位置只认 schema-config 的 mapSecretFields。
// ============================================================

import {
  type ConfigSchema,
  isSecretRef,
  isUnsafeConfigKey,
  mapSecretFields,
  sameConfigValue,
} from '@aalis/schema-config';
import type { TextRef } from '@aalis/schema-i18n';
import { t } from './texts.js';

/** 密钥字段上算「有值」的明文：非空。`''`、null、空 map、空 list 是没填，不进密钥存储 */
export function isSecretValue(value: unknown): boolean {
  if (value === undefined || value === null || value === '') return false;
  if (isSecretRef(value)) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value).length > 0;
  return true;
}

/** 值里出现的全部引用的键。不看 schema：用来判断一个键还有没有人用，宁可多算 */
export function referencedKeys(value: unknown, into = new Set<string>()): Set<string> {
  if (isSecretRef(value)) into.add(value.$secret);
  else if (Array.isArray(value)) for (const item of value) referencedKeys(item, into);
  else if (value !== null && typeof value === 'object') for (const v of Object.values(value)) referencedKeys(v, into);
  return into;
}

/** 密钥字段上的非空明文所在的路径（只收文档形态的写入口据此拒绝） */
export function plainSecretPaths(schema: ConfigSchema | undefined, config: Record<string, unknown>): string[] {
  const paths: string[] = [];
  mapSecretFields(schema, config, (value, at) => {
    if (isSecretValue(value)) paths.push(at.path);
    return value;
  });
  return [...new Set(paths)];
}

export interface SplitSecrets {
  /** 文档形态：密钥字段上只剩引用或没填的空值 */
  doc: Record<string, unknown>;
  /** 要写进密钥存储的键值，由调用方与 doc 一起提交 */
  writes: Map<string, unknown>;
  /** 新值落到的位置与键（日志用，不带值） */
  placed: Array<{ path: string; key: string }>;
}

/**
 * 提交的配置拆成文档形态：密钥字段上的非空明文换成引用，值放进 writes。
 * - 顶层与分组里的字段：写进 `base`（该实例改动前的文档）在同一位置引用的键，键被别处共用时一并改到它们；
 *   那里没有引用、或引用的是危险键名（密钥文件读入时不收，写进去下次读不回来）就取新键。
 * - 数组元素里的字段：一律取新键。元素可能被重排、增删，按下标找到的可能是别的元素的键。
 * 新键是 `<实例 id>.<字段路径>`（数组元素的路径不带下标），`taken` 认为被占用时依次加 `-2`、`-3`。
 * 同一轮里一个键只收一个值：这一次拆分里、或 `earlier`（同一轮里先拆的实例写下的键值）里已经有别处往 `base` 引用的
 * 那个键写了不同的值时，这一处另取新键，不让后写的盖掉先写的。
 */
export function splitSecrets(
  schema: ConfigSchema | undefined,
  instanceId: string,
  submitted: Record<string, unknown>,
  base: Record<string, unknown>,
  taken: (key: string) => boolean,
  earlier: ReadonlyMap<string, unknown> = new Map(),
): SplitSecrets {
  const writes = new Map<string, unknown>();
  const placed: SplitSecrets['placed'] = [];
  const doc = mapSecretFields(schema, submitted, (value, at) => {
    if (!isSecretValue(value)) return value;
    const held = at.inArray ? undefined : refAt(base, at.keys);
    const clash =
      held !== undefined && [writes, earlier].some(w => w.has(held) && !sameConfigValue(w.get(held), value));
    const key =
      held === undefined || clash ? freshKey(`${instanceId}.${at.path}`, k => taken(k) || writes.has(k)) : held;
    writes.set(key, value);
    placed.push({ path: at.path, key });
    return { $secret: key };
  });
  return { doc, writes, placed };
}

export const isMapping = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * 配置文件上的内容变成 `file` 之后拆密钥的底（见 {@link splitSecrets} 的 `base`）：照 `file`，其中 `base`（变之前的底）是
 * 引用、`file` 是非空明文的位置留着 `base` 的引用。那处明文移进密钥存储、文件上换回引用之前（同步的落盘没写成时一直留着），
 * 文件再怎么变，它要写进的都是改成明文之前引用的键。换成别的引用、清空、删掉与新加的位置照 `file`；只进映射、不进数组：
 * 数组元素里的密钥一律取新键，用不到底
 */
export function carrySecretRefs(base: unknown, file: unknown): unknown {
  if (isSecretRef(base) && isSecretValue(file)) return base;
  if (!isMapping(base) || !isMapping(file)) return file;
  return Object.fromEntries(Object.entries(file).map(([key, value]) => [key, carrySecretRefs(base[key], value)]));
}

export interface ResolvedSecrets {
  config: Record<string, unknown>;
  /** 引用的键不在密钥存储里，或在、值是空的：引用原样留在 config 里，插件的 parseConfig 会拒绝激活 */
  dangling: Array<{ path: string; key: string }>;
}

/**
 * 文档形态解析成运行态：密钥字段上的引用换成密钥存储里的值。键不在存储里时不回落任何东西，引用原样留着，
 * 让插件激活失败、点名键名（回落默认值会悄悄连上别的东西，例如默认的本机数据库）。键在、值却是 isSecretValue 不认的
 * 空值（手改密钥存储清空或写成 `''`，宿主自己不这样写）同样处理：把空值交出去的话，插件的 parseConfig 会当成没填、取默认值。
 */
export function resolveSecrets(
  schema: ConfigSchema | undefined,
  doc: Record<string, unknown>,
  lookup: (key: string) => { value: unknown } | undefined,
): ResolvedSecrets {
  const dangling: ResolvedSecrets['dangling'] = [];
  const config = mapSecretFields(schema, doc, (value, at) => {
    if (!isSecretRef(value)) return value;
    const hit = lookup(value.$secret);
    if (hit && isSecretValue(hit.value)) return hit.value;
    dangling.push({ path: at.path, key: value.$secret });
    return value;
  });
  return { config, dangling };
}

/** 悬空引用的说明：点名实例、字段与键，不涉及值；`store` 是密钥存储的称呼。写进日志，取原文 */
export function describeDangling(
  instanceId: string,
  dangling: ResolvedSecrets['dangling'],
  store: string | TextRef,
): TextRef {
  return t('dangling', { instance: instanceId, store, items: secretPlaces(dangling) });
}

/** 引用所在的字段与键，一处一项：悬空引用的说明与拒收提交的报错共用 */
export function secretPlaces(places: ResolvedSecrets['dangling']): TextRef[] {
  return places.map(({ path, key }) => t('secretAt', { path, key }));
}

/**
 * 按逐层的键（SecretPosition 的 keys）取顶层或分组里那个位置上的、可以往里写的引用键：危险键名不算。
 * 不按 path 切点号：字段名本身带点时会切错层
 */
function refAt(config: Record<string, unknown>, keys: readonly string[]): string | undefined {
  let value: unknown = config;
  for (const key of keys) {
    if (!isMapping(value)) return undefined;
    value = Object.hasOwn(value, key) ? value[key] : undefined;
  }
  return isSecretRef(value) && !isUnsafeConfigKey(value.$secret) ? value.$secret : undefined;
}

function freshKey(base: string, taken: (key: string) => boolean): string {
  if (!taken(base)) return base;
  for (let n = 2; ; n++) {
    const key = `${base}-${n}`;
    if (!taken(key)) return key;
  }
}
