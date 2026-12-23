#!/usr/bin/env node
// ============================================================
// create-aalis — 在新目录脚手架一个可运行的独立 Aalis 项目（纯 npm）
//
//   npm create aalis@latest my-bot                → 交互：对话模型、接入平台、要不要长期语义记忆
//   npm create aalis@latest my-bot -- --advanced  → 另问模板档、记忆后端、embedding 与向量库
//   npm create aalis@latest my-bot -- --yes       → 非交互：上面几问全取默认
//   npm create aalis@latest my-bot -- --tier minimal --no-install
//   npm create aalis@latest my-bot -- --yes --lang zh-CN,en → 指定 Aalis 的语言列表（安装界面也按它显示）
//   npm create aalis@latest my-bot -- --yes --channel beta → 模板与各包装 beta、rc 与正式版里最新的（不给时装各自 latest 标签上的）
//   npm create aalis@latest my-bot -- --yes --webui-host 0.0.0.0 → WebUI 监听这个地址、启动时不打开浏览器（服务器与容器用）
//
// 装哪些插件、有哪些选项、生成哪些文件都在模板包 @aalis/template 里，它随框架发版。脚手架问完项目名后从源上下载它，照它提问、
// 写出项目，再 npm install，失败时按 npm 的报错写明是哪一类、怎么修。本包不写任何插件的包名（用例守着）。
//
// 本机有 Ollama（认 OLLAMA_HOST）时对话模型默认用它，零 key 可用。
// 终端里的文字取自本包与模板包的字典（中文、英文），按系统语言或 --lang 显示；生成的文件按安装界面的语言写。
// ============================================================

import { spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { arch, argv, cwd, env, exit, platform, stderr, stdin, stdout, version } from 'node:process';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  isTextError,
  matchLanguage,
  normalizeLanguages,
  resolveText,
  selfName,
  TextError,
  type TextRef,
  textLines,
  textOf,
} from '@aalis/schema-i18n';
import type { Option, Picks, Plan, Template, UiLanguage } from '@aalis/template';
import { compareVersions, versionMaturity } from '@aalis/util-dep-spec';
import { t } from './texts.js';

/** 终端里显示的文字：字典里的句子按显示语言渲染，品牌名、包名与命令这类原样 */
type Shown = string | TextRef;

/** 按显示语言取字符串 */
function shown(text: Shown, language: UiLanguage): string {
  return typeof text === 'string' ? text : resolveText(text, [language]);
}

// ── 语言 ──────────────────────────────────────────────────

/** 安装界面的语言：本包字典有的语言（原文与译文） */
const UI_LANGUAGES = ['zh-CN', 'en'] as const satisfies readonly UiLanguage[];

/**
 * 识别系统语言：Node 的 Intl 默认 locale（跟 LANG），规范化；认不出（und）时按 en-US。
 * 建项目时取一次：安装界面的语言、默认的语言列表与找语言包都按它
 */
export function systemLanguage(): string {
  const [tag] = normalizeLanguages([Intl.DateTimeFormat().resolvedOptions().locale]);
  return tag === undefined || tag.split('-')[0] === 'und' ? 'en-US' : tag;
}

/** --lang 的值：逗号分隔的语言列表，每项是认得的语言标签，规范化、去重；不合法时写明是哪一项 */
export function parseLanguages(raw: string): { ok: true; languages: string[] } | { ok: false; error: TextRef } {
  const languages: string[] = [];
  for (const item of raw.split(',').map(part => part.trim())) {
    const [tag] = normalizeLanguages([item]);
    if (tag === undefined) return { ok: false, error: t('badLanguage', { item }) };
    if (!languages.includes(tag)) languages.push(tag);
  }
  return { ok: true, languages };
}

/** 安装界面的语言：语言列表里第一个本包字典有的语言，都没有时按系统语言，再没有时为英文 */
export function uiLanguage(system: string, languages: readonly string[] = []): UiLanguage {
  const at = matchLanguage([...languages, system], UI_LANGUAGES);
  return at === undefined ? 'en' : UI_LANGUAGES[at];
}

/**
 * 逐项提问：对话模型、接入平台、要不要语义记忆（standard 档）；advanced 另问记忆后端、embedding 与向量库。只问装哪些插件，
 * 密钥、地址这类设置在 WebUI 或配置文件里填。没有 LanceDB 预编译件的平台不列它
 */
export async function askPicks(
  p: Prompter,
  template: Template,
  o: { tier: 'minimal' | 'standard'; advanced: boolean; ollama: boolean; lancedb: boolean },
): Promise<Picks> {
  const { chat, platforms, memory, semantic } = template.defaultPicks(o.tier, o.ollama);
  const picks: Picks = {
    chat: (await p.choose(t('chatTitle'), template.chatModels, chat)).name,
    platforms: await p.chooseMany(t('platformsTitle'), template.platforms, platforms),
    memory: o.advanced ? (await p.choose(t('memoryTitle'), template.memoryBackends, memory)).name : memory,
  };
  if (o.tier === 'standard' && (await p.confirm(t('semanticQuestion'), semantic !== undefined))) {
    picks.semantic = semantic ?? template.semanticFor(picks.chat);
    if (o.advanced) {
      const { embeddings, vectorstores, lancedb } = template;
      const stores = vectorstores.filter(v => o.lancedb || v.name !== lancedb);
      picks.semantic.embedding = (await p.choose(t('embeddingTitle'), embeddings, picks.semantic.embedding)).name;
      picks.semantic.vectorstore = (await p.choose(t('vectorstoreTitle'), stores, picks.semantic.vectorstore)).name;
    }
  }
  return picks;
}

// ── Ollama ──────────────────────────────────────────────

/** 没设 OLLAMA_HOST 时探的地址 */
const OLLAMA_DEFAULT = 'http://127.0.0.1:11434';

/**
 * OLLAMA_HOST（Ollama 自己的地址变量）→ 完整地址；没设返回 undefined，协议不是 http、https 或拼不成地址时抛错写明怎么改。
 * 解析照 Ollama 的：两端的空白与引号去掉；不写协议按 http、默认端口 11434（只写 `ollama.com` 的是 https 的 ollama.com:443），
 * 写了小写的 http:// 或 https:// 的默认端口是 80、443（大写的协议名照样认，默认端口仍是 11434）；第一个 `/` 之前是主机与
 * 端口，之后是路径；主机与端口拆不开时整串是主机（去掉两端方括号后是 IP 的按 IP）、用默认端口；主机为空的连本机；端口不是
 * 0 至 65535 的整数时用默认端口。
 */
export function ollamaHost(raw: string | undefined): string | undefined {
  const value = raw
    ?.trim()
    .replace(/^["']+|["']+$/g, '')
    .trim();
  if (!value) return undefined;
  const cut = value.indexOf('://');
  let scheme = 'http';
  let rest = value;
  let defaultPort = '11434';
  if (cut >= 0) {
    scheme = value.slice(0, cut);
    rest = value.slice(cut + 3);
    if (scheme === 'http') defaultPort = '80';
    if (scheme === 'https') defaultPort = '443';
  } else if (value === 'ollama.com') {
    scheme = 'https';
    rest = 'ollama.com:443';
  }
  const slash = rest.indexOf('/');
  const hostport = slash < 0 ? rest : rest.slice(0, slash);
  // 拆主机与端口：最后一个冒号之后是端口；主机带方括号时括号里可以有冒号，不带时不能有；别处不能有方括号
  const split = /^(?:\[([^[\]]*)\]|([^:[\]]*)):([^:[\]]*)$/.exec(hostport);
  const bare = hostport.replace(/^[[\]]+|[[\]]+$/g, '');
  const host = (split ? (split[1] ?? split[2]) : isIP(bare) ? bare : hostport) || '127.0.0.1';
  const port = split?.[3] ?? '';
  const valid = /^[+-]?\d+$/.test(port) && Number(port) >= 0 && Number(port) <= 65535;
  const url = URL.parse(
    `${scheme}://${host.includes(':') ? `[${host}]` : host}:${valid ? port : defaultPort}${slash < 0 ? '' : rest.slice(slash)}`,
  );
  if (!url || !/^https?$/i.test(scheme)) throw new TextError(t('badOllamaHost', { value }));
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

function requestSignal(ms: number, cancel?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  return cancel ? AbortSignal.any([timeout, cancel]) : timeout;
}

interface OllamaProbe {
  base: string;
  /** 已拉的模型名，如 qwen3:8b */
  models: string[];
  /** 其中有对话模型 */
  chat: boolean;
}

/**
 * 探一下 Ollama：请求 /api/tags，1 秒拿不到像样的回应就当没有；同一个 1 秒里再逐个查 /api/show 报的能力。有没有对话模型与
 * Ollama 对话模型插件同一判据：能力里没有 completion 的（嵌入模型）不算，查不到能力的照对话模型算
 */
export async function probeOllama(base: string, cancel?: AbortSignal): Promise<OllamaProbe | null> {
  const signal = requestSignal(1000, cancel);
  try {
    const r = await fetch(`${base}/api/tags`, { signal });
    if (!r.ok) return null;
    const body = (await r.json()) as { models?: unknown };
    if (!Array.isArray(body.models)) return null;
    const models = body.models.map(m => (m as { name?: unknown }).name).filter(n => typeof n === 'string');
    const capabilities = await Promise.all(models.map(model => ollamaCapabilities(base, model, signal)));
    return { base, models, chat: capabilities.some(caps => !caps?.length || caps.includes('completion')) };
  } catch {
    return null;
  }
}

/** 一个模型在 /api/show 里报的能力；查不到时为 undefined */
async function ollamaCapabilities(base: string, model: string, signal: AbortSignal): Promise<unknown[] | undefined> {
  try {
    const r = await fetch(`${base}/api/show`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model }),
      signal,
    });
    if (!r.ok) return undefined;
    const body = (await r.json()) as { capabilities?: unknown };
    return Array.isArray(body.capabilities) ? body.capabilities : undefined;
  } catch {
    return undefined;
  }
}

// ── live 插件目录（full 档枚举） ────────────
//
// 搜索走官方源（keyword:aalis-plugin，同市场页约定）；npm 镜像（淘宝等）多不支持
// search API，故这里固定官方源、可 --registry 覆盖。生成项目的 npm install 仍用
// 用户自己的 npm 配置（与此解耦）。离线/失败回退到模板的离线表。
const DEFAULT_REGISTRY = 'https://registry.npmjs.org';
const registryBase = (registry: string) => registry.replace(/\/+$/, '') || DEFAULT_REGISTRY;
const AALIS_KEYWORD = 'aalis-plugin';

/** 检索结果里的一个包 */
interface Found {
  package: { name: string; keywords?: string[] };
}

function namesWithKeyword(objects: Found[], keyword: string): string[] {
  return objects.filter(o => o.package.keywords?.includes(keyword)).map(o => o.package.name);
}

// ── 输入校验（纯函数，便于单测；交互层在出错时重问而非静默吞）──────────

/**
 * 解析「序号选择」输入：兼容逗号或空格分隔（"1,2" / "1, 2" / "1 2" 等价）。
 * 严格校验——任何非纯数字 token、越界、重复、或 exclusive 多选都返回 ok:false + 可读错误，
 * 由调用方重问；不做 parseInt 宽容 + filter 静默丢弃坏输入。
 * 空串视为 ok:[]（「空=默认/不选」的语义由调用方决定）。
 */
export function parseIndexSelection(
  raw: string,
  count: number,
  mode: 'multi' | 'exclusive',
): { ok: true; indices: number[] } | { ok: false; error: TextRef } {
  const tokens = raw.match(/[^\s,]+/g) ?? (raw.trim() ? [raw] : []);
  const indices: number[] = [];
  for (const token of tokens) {
    if (!/^\d+$/.test(token)) return { ok: false, error: t('badToken', { token }) };
    const n = Number.parseInt(token, 10);
    if (n < 1 || n > count) return { ok: false, error: t('outOfRange', { n, count }) };
    if (indices.includes(n)) return { ok: false, error: t('duplicate', { n }) };
    indices.push(n);
  }
  if (mode === 'exclusive' && indices.length > 1) return { ok: false, error: t('singleChoice') };
  return { ok: true, indices };
}

/** 解析 yes/no 输入：空=默认；y/yes/true/1=真；n/no/false/0=假；其余=null（调用方重问）。与 create-aalis-plugin 的一致 */
export function parseYesNo(ans: string, def: boolean): boolean | null {
  const a = ans.trim().toLowerCase();
  if (a === '') return def;
  if (['y', 'yes', 'true', '1'].includes(a)) return true;
  if (['n', 'no', 'false', '0'].includes(a)) return false;
  return null;
}

type ValidationResult = { ok: true } | { ok: false; error: TextRef };

/**
 * 校验是否为合法 npm 包名（生成项目/插件的 package.json `name`）。覆盖 npm 核心规则的常见子集：
 * 全小写、≤214 字符、无空格、不以 . 或 _ 开头、仅 url-safe 字符、可选 @scope/ 前缀。
 * 只用宽松正则（放行 MyBot / 全点名等）或只查非空不够，会生成无法 install/publish 的名字。
 */
export function validateNpmName(name: string): ValidationResult {
  if (!name) return { ok: false, error: t('nameEmpty') };
  if (name.length > 214) return { ok: false, error: t('nameTooLong') };
  if (/\s/.test(name)) return { ok: false, error: t('nameSpace') };
  if (name !== name.toLowerCase()) return { ok: false, error: t('nameUppercase') };
  if (name === 'node_modules' || name === 'favicon.ico') return { ok: false, error: t('reservedName') };
  let pkg = name;
  if (name.startsWith('@')) {
    const m = name.match(/^@([^/]+)\/(.+)$/);
    if (!m) return { ok: false, error: t('scopeFormat') };
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(m[1])) return { ok: false, error: t('scopeInvalid', { scope: m[1] }) };
    pkg = m[2];
  }
  if (/^[._]/.test(pkg)) return { ok: false, error: t('nameLeadingDot') };
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(pkg)) return { ok: false, error: t('nameChars') };
  return { ok: true };
}

const DOCS = 'https://aalis.acenyan.com';

/** 脚手架自己要的最低 Node 版本，同 package.json 的 engines */
const MIN_NODE = '24.15.0';

/** 当前 Node（`process.version`，如 v24.15.0）够不够 need；不够时写明需要的版本、当前版本与文档站升级一节的地址。 */
export function checkNodeVersion(current: string, need = MIN_NODE): ValidationResult {
  if (compareVersions(current.slice(1), need)! >= 0) return { ok: true };
  return {
    ok: false,
    error: textLines([
      t('nodeTooOld', { need, current }),
      t('upgradeNode', { url: `${DOCS}/guide/first-run#upgrade-node` }),
    ]),
  };
}

// ── 终端提问 ──────────────────────────────────────────────

/** 终端提问：坏输入说明原因后重问，不静默接受。提问、选项与提示按 language 显示 */
export interface Prompter {
  /** 从第一问持续到答案收齐，包含问题之间的检索 */
  readonly signal?: AbortSignal;
  /** 显示语言：选完安装界面的语言后改成那一种 */
  language: UiLanguage;
  text(question: Shown, def: string, validate: (value: string) => ValidationResult): Promise<string>;
  /** 单选：回车取 def */
  choose<T extends Option>(title: Shown, options: readonly T[], def: string): Promise<T>;
  /** 多选，返回所选的 name：回车取 defs */
  chooseMany(title: Shown, options: readonly Option[], defs: readonly string[]): Promise<string[]>;
  /** 排序，返回全部 name：输入的序号排在前面，没输入的照原顺序接在后面（只排序不删除）；回车照原顺序 */
  order(title: Shown, options: readonly Option[]): Promise<string[]>;
  confirm(question: Shown, def: boolean): Promise<boolean>;
  close(): void;
}

export function createPrompter(
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
  language: UiLanguage,
): Prompter {
  // 按终端模式读键（交互只在 stdin 是终端时进来）：输出被重定向时 Ctrl+C 也由提问收下，见 main 的已取消
  const rl = createInterface({ input, output, terminal: true });
  const controller = new AbortController();
  const { signal } = controller;
  rl.on('SIGINT', () => controller.abort());
  const show = (text: Shown) => shown(text, prompter.language);
  const say = (line: Shown) => output.write(`${show(line)}\n`);
  const ask = async (question: Shown) => {
    const answer = await rl.question(show(question), { signal });
    // 回车和 Ctrl+C 可以在同一批输入里到达
    signal.throwIfAborted();
    return answer.trim();
  };
  const warn = (error: TextRef) => say(t('warning', { error }));

  /** 列出选项，按序号读一组；坏输入说明原因后重问 */
  async function pick<T extends Option>(
    title: Shown,
    options: readonly T[],
    mode: 'multi' | 'exclusive',
    prompt: Shown,
  ): Promise<T[] | undefined> {
    say(`\n${show(t('optionsTitle', { title }))}`);
    for (const [i, o] of options.entries()) say(`  ${i + 1}. ${show(o.label)}`);
    while (true) {
      const raw = await ask(prompt);
      if (raw === '') return undefined;
      const r = parseIndexSelection(raw, options.length, mode);
      if (r.ok) return r.indices.map(i => options[i - 1]);
      warn(r.error);
    }
  }

  async function select<T extends Option>(
    title: Shown,
    options: readonly T[],
    mode: 'multi' | 'exclusive',
    defs: readonly string[],
  ): Promise<T[]> {
    const defaults = options.filter(o => defs.includes(o.name));
    const shownDefaults = defaults.map(o => options.indexOf(o) + 1).join(',');
    const prompt = t(mode === 'exclusive' ? 'chooseOne' : 'chooseMany', { shown: shownDefaults });
    return (await pick(title, options, mode, prompt)) ?? defaults;
  }

  const prompter: Prompter = {
    signal,
    language,
    async text(question, def, validate) {
      while (true) {
        const value = (await ask(`${show(question)} (${def}): `)) || def;
        const r = validate(value);
        if (r.ok) return value;
        warn(r.error);
      }
    },
    choose: async (title, options, def) => (await select(title, options, 'exclusive', [def]))[0],
    chooseMany: async (title, options, defs) => (await select(title, options, 'multi', defs)).map(o => o.name),
    async order(title, options) {
      const first = (await pick(title, options, 'multi', t('orderPrompt'))) ?? [];
      return [...first, ...options.filter(o => !first.includes(o))].map(o => o.name);
    },
    async confirm(question, def) {
      while (true) {
        const r = parseYesNo(await ask(`${show(question)} (${def ? 'Y/n' : 'y/N'}): `), def);
        if (r !== null) return r;
        warn(t('yesOrNo'));
      }
    },
    close: () => rl.close(),
  };
  return prompter;
}

// ── 版本 ──────────────────────────────────────────────────

/** 按关键词检索源上的包；失败返回 null */
async function search(registry: string, keyword: string, cancel?: AbortSignal): Promise<Found[] | null> {
  try {
    const base = registryBase(registry);
    const size = 100;
    const url = `${base}/-/v1/search?text=${encodeURIComponent(`keywords:${keyword}`)}&size=${size}`;
    const signal = requestSignal(8000, cancel);
    const found = new Map<string, Found>();
    let offset = 0;
    let total: number | undefined;
    for (;;) {
      const before = found.size;
      const r = await fetch(`${url}&from=${offset}`, { signal });
      if (!r.ok) return null;
      const page = (await r.json()) as { objects?: unknown; total?: number } | null;
      if (!Array.isArray(page?.objects)) return null;
      for (const entry of page.objects) {
        const pkg = entry?.package;
        if (typeof pkg?.name !== 'string' || !validateNpmName(pkg.name).ok) return null;
        if (
          pkg.keywords !== undefined &&
          (!Array.isArray(pkg.keywords) || !pkg.keywords.every((word: unknown) => typeof word === 'string'))
        )
          return null;
        found.set(pkg.name, entry);
      }
      if (page.total !== undefined) {
        if (!Number.isSafeInteger(page.total) || page.total < found.size) return null;
        total = page.total;
      }
      // 页间可能重叠：按原始条数翻页，按不同包名计数。没给总数时以不足一页为末页。
      if (total === undefined ? page.objects.length < size : found.size === total) return [...found.values()];
      if (found.size === before) return null;
      offset += page.objects.length;
    }
  } catch {
    return null;
  }
}

/** 实时查 npm 的 aalis-plugin 目录，交回带这个关键词的包名；失败返回 null（调用方回退静态表）。 */
async function fetchCatalog(registry: string, cancel?: AbortSignal): Promise<string[] | null> {
  const objects = await search(registry, AALIS_KEYWORD, cancel);
  return objects && namesWithKeyword(objects, AALIS_KEYWORD);
}

/**
 * 按语言找语言包：关键词 aalis-lang-<小写标签>，先按完整标签、再按基础语言（ja-JP 先找 aalis-lang-ja-jp，再找 aalis-lang-ja），
 * 只收确实带这个关键词的包。回找到的包名与关键词对应的语言，没找到时包名为空；检索失败回 null
 */
async function findLanguagePacks(
  registry: string,
  tag: string,
  cancel?: AbortSignal,
): Promise<{ language: string; names: string[] } | null> {
  const base = new Intl.Locale(tag).language;
  for (const language of tag === base ? [tag] : [tag, base]) {
    const keyword = `aalis-lang-${language.toLowerCase()}`;
    const found = await search(registry, keyword, cancel);
    if (!found) return null;
    const names = namesWithKeyword(found, keyword);
    if (names.length > 0) return { language, names };
  }
  return { language: tag, names: [] };
}

/** 没找到语言包时的提示：检索失败写连不上；源是官方源时只说没有，别的源另提示它可能不支持检索 */
export function packSearchMiss(registry: string, failed: boolean, language: { name: string; tag: string }): TextRef {
  if (failed) return t('packSearchFailed', { registry, ...language });
  const official = registryBase(registry) === DEFAULT_REGISTRY;
  return t(official ? 'packSearchEmpty' : 'packSearchEmptyMirror', { registry, ...language });
}

/**
 * 源上的版本号写法：主.次.修订，可带 `-` 加点分的预发布号（如 0.24.0-beta.2）。npm 发布时把版本号规整成这样（去掉构建号），
 * 别的写法（带构建号、前缀 v、范围）不认
 */
const VERSION = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

/**
 * 查 {registry}/{pkg}/{tag}，即这个标签指向的版本；源上没有这个标签（回 404）时返回 null。查询本身失败时抛错：连不上、超时、
 * 回别的非 2xx，或回的内容不合格式（不是 JSON、版本号认不出写法，见 VERSION）
 */
async function fetchTagVersion(
  registry: string,
  pkg: string,
  tag: string,
  cancel?: AbortSignal,
): Promise<string | null> {
  const base = registryBase(registry);
  const r = await fetch(`${base}/${pkg}/${tag}`, { signal: requestSignal(8000, cancel) });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const j = (await r.json()) as { version?: unknown };
  if (typeof j.version !== 'string' || j.version.length > 256) throw new Error('no version string');
  const match = VERSION.exec(j.version);
  if (
    !match ||
    [match[1], match[2], match[3], ...(match[4]?.split('.') ?? [])].some(
      part => /^\d+$/.test(part) && (/^0\d/.test(part) || !Number.isSafeInteger(Number(part))),
    )
  )
    throw new Error(`unrecognized version ${j.version}`);
  return j.version;
}

/** `--channel` 的取值，从成熟的排起：预发布的成熟度是 alpha < beta < rc，都低于正式版 */
const CHANNELS = ['rc', 'beta', 'alpha'] as const;
type Channel = (typeof CHANNELS)[number];

/** `--channel` 的值，与 `--tier` 一样不分大小写：没给时为 undefined，认不出时抛出写明可选值的错误 */
export function parseChannel(value: string | undefined): Channel | undefined {
  if (value === undefined) return undefined;
  const channel = CHANNELS.find(name => name === value.toLowerCase());
  if (!channel) throw new TextError(t('unknownChannel', { channel: value }));
  return channel;
}

/**
 * 逐包解析要装的版本范围（写进生成项目的 package.json 的，与模板包自己的）：一律实时查源上的标签（{registry}/{pkg}/<标签>）。
 * 检索结果只用来列出有哪些插件，它带的版本来自搜索索引，发布后可能还是旧的，写进 `^<旧版>` 会把项目锁在旧次版本上。
 * 没给渠道时只查 latest 标签，取它指的那一版：发布者挂在 latest 上的，就是给不选渠道的人装的。给了渠道时另查成熟度不低于它的
 * 那几个标签，在 latest 与这几个标签指的版本里只取成熟度不低于它的（latest 指着更不成熟的版本时也不取），取按 semver 最高的那个；
 * 成熟度按 versionMaturity 判：看预发布号的第一段（不分大小写），正式版最高，第一段不是 rc、beta、alpha 的认不出、不取。
 * 源上没有的标签算没取到。有一个标签查询本身失败（见 fetchTagVersion）的包不按查到的部分选：只查到旧的 rc 标签时写进它，
 * 会把项目锁在旧版本上。都取不到与查询失败的包回退 `'latest'`（npm install 时再取最新）。取到的是正式版时写成 `^<版本>`（0.x
 * caret 锁次版本，每包各取自身最新）；是预发布版时写确切的版本号，npm install 装的就是选中的这一版：caret 在同一主次修订号上
 * 还收预发布号按 ASCII 序不低于它的别的预发布版（`^0.24.0-RC.1` 收 `0.24.0-beta.3`，`^0.24.0-beta.2` 收 `0.24.0-next.5`）。
 */
export async function resolveDepRanges(
  registry: string,
  names: readonly string[],
  channel?: Channel,
  cancel?: AbortSignal,
): Promise<Map<string, string>> {
  const accepted: readonly string[] = channel ? CHANNELS.slice(0, CHANNELS.indexOf(channel) + 1) : [];
  const ripe = (version: string) => {
    const maturity = versionMaturity(version);
    return maturity === 'stable' || accepted.some(tag => tag === maturity);
  };
  const tags = ['latest', ...accepted];
  const ranges = await Promise.all(
    [...new Set(names)].map(async name => {
      // 有一个标签查询失败时当作都没取到，同样回退 latest
      const found = await Promise.all(tags.map(tag => fetchTagVersion(registry, name, tag, cancel))).catch(
        (): (string | null)[] => [],
      );
      const highest = found
        .filter((v): v is string => v !== null && (!channel || ripe(v)))
        .sort((a, b) => compareVersions(a, b)!) // fetchTagVersion 只接受可比较的版本号
        .at(-1);
      if (!highest) return [name, 'latest'] as const;
      return [name, versionMaturity(highest) === 'stable' ? `^${highest}` : highest] as const;
    }),
  );
  return new Map(ranges);
}

// ── npm install ───────────────────────────────────────────

/**
 * npm install 失败的几类原因：按 npm 的报错认，第一行是原因，其余是修法。浏览器下载与原生编译先于网络认：它们的输出里也可能
 * 带网络错误码，但修法不同。project 为在装项目的依赖：装模板包时还没有项目，要在项目目录里跑的修法不写，换源的办法见 templateRetry
 */
const INSTALL_FAILURES: Array<{
  match: RegExp;
  explain(stderr: string, found: RegExpExecArray, project: boolean): TextRef[];
}> = [
  {
    match: /\bENOSPC\b/,
    explain: () => [t('diskReason'), t('diskFix')],
  },
  {
    match: /\bEACCES\b/,
    explain: () => [t('permissionReason'), t('permissionFix'), t('permissionExample')],
  },
  {
    // 只认失败码：别的原因没装成时，npm 收尾的告警里也会有 EPERM
    match: /^npm (?:error|ERR!) code (EPERM|EBUSY)$/m,
    explain: (stderr, [, code]) => {
      const path = /^npm (?:error|ERR!) path (.+)$/m.exec(stderr)?.[1];
      return [t('fileLockedReason', { code, path: path ?? t('someFile') }), t('fileLockedFix')];
    },
  },
  {
    match: /\bEBADPLATFORM\b/,
    explain: stderr => {
      const pkg = /Unsupported platform for (\S+?)@\d/.exec(stderr)?.[1];
      if (!pkg) return [t('platformReasonUnknown'), t('platformFixUnknown')];
      return [t('platformReason', { pkg }), t('platformFix', { pkg })];
    },
  },
  {
    // peer 警告也可能带 ERESOLVE，只有失败码能确认冲突
    match: /^npm (?:error|ERR!) code ERESOLVE$/m,
    explain: () => [t('peerReason'), t('peerFix')],
  },
  {
    match: /Failed to set up (?:chrome|chrome-headless-shell|firefox)\b|node_modules[\\/]puppeteer\s*$/m,
    explain: () => [t('browserReason'), t('browserMirror'), t('browserSkip')],
  },
  {
    match: /^npm (?:error|ERR!) .*(?:gyp ERR!|node-gyp|prebuild-install)/m,
    explain: stderr => {
      // Windows 上作用域与名字之间是反斜杠，npm 的命令不认
      const pkg = /^npm (?:error|ERR!) path .*node_modules[\\/]((?:@[^\\/\s]+[\\/])?[^\\/\s]+)\s*$/m
        .exec(stderr)?.[1]
        .replace('\\', '/');
      if (!pkg) return [t('nativeReasonUnknown'), t('nativeTools'), t('nativeReplaceUnknown')];
      return [t('nativeReason', { pkg }), t('nativeTools'), t('nativeReplace', { pkg })];
    },
  },
  {
    match: /\b(E404|ETARGET)\b/,
    explain: (_stderr, [, code], project) => [t('missingReason', { code }), ...(project ? [t('missingFix')] : [])],
  },
  {
    // FETCH_ERROR 也用在回应不合格式（如回了网页）等源连得上的错上，只认等不到回应的那一种
    match:
      /\b(ENOTFOUND|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|EIDLETIMEOUT|FETCH_ERROR(?=[\s\S]*network timeout at:))\b/,
    explain: (_stderr, [, code], project) => [t('networkReason', { code }), ...(project ? [t('networkFix')] : [])],
  },
];

/**
 * 安装失败时说明原因和修法，认不出的错误指向 npm 的报错。都给出怎么重试，有日志位置时附上。failure 是 npm 的报错、起不来时的错误，
 * 或到了时限时 AbortSignal.timeout 给的 TimeoutError。dir 是装依赖的项目目录，没给时装的是模板包
 */
export function describeInstallFailure(failure: string | Error, dir?: string): TextRef {
  const project = dir !== undefined;
  let explanation: TextRef[] | undefined;
  let log: string | undefined;
  if (typeof failure === 'string') {
    for (const rule of INSTALL_FAILURES) {
      const found = rule.match.exec(failure);
      if (!found) continue;
      explanation = rule.explain(failure, found, project);
      break;
    }
    log = /A complete log of this run can be found in:\s*(.+)/.exec(failure)?.[1];
  } else {
    explanation = [failure.name === 'TimeoutError' ? t('timeoutReason') : t('startFailed', { error: failure.message })];
  }
  const [reason, ...fixes] = explanation ?? [t('unknownReason')];
  return textLines([
    project ? t('installFailed', { reason }) : t('templateFailed', { name: TEMPLATE, reason }),
    ...fixes,
    project ? t('retry', { dir }) : t('templateRetry'),
    ...(log ? [t('npmLog', { log })] : []),
    t('troubleshooting', { url: `${DOCS}/guide/troubleshooting` }),
  ]);
}

/** 失败时留下的 stderr 末尾长度：npm 的报错在最后，前面多是告警 */
const STDERR_TAIL = 32 * 1024;

/**
 * 起 npm 的命令与垫在前面的参数。Windows 上的 npm 是 npm.cmd，只能经 shell 起，要停它时停掉的是 shell、npm 接着跑；所以用当前的
 * Node 跑它的入口脚本：npm create 起本进程时在 npm_execpath 里给了位置，别的办法起的（那里是别的包管理器或没有）取 Node 自带的那份
 */
export function npmCommand(
  on: { platform: string; execPath: string; npmExecPath?: string } = {
    platform,
    execPath: process.execPath,
    npmExecPath: env.npm_execpath,
  },
): [command: string, args: string[]] {
  if (on.platform !== 'win32') return ['npm', []];
  const given = on.npmExecPath;
  const script = given?.endsWith('npm-cli.js') ? given : join(dirname(on.execPath), 'node_modules/npm/bin/npm-cli.js');
  return [on.execPath, [script]];
}

/**
 * 在 dir 里跑一次 npm install，等它退出：成功时为 undefined，失败时是 stderr 末尾一段（据此认原因），起不来时是那个错误。没给 signal
 * 时 npm 的输出照常显示；给了的在提问中途跑，不碰终端，中止时当场停掉它
 */
function runNpmInstall(dir: string, flags: string[] = [], signal?: AbortSignal): Promise<string | Error | undefined> {
  return new Promise(done => {
    const terminal = signal ? 'ignore' : 'inherit';
    const [command, args] = npmCommand();
    // npm 可能是启动器、外壳再起真正的 npm：自成进程组，停的时候整组一起停。Windows 上起的就是 Node 自己，自成一组还会另开窗口
    const group = signal !== undefined && platform !== 'win32';
    const child = spawn(command, [...args, 'install', ...flags], {
      cwd: dir,
      stdio: [terminal, terminal, 'pipe'],
      detached: group,
    });
    // 等着源回应的 npm 收到 SIGTERM 只记下、不退出；给了 signal 的装在用完就删的目录里，不需要它收拾
    const stop = () => {
      try {
        if (group && child.pid) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {
        /* 没起来，或已经退出 */
      }
    };
    signal?.addEventListener('abort', stop);
    let tail = '';
    let error: Error | undefined;
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      if (!signal) stderr.write(chunk);
      tail = (tail + chunk).slice(-STDERR_TAIL);
    });
    child.on('error', err => {
      error = err;
    });
    child.on('close', code => {
      signal?.removeEventListener('abort', stop);
      done(error ?? (code === 0 ? undefined : tail));
    });
  });
}

/** 装项目的依赖 */
export async function npmInstall(dir: string): Promise<TextRef | undefined> {
  const failure = await runNpmInstall(resolve(dir));
  return failure === undefined ? undefined : describeInstallFailure(failure, dir);
}

// ── 模板包 ──────────────────────────────────────────────────

const TEMPLATE = '@aalis/template';
/** 认得的模板格式号 */
const TEMPLATE_FORMAT: Template['format'] = 1;

/**
 * npm 装模板包最多用多久（毫秒）。模板包连它的依赖一共不到 80 KB，用得完只会是源没有回应或网络太慢。npm 的 fetch-timeout 管不到
 * 连接建立不了的情形（握手的包被防火墙丢掉），那时要等系统的 TCP 时限，重试完要好几分钟
 */
const DOWNLOAD_LIMIT = 120_000;

/** 下载模板包时当成取消的信号：Ctrl+C、被停掉、终端关掉 */
const STOP_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

/**
 * 下载模板包：给了渠道的按它挑一版，没给的装 latest；在临时目录里用 npm 装上，导入后就删掉这个目录（失败、取消时也删）。没给
 * registry 时不替 npm 指定源，它照用户自己的配置取。取不到、到了时限、读不进来、格式号不认或当前 Node 不够它要的版本时抛 TextError，
 * 取消时抛 AbortError。say 把进度与提示显示出来
 */
export async function downloadTemplate(
  o: { registry?: string; channel?: Channel },
  say: (text: TextRef) => void,
  cancel?: AbortSignal,
): Promise<Template> {
  say(t('downloading'));
  // 提问时终端按读键模式，Ctrl+C 由提问收下（cancel）；不提问时它是进程信号。收下信号才来得及停 npm、删临时目录；经 npm 起时一次
  // Ctrl+C 会收到两次（终端发一次，npm 再转一次），所以删完才撤下
  const interrupt = new AbortController();
  const onSignal = () => interrupt.abort();
  for (const name of STOP_SIGNALS) process.on(name, onSignal);
  const signal = cancel ? AbortSignal.any([cancel, interrupt.signal]) : interrupt.signal;
  const dir = mkdtempSync(join(tmpdir(), 'create-aalis-'));
  try {
    let range = 'latest';
    if (o.channel) {
      // 查标签不经 npm，只看得到环境变量里的源：npm create 起本进程时把命令行与 .npmrc 里的源写进小写的那个
      const registry = o.registry || env.npm_config_registry || env.NPM_CONFIG_REGISTRY || DEFAULT_REGISTRY;
      range = (await resolveDepRanges(registry, [TEMPLATE], o.channel, signal)).get(TEMPLATE)!;
      signal.throwIfAborted();
      if (range === 'latest') say(t('templateFallback', { name: TEMPLATE, channel: o.channel }));
    }
    // 写成依赖再装：dir 自己有 package.json，npm 不会往上找到别的项目去装，版本范围也不经命令行
    const manifest = join(dir, 'package.json');
    writeFileSync(manifest, JSON.stringify({ private: true, dependencies: { [TEMPLATE]: range } }));
    const flags = [
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      // 用户把 npm 配成静默时它不写报错，就认不出原因
      '--loglevel=error',
      // 缓存里的旧清单先向源核过，latest 才是现在的那一版
      '--prefer-online',
      // npm 缺省隔 10 秒、60 秒各重试一次，断网时一分多钟才报出来
      '--fetch-retry-mintimeout=1000',
      '--fetch-retry-maxtimeout=5000',
      // 源收下请求却不回应时，npm 缺省等 5 分钟才换下一次
      '--fetch-timeout=30000',
      ...(o.registry ? ['--registry', o.registry] : []),
    ];
    const limited = requestSignal(DOWNLOAD_LIMIT, signal);
    const failure = await runNpmInstall(dir, flags, limited);
    signal.throwIfAborted();
    if (failure !== undefined) {
      if (typeof failure === 'string') stderr.write(failure);
      throw new TextError(describeInstallFailure(limited.aborted ? limited.reason : failure));
    }
    let template: Template | undefined;
    try {
      const entry = pathToFileURL(createRequire(manifest).resolve(TEMPLATE)).href;
      ({ default: template } = (await import(entry)) as { default?: Template });
    } catch (err) {
      const [reason] = String(err).split('\n');
      throw new TextError(textLines([t('templateBroken', { name: TEMPLATE, reason }), t('templateRetry')]));
    }
    signal.throwIfAborted();
    if (template?.format !== TEMPLATE_FORMAT) throw new TextError(t('templateFormat'));
    const node = checkNodeVersion(version, template.minNode);
    if (!node.ok) throw new TextError(node.error);
    return template;
  } finally {
    try {
      // Windows 上刚停掉的进程可能还占着文件，删不掉时隔一会儿再试
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    } catch {
      /* 不影响结果：模板已经读进内存，留下的只是系统临时目录里不到 1 MB 的一份，由系统清理 */
    }
    for (const name of STOP_SIGNALS) process.off(name, onSignal);
  }
}

// ── 主流程 ──────────────────────────────────────────────────

function argValue(flag: string): string | undefined {
  // 兼容两种写法：`--tier minimal` 与 `--tier=minimal`。后者若不认，TTY 下会静默掉回交互向导、
  // 非 TTY 下则撞上「检测到非交互式环境」退出——报错指向 TTY，把人往错误方向引。
  // 同一个参数写了多次时取命令行里最后一次，不论哪种写法：预置的参数后面追加的那次才是本次要的
  for (let i = argv.length - 1; i >= 0; i--) {
    if (argv[i] === flag) return argv[i + 1];
    if (argv[i].startsWith(`${flag}=`)) return argv[i].slice(flag.length + 1);
  }
  return undefined;
}

/** 带取值的 flag：紧随其后的一个 token 是它的值，不得再当位置参数。 */
const VALUE_FLAGS = new Set(['--tier', '--registry', '--lang', '--channel', '--webui-host']);
const YES_FLAGS = ['--yes', '-y'];
const SWITCHES = new Set([...YES_FLAGS, '--advanced', '--force', '--no-install']);

/**
 * 取位置参数：跳过已知选项及其取值，遇到未知选项就报错。
 * `--tier full my-bot` 的位置参数只有 `my-bot`——否则 `full` 会被当项目名
 * （生成名为 full 的目录、静默丢弃用户传的名字），而 `--registry <url> my-bot`
 * 会拿 url 去校验包名并报「非法项目名」。
 */
export function positionalArgs(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (SWITCHES.has(arg)) continue;
    if (!arg.startsWith('-')) out.push(arg);
    else {
      const flag = arg.split('=', 1)[0];
      if (!VALUE_FLAGS.has(flag)) throw new TextError(t('unknownOption', { flag }));
      const value = arg === flag ? args[++i] : arg.slice(flag.length + 1);
      if (!value?.trim() || value.startsWith('-')) throw new TextError(t('missingValue', { flag }));
    }
  }
  return out;
}

/** `--webui-host` 的值：IP 地址或主机名照原样，没给时为 undefined，别的（带端口、方括号、协议的）抛出写明写法的错误 */
export function parseWebuiHost(value: string | undefined): string | undefined {
  if (value === undefined || isIP(value) || /^[\p{L}\p{N}._-]+$/u.test(value)) return value;
  throw new TextError(t('badWebuiHost', { host: value }));
}

/**
 * `--registry` 的值：http 或 https 的完整网址照原样，没给时为 undefined，别的抛出写明写法的错误。少写协议的，npm 只告警、改用别的源；
 * 带用户名或口令的，npm 认，fetch 却不收，各包的版本就都查不到。写错又带 @ 的可能写着口令，报错里不写出给的值
 */
export function parseRegistry(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const url = /^https?:\/\/[^/]/i.test(value) ? URL.parse(value) : null;
  if (url && !url.username && !url.password) return value;
  throw new TextError(value.includes('@') ? t('registryCredentials') : t('badRegistry', { registry: value }));
}

function fail(message: string): never {
  console.error(message);
  exit(1);
}

// 非交互终端（管道 / 某些 IDE 终端 / CI）下进交互模式会在 readline 遇 EOF 时静默空退
// （exit 0、无项目、无报错）。提前拦截并给可操作指引，避免「看着像用不了」。
const NON_TTY_GUIDE = textLines([
  '',
  t('nonTty'),
  t('nonTtyYes'),
  t('nonTtyTier'),
  t('nonTtyServer'),
  t('nonTtyKeys'),
  '',
]);

/** 选语言包时不装的那一项 */
const NO_PACK = '';

function checkTargetDir(dir: string, ui: UiLanguage, force?: boolean): void {
  if (!force && existsSync(dir) && readdirSync(dir).length > 0) {
    throw Object.assign(new Error(shown(t('dirNotEmpty', { dir }), ui)), { code: 'EEXIST' });
  }
}

/** 提问得到的答案 */
interface Answers {
  template: Template;
  force?: boolean;
  projectName: string;
  plan: Plan;
  /** 要装的插件：档与所选，加上一起装的语言包 */
  enabled: Set<string>;
  /** Ollama 的探测结果：minimal 与 standard 档探过，其余档为 null */
  probe: OllamaProbe | null;
  /** 安装界面的语言：终端与生成的文件按它写 */
  ui: UiLanguage;
  /** WebUI 服务的监听地址：给了 --webui-host 时才有 */
  webuiHost?: string;
  /** Aalis 的语言列表；这批插件里没有按读者语言显示的那个（template.i18n）时没有 */
  languages?: string[];
}

/**
 * 逐项定下装什么：安装界面的语言（没给 --lang 时第一问）、项目名，下载模板包后照它问档与各档的所选；这批插件里有按读者语言显示的
 * 那个时，没给 --lang 而系统语言没有插件提供的，交互模式去源上找语言包、非交互只提示，最后排语言列表（给了 --lang 时照它写）。没有
 * 终端提问时一律取默认
 */
export async function collect(
  prompter: Prompter | undefined,
  o: {
    name?: string;
    /** --tier 的值，不分大小写 */
    tier?: string;
    advanced: boolean;
    force: boolean;
    host?: string;
    /** 识别到的系统语言（systemLanguage） */
    system: string;
    /** --lang 给的语言列表 */
    languages?: readonly string[];
    registry: string;
    /** --webui-host 的值 */
    webuiHost?: string;
    loadTemplate: (say: (text: TextRef) => void, cancel?: AbortSignal) => Promise<Template>;
  },
): Promise<Answers> {
  const signal = prompter?.signal;
  let ui = uiLanguage(o.system, o.languages);
  const show = (text: Shown) => shown(text, ui);
  console.log(`\n${show(t('header'))}\n`);
  if (prompter && !o.languages) {
    const options = UI_LANGUAGES.map(tag => ({ name: tag, label: selfName(tag) }));
    ui = (await prompter.choose(t('uiLanguageTitle'), options, ui)).name;
    prompter.language = ui;
  }
  const projectName =
    o.name ?? (prompter ? await prompter.text(t('projectName'), 'my-aalis-bot', validateNpmName) : 'my-aalis-bot');
  checkTargetDir(resolve(cwd(), projectName), ui, o.force);
  const template = await o.loadTemplate(text => console.log(show(text)), signal);
  const { tiers } = template;
  let tier = template.defaultTier;
  if (o.tier !== undefined) {
    const given = tiers.find(({ name }) => name === o.tier?.toLowerCase());
    if (!given)
      throw new TextError(t('unknownTier', { tier: o.tier, tiers: tiers.map(({ name }) => name).join(' / ') }));
    tier = given.name;
  }
  if (prompter && !o.advanced) console.log(show(t('advancedHint')));
  if (prompter && o.advanced) tier = (await prompter.choose(t('tierTitle'), tiers, tier)).name;
  const lancedb = template.lancedbSupported(platform, arch);

  let plan: Plan = { tier: 'bare' };
  let probe: OllamaProbe | null = null;
  if (tier === 'full') {
    // 插件目录：只有 full 档用它枚举全部官方插件，其余各档的插件是固定的
    const found = await fetchCatalog(o.registry, signal);
    signal?.throwIfAborted();
    const official = found && template.officialPlugins(found);
    if (!official) console.warn(show(t('catalogOffline')));
    // 镜像源多不支持检索，却照样回 200 与空结果：不提示的话 full 档会悄悄少装
    else if (official.length === 0) console.warn(show(t('catalogEmpty', { registry: o.registry })));
    plan = { tier, catalog: official };
  } else if (tier !== 'bare') {
    probe = await probeOllama(o.host ?? OLLAMA_DEFAULT, signal);
    signal?.throwIfAborted();
    if (probe) console.log(show(t(probe.chat ? 'ollamaFound' : 'ollamaFoundNoChat', { base: probe.base })));
    const ollama = probe !== null;
    const picks = prompter
      ? await askPicks(prompter, template, { tier, advanced: o.advanced, ollama, lancedb })
      : template.defaultPicks(tier, ollama);
    plan = { tier, picks };
  }
  const enabled = template.pluginSet(plan, lancedb);
  if (o.webuiHost !== undefined && !enabled.has(template.webui)) throw new TextError(t('noWebui'));
  const answers = { template, projectName, plan, enabled, probe, ui, webuiHost: o.webuiHost, force: o.force };
  if (!enabled.has(template.i18n)) return answers;

  // 没给 --lang、系统语言又没有插件提供时：交互模式按关键词找语言包，问是否一起装；非交互不检索，只提示
  if (o.languages) return { ...answers, languages: [...o.languages] };
  const provided = [...template.languages];
  let at = matchLanguage([o.system], provided);
  const language = { name: selfName(o.system), tag: o.system };
  if (at === undefined) {
    if (prompter) {
      const found = await findLanguagePacks(o.registry, o.system, signal);
      signal?.throwIfAborted();
      if (!found || found.names.length === 0) {
        console.warn(show(packSearchMiss(o.registry, !found, language)));
      } else {
        const options = [...found.names.map(name => ({ name, label: name })), { name: NO_PACK, label: t('packSkip') }];
        const pack = (await prompter.choose(t('packTitle', language), options, NO_PACK)).name;
        if (pack !== NO_PACK) {
          enabled.add(pack);
          provided.push(found.language);
          at = matchLanguage([o.system], provided);
        }
      }
    }
    if (at === undefined) console.warn(show(t('languageUnprovided', language)));
  }
  // 默认的语言列表：系统语言有插件提供时排第一（写成提供它的那种，如 zh-TW 写 zh-CN），其后是安装界面的语言与其余
  const defaults = [...new Set([...(at === undefined ? [] : [provided[at]]), ui, ...provided])];
  const languages = prompter ? await orderLanguages(prompter, defaults) : defaults;
  return { ...answers, languages };
}

/** 排语言列表：列出各语言的自称，排好后显示整条链再确认，不确认就重排 */
async function orderLanguages(p: Prompter, defaults: readonly string[]): Promise<string[]> {
  const options = defaults.map(tag => ({ name: tag, label: selfName(tag) }));
  while (true) {
    const order = await p.order(t('languagesTitle'), options);
    if (await p.confirm(t('languageChain', { chain: order.map(tag => selfName(tag)).join(' → ') }), true)) return order;
  }
}

/**
 * 写出项目：模板渲染的全部文件，照它给的先后。生成物的语言只取 answers.ui（第一问选的安装界面语言），不看识别到的系统语言。按依赖的
 * 次序交回版本写成 latest 的包（都取不到或查询失败的，见 resolveDepRanges）
 */
export async function writeProject(
  answers: Answers,
  o: { dir: string; registry: string; host?: string; channel?: Channel },
): Promise<string[]> {
  const { template, projectName, enabled, ui, languages, webuiHost, force } = answers;
  const versions = await resolveDepRanges(o.registry, template.dependencyNames(enabled), o.channel);
  checkTargetDir(o.dir, ui, force);
  mkdirSync(o.dir, { recursive: true });
  for (const { path, text, mode } of template.render({
    projectName,
    versions,
    enabled,
    ui,
    languages,
    ollama: o.host,
    webuiHost,
  })) {
    const file = resolve(o.dir, path);
    const parent = dirname(file);
    if (parent !== o.dir) {
      // 给了权限的文件，所在的子目录跟着收紧：读得到它的人才进得去。mode 只对新建的生效，已有的另外改
      const dirMode = mode === undefined ? undefined : mode | ((mode & 0o444) >> 2);
      mkdirSync(parent, { recursive: true, mode: dirMode });
      if (dirMode !== undefined) chmodSync(parent, dirMode);
    }
    writeFileSync(file, text, { flag: force ? 'w' : 'wx', mode });
    if (mode !== undefined) chmodSync(file, mode);
  }
  return [...versions].filter(([, range]) => range === 'latest').map(([name]) => name);
}

async function main(): Promise<void> {
  const args = argv.slice(2);
  // 建项目时识别一次系统语言：安装界面的语言、默认的语言列表与找语言包都按它
  const system = systemLanguage();
  const langFlag = argValue('--lang');
  const parsed = langFlag === undefined ? undefined : parseLanguages(langFlag);
  const languages = parsed?.ok ? parsed.languages : undefined;
  const ui = uiLanguage(system, languages);
  const show = (text: Shown) => shown(text, ui);

  const node = checkNodeVersion(version);
  if (!node.ok) fail(show(node.error));
  let name: string | undefined;
  try {
    name = positionalArgs(args)[0];
  } catch (err) {
    fail(show(textOf(err)));
  }
  if (parsed && !parsed.ok) fail(show(parsed.error));
  const tier = argValue('--tier');
  const interactive = tier === undefined && !YES_FLAGS.some(flag => args.includes(flag));
  if (interactive && !stdin.isTTY) fail(show(NON_TTY_GUIDE));
  if (name !== undefined) {
    const r = validateNpmName(name);
    if (!r.ok) fail(show(t('badProjectName', { name, error: r.error })));
  }
  let host: string | undefined;
  let channel: Channel | undefined;
  let webuiHost: string | undefined;
  let given: string | undefined;
  try {
    host = ollamaHost(env.OLLAMA_HOST);
    channel = parseChannel(argValue('--channel'));
    webuiHost = parseWebuiHost(argValue('--webui-host'));
    given = parseRegistry(argValue('--registry'));
  } catch (err) {
    fail(show(textOf(err)));
  }
  const registry = given ?? DEFAULT_REGISTRY;

  // 问完就关掉终端提问：装依赖期间 Ctrl+C 要照常能中止 npm
  const prompter = interactive ? createPrompter(stdin, stdout, ui) : undefined;
  let answers: Answers;
  try {
    answers = await collect(prompter, {
      name,
      tier,
      advanced: args.includes('--advanced'),
      force: args.includes('--force'),
      host,
      system,
      languages,
      registry,
      webuiHost,
      loadTemplate: (say, cancel) => downloadTemplate({ registry: given, channel }, say, cancel),
    });
  } catch (err) {
    // 收齐答案前按 Ctrl+C，或取不到模板、--tier 认不出、--webui-host 用不上：写明后结束，不写文件
    const cancelled = (err as Error).name === 'AbortError';
    if (!cancelled && !isTextError(err)) throw err;
    const lines = cancelled ? textLines(['', t('cancelled')]) : textOf(err);
    console.error(shown(lines, prompter?.language ?? ui));
    process.exitCode = cancelled ? 130 : 1;
    return;
  } finally {
    prompter?.close();
  }
  const { template, projectName, plan, enabled } = answers;
  const say = (text: Shown) => shown(text, answers.ui);

  const targetDir = resolve(cwd(), projectName);
  const latest = await writeProject(answers, { dir: targetDir, registry, host, channel });
  console.log(`\n${say(t('generated', { dir: targetDir, count: template.countPlugins(enabled) }))}`);
  if (channel && latest.length > 0) console.log(say(t('channelFallback', { channel, names: latest })));

  const install = !args.includes('--no-install');
  if (install) {
    console.log(`\n${say(t('installing'))}\n`);
    const failure = await npmInstall(projectName);
    if (failure) fail(`\n${say(failure)}`);
  }
  const ollama =
    plan.tier === 'minimal' || plan.tier === 'standard' ? template.ollamaSteps(plan.picks, answers.probe) : [];
  const next = template.nextSteps({ dir: projectName, installed: install, enabled, ollama, tier: plan.tier });
  console.log(`\n${say(next)}`);
}

// 仅在作为 CLI 直接执行时运行 main；被 import（单测纯函数）时不自动跑。
// 用 realpath 比较两侧：`npm create aalis` 经 .bin 软链调用时 argv[1] 是软链路径，
// 直接比 import.meta.url 会不相等，main() 就静默不跑。
let isCliEntry = false;
try {
  isCliEntry = !!argv[1] && realpathSync(argv[1]) === realpathSync(fileURLToPath(import.meta.url));
} catch {
  /* 非文件入口（REPL/eval 等）：保持 false，不自动运行 */
}
if (isCliEntry) {
  main().catch(err => {
    console.error(err?.code === 'EEXIST' ? err.message : err);
    exit(1);
  });
}
