#!/usr/bin/env node
/**
 * Aalis 插件交互式脚手架。
 *
 * 用法：
 *   create-aalis-plugin                 → 交互式 prompts
 *   create-aalis-plugin <name>          → 仅指定名称，其余 prompts
 *   create-aalis-plugin <name> --yes    → 全默认值（tool 模板，无 webui）
 *   --registry <源地址>                  → 查依赖最新版本用的 npm 源（默认官方源）
 *   --lang zh-CN|en                     → 插件的原文语言，也是终端的显示语言（缺省按系统语言）
 *
 * 输出：在 cwd 下以包名最后一段创建目录，含完整 package.json / tsconfig.json / src/index.ts、给人看的文字的字典
 * （src/texts.ts 与另一种语言的 src/locales/）与字典自检用例。依赖的 @aalis 包按源上的最新版写下界。生成完毕后打印下一步命令。
 * 终端里的文字取自本包的字典（中文、英文）。
 */

import { existsSync, realpathSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { argv, exit, stdin, stdout } from 'node:process';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import {
  isTextRef,
  matchLanguage,
  normalizeLanguages,
  resolveText,
  TextError,
  type TextRef,
  textLines,
  textOf,
} from '@aalis/schema-i18n';
import { t } from './texts.js';

/** 本包字典有的语言，也是生成的插件可选的原文语言 */
const LANGUAGES = ['zh-CN', 'en'] as const;
type Language = (typeof LANGUAGES)[number];

interface Answers {
  /** 包名，如 my-plugin 或 @scope/my-plugin */
  packageName: string;
  /** 显示名 */
  displayName: string;
  /** 原文语言：生成的字典、源码注释、README 与示例按它写，另一种语言生成译文 */
  sourceLanguage: Language;
  /** 包含哪些扩展点 */
  features: {
    tool: boolean;
    command: boolean;
    /** WebUI 页面：不要、声明式，或自带前端（插件前端） */
    webui: false | 'declarative' | 'frame';
    /** 声明一个可按会话设的配置项 */
    sessionSetting: boolean;
  };
}

/** 依赖的 @aalis 包 → 生成时向源查到的最新版本 */
type Versions = Record<string, string>;

// ── 输入校验（纯函数，便于单测）─────────────────────────────────
/** 插件名同时满足包名和加载器的要求。 */
export function validateNpmName(name: string): { ok: true } | { ok: false; error: TextRef } {
  if (!name) return { ok: false, error: t('nameEmpty') };
  if (name.length > 214) return { ok: false, error: t('nameTooLong') };
  if (/\s/.test(name)) return { ok: false, error: t('nameSpace') };
  if (name !== name.toLowerCase()) return { ok: false, error: t('nameUppercase') };
  if (['root', 'constructor', 'prototype', 'node_modules', 'favicon.ico'].includes(name))
    return { ok: false, error: t('reservedName') };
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

/** 解析 yes/no 输入：空=默认；y/yes/true/1=真；n/no/false/0=假；其余=null（调用方重问）。 */
export function parseYesNo(ans: string, def: boolean): boolean | null {
  const a = ans.trim().toLowerCase();
  if (a === '') return def;
  if (['y', 'yes', 'true', '1'].includes(a)) return true;
  if (['n', 'no', 'false', '0'].includes(a)) return false;
  return null;
}

/** 带取值的 flag：紧随其后的一个 token 是它的值，不当包名 */
const VALUE_FLAGS = new Set(['--registry', '--lang']);
const isYes = (arg: string) => arg === '--yes' || arg === '-y';

export function positionalArgs(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (isYes(arg)) continue;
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

/** `--registry <值>` 与 `--registry=<值>` 两种写法 */
function argValue(args: string[], flag: string): string | undefined {
  const eq = args.find(a => a.startsWith(`${flag}=`));
  if (eq !== undefined) return eq.slice(flag.length + 1);
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

/** 本包字典有的语言里的一种；别的值为 undefined */
const languageOf = (value: string): Language | undefined => LANGUAGES.find(language => language === value);

/** 系统语言（Node 的 Intl 默认 locale，跟 LANG）在本包字典里选一种，选不出为英文：没给 --lang 时的显示语言与缺省的原文语言 */
function systemLanguage(): Language {
  const at = matchLanguage(normalizeLanguages([Intl.DateTimeFormat().resolvedOptions().locale]), LANGUAGES);
  return at === undefined ? 'en' : LANGUAGES[at];
}

const DEFAULT_REGISTRY = 'https://registry.npmjs.org';

/**
 * `--registry` 的值：http 或 https 的完整网址照原样，没给时为 undefined，别的抛出写明写法的错误。带用户名或口令的 fetch 不收；
 * 写错又带 @ 的可能写着口令，报错里不写出给的值
 */
export function parseRegistry(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const url = /^https?:\/\/[^/]/i.test(value) ? URL.parse(value) : null;
  if (url && !url.username && !url.password) return value;
  throw new TextError(value.includes('@') ? t('registryCredentials') : t('badRegistry', { registry: value }));
}

/** 向源查一个包的最新版本；查不到时抛 TextError，写明是哪个包、为什么 */
async function latestVersion(registry: string, pkg: string): Promise<string> {
  const url = `${registry.replace(/\/+$/, '')}/${pkg}/latest`;
  let r: Response;
  try {
    r = await fetch(url, { signal: AbortSignal.timeout(8000) });
  } catch (err) {
    throw new TextError(t('versionUnreachable', { pkg, url, error: (err as Error).message }));
  }
  if (!r.ok) throw new TextError(t('versionStatus', { pkg, url, status: r.status }));
  let body: unknown;
  try {
    body = await r.json();
  } catch (err) {
    throw new TextError(t('versionNotJson', { pkg, url, error: (err as Error).message }));
  }
  const version = (body as { version?: unknown } | null)?.version;
  // 依赖范围的上界是 1.0.0，下界须为可用的 0.x 版本。
  const match =
    typeof version === 'string' &&
    /^0\.(\d+)\.(\d+)(?:-([\da-z-]+(?:\.[\da-z-]+)*))?(?:\+[\da-z-]+(?:\.[\da-z-]+)*)?$/i.exec(version);
  if (
    !match ||
    match[0].length > 256 ||
    [match[1], match[2], ...(match[3]?.split('.') ?? [])].some(
      part => /^\d+$/.test(part) && (/^0\d/.test(part) || !Number.isSafeInteger(Number(part))),
    )
  )
    throw new TextError(t('versionMissing', { pkg, url }));
  return match[0];
}

function checkTargetDir(dir: string, display: Language): void {
  if (existsSync(dir)) {
    throw Object.assign(new Error(resolveText(t('dirExists', { dir }), [display])), { code: 'EEXIST' });
  }
}

function fail(message: string): never {
  console.error(message);
  exit(1);
}

async function main(): Promise<void> {
  const args = argv.slice(2);
  const skipPrompts = args.some(isYes);
  const langFlag = argValue(args, '--lang');
  const lang = langFlag === undefined ? undefined : languageOf(langFlag);
  // 显示语言：--lang 给的原文语言，没给时按系统语言；不合法的 --lang 按系统语言报错
  const display = lang ?? systemLanguage();
  const show = (text: string | TextRef) => (typeof text === 'string' ? text : resolveText(text, [display]));
  let cliName: string | undefined;
  let registry: string;
  try {
    cliName = positionalArgs(args)[0];
    registry = parseRegistry(argValue(args, '--registry')) ?? DEFAULT_REGISTRY;
  } catch (err) {
    fail(show(textOf(err)));
  }
  if (langFlag !== undefined && lang === undefined) fail(show(t('badLanguage', { value: langFlag })));

  // 非交互终端下进交互会在 readline 遇 EOF 时静默空退；提前拦截并给指引（与 create-aalis 一致）。
  if (!skipPrompts && !stdin.isTTY) fail(show(textLines(['', t('nonTty'), t('nonTtyYes'), ''])));

  // 提问时即使输出被重定向，也按终端按键处理 Ctrl+C。
  const rl = skipPrompts ? undefined : createInterface({ input: stdin, output: stdout, terminal: true });
  rl?.once('SIGINT', () => {
    rl.close();
    exit(130);
  });
  const warn = (error: TextRef) => console.log(show(t('warning', { error })));
  const ask = async (q: TextRef, def: string): Promise<string> => {
    if (!rl) return def;
    return (await rl.question(`${show(q)} (${def}): `)).trim() || def;
  };
  // 校验式提问：parse 回取值或说明坏在哪的文字对象，坏输入打印说明并重问（仅交互模式）。
  const askValid = async <T extends string>(q: TextRef, def: T, parse: (v: string) => T | TextRef): Promise<T> => {
    while (true) {
      const r = parse(await ask(q, def));
      if (!isTextRef(r)) return r;
      warn(r);
    }
  };
  const askYesNo = async (q: TextRef, def: boolean): Promise<boolean> => {
    if (!rl) return def;
    while (true) {
      const ans = await rl.question(`${show(q)} (${def ? 'Y/n' : 'y/N'}): `);
      const r = parseYesNo(ans, def);
      if (r !== null) return r;
      warn(t('yesOrNo'));
    }
  };

  let answers: Answers;
  try {
    let packageName: string;
    if (cliName !== undefined) {
      const r = validateNpmName(cliName);
      if (!r.ok) fail(show(t('badPackageName', { name: cliName, error: r.error })));
      packageName = cliName;
    } else {
      packageName = await askValid(t('packageNamePrompt'), 'aalis-plugin-sample', name => {
        const r = validateNpmName(name);
        return r.ok ? name : r.error;
      });
    }
    const sourceLanguage =
      lang ??
      (await askValid(t('sourceLanguagePrompt'), display, value => languageOf(value) ?? t('badSourceLanguage')));
    const displayName = await ask(t('displayNamePrompt'), defaultDisplayName(packageName));
    const tool = await askYesNo(t('toolPrompt'), true);
    const command = await askYesNo(t('commandPrompt'), false);
    const page = await askYesNo(t('pagePrompt'), false);
    const frame = page && (await askYesNo(t('framePrompt'), false));
    const sessionSetting = await askYesNo(t('sessionSettingPrompt'), false);
    answers = {
      packageName,
      displayName,
      sourceLanguage,
      features: { tool, command, webui: page && (frame ? 'frame' : 'declarative'), sessionSetting },
    };
  } finally {
    rl?.close();
  }

  const dir = shortName(answers.packageName);
  const targetDir = resolve(process.cwd(), dir);

  checkTargetDir(targetDir, display);

  let versions: Versions;
  try {
    const { features } = answers;
    const packages = ['@aalis/core', ...runtimePackages(features, selectedCapabilityUses(features))];
    versions = Object.fromEntries(
      await Promise.all(packages.map(async pkg => [pkg, await latestVersion(registry, pkg)])),
    );
  } catch (err) {
    fail(`${show(textOf(err))}\n${show(t('registryHint'))}`);
  }

  await generate(targetDir, answers, versions, display);

  console.log(`\n${show(t('generated', { dir: targetDir }))}\n`);
  console.log(show(t('nextSteps')));
  console.log(`  cd ${dir}`);
  console.log('  npm install');
  console.log('  npm run build');
  console.log(`\n${show(t('installLinks'))}`);
  for (const line of [t('installNpmrc'), t('installPack'), t('installSecondCore'), t('installLoad')]) {
    console.log(show(line));
  }
}

function defaultDisplayName(pkg: string): string {
  return pageKeyOf(pkg)
    .replace(/-/g, ' ')
    .replace(/\b\w/g, c => c.toUpperCase());
}

function shortName(pkg: string): string {
  return pkg.slice(pkg.lastIndexOf('/') + 1);
}

/** 页面键取包名最后一段。仅当 plugin- 后还有字符时才去掉这个前缀。 */
function pageKeyOf(pkg: string): string {
  return shortName(pkg).replace(/^plugin-(?=.)/, '');
}

/** 另一种语言：生成它的译文 */
const otherOf = (language: Language): Language => (language === 'zh-CN' ? 'en' : 'zh-CN');

export async function generate(dir: string, a: Answers, versions: Versions, display: Language): Promise<void> {
  checkTargetDir(dir, display);
  const other = otherOf(a.sourceLanguage);
  await mkdir(resolve(dir, 'src/locales'), { recursive: true });
  await mkdir(resolve(dir, 'test'));

  const write = (file: string, content: string) => writeFile(resolve(dir, file), content, { flag: 'wx' });
  await write('package.json', renderPackageJson(a, versions));
  await write('tsconfig.json', renderTsconfig());
  await write('src/index.ts', renderIndexTs(a));
  await write('src/texts.ts', renderTexts(a));
  await write(`src/locales/${other}.ts`, renderLocale(a));
  await write('test/texts.test.js', renderTextsTest(a));
  await write('README.md', renderReadme(a));
  if (a.features.webui === 'frame') {
    await mkdir(resolve(dir, 'webui'));
    await write('webui/index.html', renderFrameHtml(a));
    await write('webui/main.js', FRAME_SCRIPT);
  }
}

/**
 * 运行时依赖：所选能力的契约包（描述符在 core 里的不算，core 走 peerDependencies）；声明了可按会话设的配置项时另有定义 schema 的
 * schema-config；字典要 schema-i18n
 */
function runtimePackages(features: Answers['features'], caps: CapabilityUse[]): string[] {
  return [
    ...caps.map(c => c.pkg).filter(pkg => pkg !== '@aalis/core'),
    ...(features.sessionSetting ? ['@aalis/schema-config'] : []),
    '@aalis/schema-i18n',
  ];
}

/** 写进依赖的范围：下界是生成时源上的最新版，上界统一到 1.0 之前——0.x 下 caret 跨次版本即断 */
const rangeOf = (version: string) => `>=${version} <1.0.0`;

export function renderPackageJson(a: Answers, versions: Versions): string {
  // 运行时依赖：服务描述符是值导入，用到的 api 包进 dependencies；@aalis/core 是宿主必有的核心，走 peerDependencies + devDep。
  // core 的 peer 范围与别的依赖同一写法：源上的最新版是预发布版时，下限不带预发布号的范围收不下它，插件装不进用它的项目。
  const caps = selectedCapabilityUses(a.features);
  const deps = Object.fromEntries(runtimePackages(a.features, caps).map(pkg => [pkg, rangeOf(versions[pkg])]));

  const json: Record<string, unknown> = {
    name: a.packageName,
    version: '0.1.0',
    type: 'module',
    // 显示名原文：插件市场与「开始使用」在装上之前按它显示，那时读不到插件的字典
    displayName: a.displayName,
    // description / author 供插件市场展示（市场直接读 package.json，不进插件定义）
    description: COPY[a.sourceLanguage].description(a.displayName),
    // keyword 'aalis-plugin' 是加载硬门（加载器只认它，漏写即永不加载），市场检索也按它
    keywords: ['aalis-plugin'],
    main: 'dist/index.js',
    types: 'dist/index.d.ts',
    // 发布包只含编译产物，以及插件前端的静态网页
    files: ['dist', ...(a.features.webui === 'frame' ? ['webui'] : [])],
    scripts: {
      build: 'tsc',
      dev: 'tsc --watch',
      // 字典自检（test/texts.test.js）读构建产物
      test: 'npm run build && node --test',
    },
    dependencies: deps,
    peerDependencies: { '@aalis/core': rangeOf(versions['@aalis/core']) },
    devDependencies: {
      '@aalis/core': rangeOf(versions['@aalis/core']),
      typescript: '^5.7.0',
      '@types/node': '^22.0.0',
    },
    // 市场据此做安装前能力披露，诊断据此认出没在跑的插件会提供什么。required / optional 与 definePlugin 的 uses 保持一致，
    // provides 与插件经 provide.use 实际发布的服务保持一致：
    // { service: { required: ['llm'], optional: ['memory'], provides: ['my-service'] } }
    aalis: {
      service: { required: coreUses(a.features), ...(caps.length ? { optional: caps.map(c => c.service) } : {}) },
    },
  };
  return `${JSON.stringify(json, null, 2)}\n`;
}

export function renderTsconfig(): string {
  // 自包含：不 extends monorepo 的 tsconfig.base.json，独立目录下也能 `tsc` 通过。按 Node 的解析规则（NodeNext）：
  // 源码分了几个文件，相对导入要写 .js 扩展名，产物才能在 Node 里原样加载
  return `${JSON.stringify(
    {
      compilerOptions: {
        target: 'ES2022',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        lib: ['ES2022'],
        outDir: 'dist',
        rootDir: 'src',
        strict: true,
        esModuleInterop: true,
        skipLibCheck: true,
        declaration: true,
        resolveJsonModule: true,
      },
      include: ['src'],
    },
    null,
    2,
  )}\n`;
}

/** 用户勾选的能力：uses 键、描述符、契约包与服务名。package.json、README 与 index 共用，避免一边列了未勾选的能力 */
interface CapabilityUse {
  usesKey: string;
  /** 契约包导出的描述符 */
  descriptor: string;
  pkg: string;
  service: string;
  /** README 里这一项的说法：对应 COPY 里 capabilities 的键 */
  what: keyof Copy['capabilities'];
}

function selectedCapabilityUses(features: Answers['features']): CapabilityUse[] {
  const out: CapabilityUse[] = [];
  if (features.tool) {
    out.push({ usesKey: 'tools', descriptor: 'tools', pkg: '@aalis/api-tools', service: 'tools', what: 'tool' });
  }
  if (features.command) {
    out.push({
      usesKey: 'commands',
      descriptor: 'commands',
      pkg: '@aalis/api-commands',
      service: 'commands',
      what: 'command',
    });
  }
  if (features.webui) {
    out.push({
      usesKey: 'webui',
      descriptor: 'webuiServer',
      pkg: '@aalis/api-webui',
      service: 'webui-server',
      what: features.webui === 'frame' ? 'frame' : 'page',
    });
  }
  if (features.sessionSetting) {
    out.push(
      {
        usesKey: 'sessionFields',
        descriptor: 'sessionFields',
        pkg: '@aalis/api-session-settings',
        service: 'session-settings',
        what: 'sessionFields',
      },
      {
        usesKey: 'document',
        descriptor: 'ownHostConfig',
        pkg: '@aalis/core',
        service: 'host-config',
        what: 'document',
      },
    );
  }
  return out;
}

/** 用到的 core 内置能力：logger 总有；声明了可按会话设的配置项时另有 config（没有宿主配置文档时它的全局层取这里） */
function coreUses(features: Answers['features']): string[] {
  return features.sessionSetting ? ['logger', 'config'] : ['logger'];
}

function usesObjectLiteral(core: string[], caps: CapabilityUse[]): string {
  const parts = [...core, ...caps.map(c => `${c.usesKey}: optional(${c.descriptor})`)];
  return `{ ${parts.join(', ')} }`;
}

// ── 生成插件的字典 ──────────────────────────────────────────────

/** 写进生成插件字典的句子（ICU 消息格式），原文与译文各一份，直接写进生成的 texts.ts 与 locales；显示名另由作者填 */
const TEMPLATE_TEXTS = {
  'zh-CN': {
    commandDescription: '示例指令',
    commandReply: '你好',
    infoLabel: '示例信息',
    tipLabel: '提示',
    tipValue: '这是 {name} 的示例信息面板。',
    removeLabel: '删除',
    removeConfirm: '从列表里删掉这一条？',
    itemLabel: '条目',
    noSuchItem: '没有这一条：{item}',
    removed: '已删除 {item}',
    loading: '正在加载…',
    emptyList: '列表空了',
    greetingLabel: '问候语',
    greetingDescription: '示例配置项：按会话设一个问候语',
  },
  en: {
    commandDescription: 'Sample command',
    commandReply: 'Hello',
    infoLabel: 'Sample info',
    tipLabel: 'Tip',
    tipValue: 'This is the sample info panel of {name}.',
    removeLabel: 'Remove',
    removeConfirm: 'Remove this one from the list?',
    itemLabel: 'Item',
    noSuchItem: 'No such item: {item}',
    removed: 'Removed {item}',
    loading: 'Loading…',
    emptyList: 'The list is empty',
    greetingLabel: 'Greeting',
    greetingDescription: 'Sample setting: a greeting that can be set per session',
  },
} as const;

/** 字典的条目行：值写成字符串字面量，note 是行尾注释 */
const entryLine = (key: string, value: string, note = '') => `  ${key}: ${JSON.stringify(value)},${note}`;

function dictionaryEntries({ features, displayName, sourceLanguage }: Answers, language: Language): string {
  const keys = [
    ...(features.command ? (['commandDescription', 'commandReply'] as const) : []),
    ...(features.webui === 'declarative' ? (['infoLabel', 'tipLabel', 'tipValue'] as const) : []),
    ...(features.webui === 'frame'
      ? (['removeLabel', 'removeConfirm', 'itemLabel', 'noSuchItem', 'removed', 'loading', 'emptyList'] as const)
      : []),
    ...(features.sessionSetting ? (['greetingLabel', 'greetingDescription'] as const) : []),
  ];
  // ICU 把相邻的两个撇号读作一个字面撇号，含花括号或井号的连续段要整段括起。
  const name = displayName.replace(/[{}#']+/g, run => {
    const escaped = run.replaceAll("'", "''");
    return /[{}#]/.test(run) ? `'${escaped}'` : escaped;
  });
  const note = language === sourceLanguage ? '' : ` ${COPY[sourceLanguage].toTranslate}`;
  const texts = TEMPLATE_TEXTS[language];
  return [entryLine('displayName', name, note), ...keys.map(key => entryLine(key, texts[key]))].join('\n');
}

/** src/texts.ts：原文字典，ns 是包名 */
function renderTexts(a: Answers): string {
  const other = otherOf(a.sourceLanguage);
  const local = other === 'en' ? 'en' : 'zhCN';
  return `${COPY[a.sourceLanguage].textsHeader}
import { defineTexts } from '@aalis/schema-i18n';
import ${local} from './locales/${other}.js';

const SOURCE = {
${dictionaryEntries(a, a.sourceLanguage)}
} as const;

export type Source = typeof SOURCE;

export const t = defineTexts({
  ns: '${a.packageName}',
  language: '${a.sourceLanguage}',
  source: SOURCE,
  locales: { ${other === 'en' ? 'en' : `'zh-CN': zhCN`} },
});
`;
}

/** 另一种语言的译文：模板自带的句子写好译文，用户填的显示名照抄、标待翻译 */
function renderLocale(a: Answers): string {
  const other = otherOf(a.sourceLanguage);
  return `import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
${dictionaryEntries(a, other)}
});
`;
}

/** test/texts.test.js：字典自检，读构建产物，不另装测试框架 */
function renderTextsTest(a: Answers): string {
  const copy = COPY[a.sourceLanguage];
  return `${copy.textsTestHeader}
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkTexts } from '@aalis/schema-i18n';
import { t } from '../dist/texts.js';

test('${copy.textsTestName}', () => {
  assert.deepEqual(checkTexts(t), []);
});
`;
}

// ── 生成插件的源码 ──────────────────────────────────────────────

/** 写进生成源码的单引号字符串字面量 */
const quote = (text: string) => `'${text.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`;

export function renderIndexTs(a: Answers): string {
  // 没有默认注入：apply 只收到 uses 里声明的各项
  const copy = COPY[a.sourceLanguage];
  const caps = selectedCapabilityUses(a.features);
  const core = coreUses(a.features);
  const coreImports = ['definePlugin', ...core, ...caps.filter(c => c.pkg === '@aalis/core').map(c => c.descriptor)];
  if (caps.length > 0) coreImports.push('optional');
  const imports: string[] = [
    ...caps.filter(c => c.pkg !== '@aalis/core').map(c => `import { ${c.descriptor} } from '${c.pkg}';`),
    `import { ${coreImports.sort().join(', ')} } from '@aalis/core';`,
    ...(a.features.sessionSetting ? ["import { defineConfig } from '@aalis/schema-config';"] : []),
    ...(a.features.webui === 'frame' ? ["import { TextError } from '@aalis/schema-i18n';"] : []),
    "import { t } from './texts.js';",
  ];
  const schema = a.features.sessionSetting
    ? `
${copy.configSchema}
const configSchema = defineConfig({
  greeting: {
    type: 'string',
    label: t('greetingLabel'),
    description: t('greetingDescription'),
    default: ${quote(copy.greeting)},
${copy.prominence}
    session: { prominence: 'advanced' },
  },
});
`
    : '';

  const params = [...core, ...caps.map(c => c.usesKey)];
  const body: string[] = [];
  if (a.features.sessionSetting) {
    body.push(
      a.features.tool
        ? `${copy.fieldsWithTool}
    const fields = sessionFields.use.fields(configSchema, { config, document, logger });`
        : `${copy.fieldsAlone}
    sessionFields.use.fields(configSchema, { config, document, logger });`,
    );
  }
  if (a.features.tool) {
    const handler = a.features.sessionSetting
      ? `      async handler(args, ctx) {
${copy.effectiveValue}
        const { greeting } = fields.get(ctx.sessionId, { platform: ctx.platform });
        return \`\${greeting}, \${(args as { name: string }).name}!\`;
      },`
      : `      async handler(args) {
        return \`${copy.greeting}, \${(args as { name: string }).name}!\`;
      },`;
    body.push(`${copy.registerTool}
    tools.use.register({
${copy.policy}
      policy: { level: 0, confirm: false },
${copy.background}
${copy.parallel}
      definition: {
        type: 'function',
        function: {
          name: 'hello',
${copy.forModel}
          description: ${quote(copy.toolDescription)},
          parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
        },
      },
${copy.handlerResult}
${handler}
    });`);
  }
  if (a.features.command) {
    body.push(`${copy.registerCommand}
    commands.use
      .command('hello', t('commandDescription'), { policy: { level: 0, confirm: false } })
      .action(async () => t('commandReply'));`);
  }
  if (a.features.webui === 'declarative') {
    body.push(`${copy.registerPage}
    webui.use.definePage({
      key: '${pageKeyOf(a.packageName)}',
      title: t('displayName'),
      content: [
        {
          type: 'info',
          id: 'info',
          label: t('infoLabel'),
          data: () => [{ label: t('tipLabel'), value: t('tipValue', { name: t('displayName') }) }],
        },
      ],
    });`);
  }
  if (a.features.webui === 'frame') {
    body.push(`${copy.registerFrame}
    const items = [${copy.items.map(quote).join(', ')}];
    const page = webui.use.definePage({
      key: '${pageKeyOf(a.packageName)}',
      title: t('displayName'),
${copy.frameModule}
      frame: { module: import.meta.url },
      sources: {
        items: { data: () => items },
      },
      actions: {
${copy.destructive}
        remove: {
          label: t('removeLabel'),
          effect: 'destructive',
          confirm: t('removeConfirm'),
          input: { item: { type: 'string', label: t('itemLabel'), required: true } },
          handler: ({ input }) => {
            const at = items.indexOf(input.item);
            if (at < 0) throw new TextError(t('noSuchItem', { item: input.item }));
            items.splice(at, 1);
${copy.invalidate}
            page.invalidate('items');
            return t('removed', { item: input.item });
          },
        },
      },
    });`);
  }

  return `${imports.join('\n')}
${schema}
${copy.defaultExport}
export default definePlugin({
  name: '${a.packageName}',
  displayName: t('displayName'),
${a.features.sessionSetting ? '  configSchema,\n' : ''}${copy.uses}
  uses: ${usesObjectLiteral(core, caps)},
  apply({ ${params.join(', ')} }) {
    logger.use.info(${quote(copy.loaded)});
${body.length ? `\n${body.join('\n\n')}\n` : ''}  },
});
`;
}

export function renderReadme(a: Answers): string {
  const copy = COPY[a.sourceLanguage];
  const caps = selectedCapabilityUses(a.features);
  const bullets = caps
    .map(c => copy.bullet(copy.capabilities[c.what], `uses: ${usesObjectLiteral([], [c])}`, c.pkg))
    .join('\n');
  const features = ['tool', 'command', 'webui', 'sessionSetting'] as const;
  return copy.readme({
    a,
    usage: features
      .filter(feature => a.features[feature])
      .map(feature => copy.usage[feature])
      .join('\n\n'),
    usesLine: `uses: ${usesObjectLiteral(coreUses(a.features), caps)}`,
    bullets,
    other: otherOf(a.sourceLanguage),
  });
}

/** 插件前端的入口：显示名按 HTML 文本写进标题；不写死语言（助手按字典选中的语言设 lang），文字由脚本经 frame.t 写入 */
function renderFrameHtml(a: Answers): string {
  const title = a.displayName
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
  return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${title}</title>
    <link rel="stylesheet" href="/frames/_base/frame.css" />
    <script type="module" src="main.js"></script>
  </head>
  <body>
    <p id="status"></p>
    <ul id="items"></ul>
  </body>
</html>
`;
}

/**
 * 插件前端的脚本：取数据源 items 列出条目，每条一个删除按钮调动作 remove；插件通知数据变了就重取。给人看的文字经 frame.t 取自
 * 插件的字典（键与服务端同一份 src/texts.ts），两种原文语言共用这一份，注释用英文
 */
const FRAME_SCRIPT = `// The host shows this page in an isolated frame: data sources and actions go through the helper, and links are opened by
// the host through frame.open. Items are inserted as text (textContent), never as HTML. Text shown to people comes from the
// plugin's dictionary (src/texts.ts) through frame.t, in the language of the host interface
import { connect } from '/frames/_base/frame.js';

const frame = await connect();
const list = document.querySelector('#items');
const status = document.querySelector('#status');
status.textContent = frame.t('loading');

function show(error) {
  // Cancelling in the host's confirmation dialog is not an error
  if (error.code !== 'cancelled') status.textContent = error.message;
}

async function render() {
  const items = await frame.data('items');
  list.replaceChildren(
    ...items.map(item => {
      const row = document.createElement('li');
      const name = document.createElement('span');
      name.textContent = item;
      const remove = document.createElement('button');
      remove.textContent = frame.t('removeLabel');
      remove.addEventListener('click', () => frame.action('remove', { item }).catch(show));
      row.append(name, ' ', remove);
      return row;
    }),
  );
  status.textContent = items.length === 0 ? frame.t('emptyList') : '';
}

// Fetch again when the plugin's data changed or after the host reconnects
frame.onInvalidate(() => render().catch(show));
render().catch(show);
`;

// ── 生成的文件里按原文语言写的文字 ──────────────────────────────────

/** 文档站上的多语言指南，README「多语言」一节指向它 */
const I18N_GUIDE_URL = 'https://aalis.acenyan.com/guide/i18n';

/**
 * 生成的文件里按原文语言写的说明、注释、给模型的工具说明与结果、日志、示例数据与配置默认值（普通字符串，不经字典：生成的
 * 文件没有读者语言一说）。注释里的多行已带好缩进
 */
interface Copy {
  /** package.json 的 description */
  description(displayName: string): string;
  /** src/texts.ts 开头的注释 */
  textsHeader: string;
  /** 另一种语言的译文里照抄的显示名后面的注释 */
  toTranslate: string;
  /** test/texts.test.js 开头的注释与用例名 */
  textsTestHeader: string;
  textsTestName: string;
  configSchema: string;
  prominence: string;
  /** 配置项问候语的默认值，也是工具不按会话读配置时的问候语 */
  greeting: string;
  fieldsWithTool: string;
  fieldsAlone: string;
  effectiveValue: string;
  registerTool: string;
  policy: string;
  background: string;
  parallel: string;
  forModel: string;
  toolDescription: string;
  handlerResult: string;
  registerCommand: string;
  registerPage: string;
  registerFrame: string;
  /** 插件前端的示例条目 */
  items: readonly string[];
  frameModule: string;
  destructive: string;
  invalidate: string;
  defaultExport: string;
  uses: string;
  /** 插件激活时的日志 */
  loaded: string;
  /** README 里各项能力的说法 */
  capabilities: Record<'tool' | 'command' | 'page' | 'frame' | 'sessionFields' | 'document', string>;
  bullet(what: string, uses: string, pkg: string): string;
  /** README「怎么用」一节里各项功能的提示 */
  usage: Record<keyof Answers['features'], string>;
  /** 插件市场与插件详情页显示这份 README：开头是给使用者看的骨架，开发说明在最后的「开发」一节 */
  readme(o: { a: Answers; usage: string; usesLine: string; bullets: string; other: Language }): string;
}

const COPY: Record<Language, Copy> = {
  'zh-CN': {
    description: displayName => `${displayName} —— Aalis 插件`,
    textsHeader: `// 给人看的文字的原文字典：显示名与页面、指令、设置项的文字取自这里，按读者的语言显示；另一种语言的译文在 locales/。
// 给模型的（工具说明与结果）不进字典`,
    toTranslate: '// 待翻译',
    textsTestHeader: `// 字典自检：原文与译文都解析得了、参数对得上、各语言不缺键。改了原文或加了键就跑 npm test（先构建，再跑这里）`,
    textsTestName: '字典没有问题',
    configSchema: `// 配置项。写了 session 的字段可按会话设：各会话、群、平台档等可以各自设，没设时取插件配置里的值；宿主不把这类字段交给
// config，apply 里经会话设置的读取器读`,
    prominence: `    // prominence 是显眼程度：composer 放在输入框旁，common 排在设置前面，advanced 收进「高级」。不写 appliesTo 即适用全部会话
    // 种类；只适用一部分时才写，如 appliesTo: ['room']（owner 是 WebUI 与终端里 owner 的会话，room 是群与私聊，task 是子会话）`,
    greeting: '你好',
    fieldsWithTool: `    // 可按会话设的配置项：apply 里调一次 fields() 登记给会话设置（随这次激活撤回，会话设置晚上线时自动补上），拿到读取器。
    // 会话设置是可选依赖，不在时读取器只取插件配置里的值`,
    fieldsAlone: `    // 可按会话设的配置项：apply 里调一次 fields() 登记给会话设置（随这次激活撤回，会话设置晚上线时自动补上），返回读取器，
    // 按会话读写作 fields.get(会话 id, { platform: 入口平台 }).greeting；会话设置是可选依赖，不在时只取插件配置里的值`,
    effectiveValue:
      '        // 按这次调用所在的会话读配置项的生效值：本会话、群、平台档等逐层叠出，哪一层都没设时是插件配置里的值',
    registerTool: '    // 注册 AI 可调用的工具。登记随这次激活撤回；tools 服务晚上线或换人时自动重挂',
    policy: `      // 权限声明：门槛（几级以上能经自然语言驱动它，'owner' 即只有 owner）与要不要确认，没写的只有 owner、要确认。
      // 只读且不涉隐私的写 0 级；涉隐私的提高门槛；写、删、执行的写高门槛并要确认。owner 能在权限页逐个改。
      // 参见 Aalis 安全模型文档 concepts/security-model.md「插件作者怎么写权限声明」。`,
    background: `      // 耗时长、晚些拿到结果仍有用的工具（构建、下载、渲染）可以声明 background: {} 让执行器转后台：handler 要响应
      // ctx.signal 的中止并尽快返回，进度写进 ctx.output。见 Aalis 插件作者指南「长任务与取消」。本示例是即时的，不声明`,
    parallel: `      // 模型在同一步里叫几次工具时，执行器按叫的先后一次做完再做下一次。只读又慢的工具（查询、下载网页）可以声明
      // parallel: true，与别的声明了它的同时做；改东西的不要声明。见 Aalis 文档 api/api-tools.md「同一步里的先后」`,
    forModel: '          // 给模型的说明与结果写成字符串，不进字典',
    toolDescription: '示例工具：返回问候语',
    handlerResult: '      // handler 返回 string 即纯文本结果；需要把图交给主模型时返回 { content, images }',
    registerCommand: '    // 注册斜杠指令：权限声明与工具的一样（没写的只有 owner、要确认），这个示例谁都能用、不确认',
    registerPage: '    // 登记 WebUI 页面：组件、数据源与动作一次给出，出现在本插件详情里；登记随这次激活撤回',
    registerFrame: `    // 登记一个自带前端的 WebUI 页面：webui/ 里的静态网页在宿主画的隔离框架里显示，只能经宿主调这里声明的数据源与
    // 动作。出现在本插件详情里；登记随这次激活撤回`,
    items: ['示例条目一', '示例条目二', '示例条目三'],
    frameModule: '      // 宿主从这个模块往上找到插件包根，托管包根下 webui/ 里的文件',
    destructive: '        // destructive 的动作由宿主先弹确认框，框里列出这次的输入值',
    invalidate: '            // 数据变了：打开着的页面收到通知后重取',
    defaultExport: '// 入口必须默认导出 definePlugin 的产物：加载器只认它',
    uses: '  // 用到的全部能力。可选依赖包一层 optional()：缺席不拦激活，到场后自动接上',
    loaded: '插件已加载',
    capabilities: {
      tool: '注册 AI 工具',
      command: '注册斜杠指令',
      page: 'WebUI 页面',
      frame: 'WebUI 页面，自带前端（见下文「插件前端」）',
      sessionFields: '按会话读可按会话设的配置项',
      document: '只读宿主配置里本插件那一段，作可按会话设的配置项的全局层',
    },
    bullet: (what, uses, pkg) => `- ${what}（\`${uses}\`，从 \`${pkg}\` 导入描述符）`,
    usage: {
      tool: `（写明对她说什么会用到它，举一两句例子；群和私聊里要先在会话设置的「工具分组」里选上哪一组，工具没写分组的归在
「其他」。）`,
      command: '（写明有哪些指令，如 `/hello`，各做什么、谁能用。）',
      webui: '（写明页面叫什么，在上面能看什么、做什么。它从「页面」或这个插件的详情里打开。）',
      sessionSetting: '（写明哪些设置常改、改了会怎样，用界面上的名字；能按会话设的，写明可以在会话设置里单独设。）',
    },
    readme: ({ a, usage, usesLine, bullets, other }) => `# ${a.displayName}

（写明它让使用者能做什么、什么时候用得上，一到三句。插件市场与插件详情页显示的就是这份 README，读的人是使用者。
发布前把「开发」之前括号里的提示换成正文，没有内容的小节删掉。）

## 要先准备什么

（写明装上之后要填什么、去哪里拿，如账号与密钥；要另外装什么，如浏览器、数据库、模型文件；只支持哪些系统。）
${usage && `\n## 怎么用\n\n${usage}\n`}
## 要注意

（写明数据会发到哪个外部服务、花不花钱；会不会跑命令、改文件、删东西、替使用者对外发消息；数据存在哪，停用后还在不在；
要和哪个插件一起装，或者与哪个二选一。）

安装：在 WebUI 的插件市场里搜 \`${a.packageName}\`，点「安装」。

## 开发

由 \`create-aalis-plugin\` 生成的 Aalis 插件骨架。

### 构建

\`\`\`bash
npm install
npm run build
\`\`\`

### 装进 Aalis 项目

在 Aalis 项目目录里任选一种：

\`\`\`bash
npm install --install-links <本目录路径>    # 再在项目的 .npmrc 写一行 install-links=true，否则下次 npm install 会改回符号链接
npm install <本目录里 npm pack 生成的 .tgz>  # 先在本目录执行 npm pack
npm install ${a.packageName}                 # 发布到 npm 之后
\`\`\`

不能装成符号链接：本目录 devDependencies 里的 \`@aalis/core\` 会成为进程里的第二份，插件会被拒绝加载。
装好后重启实例，或在 WebUI 插件区点「重新扫描」，插件才会加载。

发现机制依赖 package.json 的 \`"keywords": ["aalis-plugin"]\`（脚手架已带，勿删）。
插件默认启用；停用是把包名加入 \`aalis.config.yaml\` 顶层的 \`disabledPlugins\` 数组。
插件配置写在 \`plugins."${a.packageName}"\` 段；没有 \`enabled\` 开关。若你为插件声明了
\`configSchema\`，键与字段以其为准（schema 外字段启动时会被裁剪）。
读取配置时安装 \`@aalis/schema-config\`（>=0.15.0），用 \`defineConfig\` 定义 schema，
在 apply 开头调用 \`parseConfig(schema, config.use, logger.use)\`。\`config\` 与 \`logger\` 都要写进 uses；
后续只读取解析结果。地址、启动参数等字段用 \`onInvalid: 'error'\` 拒绝错误值。
${
  a.features.sessionSetting
    ? `
写了 \`session\` 的字段可按会话设（本模板的问候语）：宿主不把它交给 \`config\`，\`parseConfig\` 也不产出它；
在 apply 里调一次 \`sessionFields.use.fields(configSchema, { config, document, logger })\` 拿读取器，按会话读
\`fields.get(会话 id, { platform: 入口平台 })\`。会话设置插件不在时读取器只取插件配置里的值。
`
    : ''
}
### 多语言

给人看的文字在 \`src/texts.ts\`，另一种语言的译文在 \`src/locales/${other}.ts\`。
改了原文或加了键就跑 \`npm test\`（\`checkTexts\` 自检字典）。
完整写法见文档站的[多语言指南](${I18N_GUIDE_URL})。

### 扩展点

入口是 \`export default definePlugin({ uses, apply })\`。用到的服务经描述符导入后写进
\`uses\`（本模板与 \`src/index.ts\` 同源）：

\`${usesLine}\`

${bullets && `${bullets}\n\n`}请打开 \`src/index.ts\` 按需修改。
${
  a.features.webui === 'frame'
    ? `
### 插件前端

页面用自带前端：\`webui/\` 里是一份静态网页，宿主把它画在插件详情的页面里一个隔离的框架中。它与宿主页面不同源，
拿不到登录状态，要宿主的数据与动作只能经宿主调 \`src/index.ts\` 里声明的数据源与动作。可以联网，外站的样式、字体、
图片与数据请求都放行；脚本只认 \`webui/\` 里打包的文件，页面里写的内联脚本不执行，框架里也不能再嵌别的网页。

- \`webui/index.html\` 是入口，引用宿主提供的样式基线 \`/frames/_base/frame.css\`（跟随宿主的主题）；
  \`webui/main.js\` 用宿主提供的助手 \`/frames/_base/frame.js\` 握手，取数据源 \`items\`、调动作 \`remove\`。都不用构建。
- 按钮与状态的文字经 \`frame.t\` 取自 \`src/texts.ts\`（服务端导入了它，宿主才交得出），按宿主界面的语言显示，
  助手按选中的语言设 \`<html lang>\`。
- \`package.json\` 的 \`files\` 带上了 \`webui\`，发布时一起打包。
- 只有一个文档：页面内的切换只用内存里的状态，不改地址；链接经 \`frame.open({ url })\` 请宿主打开；
  确认交给动作的 \`effect\`；不受信的文本（群成员的昵称与消息、网页标题）用 \`textContent\` 插入，不当 HTML。
- 页面宽度：插件页面跟着主区，会话面板约 340 像素，手机 390 像素，按容器宽度排版；尺寸用 rem，触屏可点区 44 像素。

契约见 Aalis 文档 api-webui 的「插件前端」一节。
`
    : ''
}`,
  },
  en: {
    description: displayName => `${displayName} — an Aalis plugin`,
    textsHeader: `// Source dictionary of the text shown to people: the display name and the text of pages, commands and settings come from
// here and show in the reader's language; translations into the other language are in locales/. Text for the model (tool
// descriptions and results) stays out of the dictionary`,
    toTranslate: '// To translate',
    textsTestHeader: `// Dictionary self-check: the source and the translations parse, their parameters match and no language misses a key. Run
// npm test after changing the source text or adding keys (it builds first, then runs this)`,
    textsTestName: 'the dictionary has no issues',
    configSchema: `// Settings. Fields with session can be set per session: each session, group, platform profile and so on can set its own, and
// the value in the plugin configuration applies where none is set; the host does not pass such fields to config, so apply
// reads them through the session settings reader`,
    prominence: `    // prominence is how prominent it is: composer sits next to the input box, common comes first in the settings, advanced goes
    // under Advanced. Without appliesTo it applies to every kind of session; write it only for some, such as appliesTo: ['room']
    // (owner is the owner's sessions in the WebUI and terminal, room is groups and private chats, task is child sessions)`,
    greeting: 'Hello',
    fieldsWithTool: `    // Per-session settings: call fields() once in apply to register them with session settings (withdrawn with this
    // activation, added automatically when session settings comes online later) and get a reader. Session settings is an
    // optional dependency; without it the reader only takes the values in the plugin configuration`,
    fieldsAlone: `    // Per-session settings: call fields() once in apply to register them with session settings (withdrawn with this
    // activation, added automatically when session settings comes online later). It returns a reader, read per session as
    // fields.get(session id, { platform: entry platform }).greeting; session settings is an optional dependency, and without
    // it only the values in the plugin configuration apply`,
    effectiveValue: `        // The effective value for the session of this call: layered from this session, group, platform profile and so on;
        // the value in the plugin configuration when no layer sets it`,
    registerTool: `    // Register a tool the AI can call. The registration is withdrawn with this activation and re-attached automatically
    // when the tools service comes online later or changes hands`,
    policy: `      // Permission declaration: the threshold (the level needed to drive it in natural language; 'owner' means owner only)
      // and whether calls need confirmation; undeclared ones are owner only and need confirmation. Read-only and not private:
      // level 0; private: a higher threshold; write, delete or execute: a high threshold and confirmation. The owner can
      // change each one on the permissions page.
      // See "How plugin authors write permission declarations" in the Aalis security model doc concepts/security-model.md.`,
    background: `      // A tool that takes long and whose result is still useful later (builds, downloads, rendering) can declare
      // background: {} so the executor moves it to the background: the handler must respond to the abort on ctx.signal by
      // returning soon and write progress to ctx.output. See "Long tasks and cancellation" in the Aalis plugin author guide.
      // This sample is instant and does not declare it`,
    parallel: `      // When the model calls several tools in one step, the executor runs them one after another in the order they were
      // called. A slow read-only tool (queries, fetching web pages) can declare parallel: true to run together with others
      // that declare it; tools that change things must not. See "Order within one step" in the Aalis doc api/api-tools.md`,
    forModel: '          // For the model: the description and the result are plain strings, not in the dictionary',
    toolDescription: 'Sample tool: returns a greeting',
    handlerResult:
      '      // A string returned from the handler is a plain-text result; to give images to the main model return { content, images }',
    registerCommand: `    // Register a slash command. Its permission declaration works as for tools (undeclared: owner only, confirmation);
    // this example is open to everyone without confirmation`,
    registerPage: `    // Register a WebUI page: components, data sources and actions are given at once. It appears in this plugin's details
    // and is withdrawn with this activation`,
    registerFrame: `    // Register a WebUI page with its own frontend: the static page in webui/ shows in an isolated frame drawn by the host and
    // can only call the data sources and actions declared here through the host. It appears in this plugin's details and is
    // withdrawn with this activation`,
    items: ['Sample item one', 'Sample item two', 'Sample item three'],
    frameModule:
      '      // The host walks up from this module to the plugin package root and serves the files under webui/ there',
    destructive:
      '        // The host asks for confirmation before a destructive action, listing the input of this call',
    invalidate: '            // The data changed: open pages are notified and fetch it again',
    defaultExport: '// The entry must default-export the result of definePlugin: the loader only recognizes that',
    uses: `  // Every capability used. Optional dependencies are wrapped in optional(): an absent one does not block activation and is
  // attached when it arrives`,
    loaded: 'Plugin loaded',
    capabilities: {
      tool: 'Register AI tools',
      command: 'Register slash commands',
      page: 'A WebUI page',
      frame: 'A WebUI page with its own frontend (see "Plugin frontend" below)',
      sessionFields: 'Read per-session settings per session',
      document:
        "Read only this plugin's section of the host configuration, as the global layer of the per-session settings",
    },
    bullet: (what, uses, pkg) => `- ${what} (\`${uses}\`, descriptor imported from \`${pkg}\`)`,
    usage: {
      tool: `(Say what to ask for so that the tool is used, with an example or two; for groups and private chats, say which tool
group to turn on first in the session settings: tools without a group are under "Other".)`,
      command: '(List the commands, such as `/hello`: what each one does and who can use it.)',
      webui: `(Say what the page is called and what people can see and do on it. It opens from Pages or from the details of this
plugin.)`,
      sessionSetting: `(Say which settings people change often and what changing them does, using the names shown in the interface; for those
that can be set per session, say that they can be set in the session settings.)`,
    },
    readme: ({ a, usage, usesLine, bullets, other }) => `# ${a.displayName}

(Say what the plugin lets its users do and when it helps, in one to three sentences. The plugin market and the plugin details
page show this README, so its readers are users. Before publishing, replace the notes in parentheses above "Development" with
real text and delete the sections that have nothing to say.)

## Before you start

(Say what to fill in after installing and where to get it, such as an account or a key; what else to install, such as a browser,
a database or model files; and which systems are supported.)
${usage && `\n## How to use it\n\n${usage}\n`}
## Good to know

(Say which external service the data goes to and whether it costs money; whether the plugin runs commands, changes or deletes
files, or sends messages on the user's behalf; where its data is kept and whether it stays after the plugin is disabled; and
which plugin has to be installed with it, or which one it is an alternative to.)

To install it, search for \`${a.packageName}\` in the plugin market of the WebUI and choose Install.

## Development

An Aalis plugin skeleton generated by \`create-aalis-plugin\`.

### Build

\`\`\`bash
npm install
npm run build
\`\`\`

### Install into an Aalis project

In the Aalis project directory, use one of:

\`\`\`bash
npm install --install-links <path of this directory>   # then add install-links=true to the project's .npmrc, or the next npm install turns it back into a symlink
npm install <.tgz made by npm pack in this directory>  # run npm pack in this directory first
npm install ${a.packageName}                 # after publishing to npm
\`\`\`

It cannot be installed as a symlink: the \`@aalis/core\` in the devDependencies of this directory would become a second copy in the process, and the plugin would be refused.
After installing, restart the instance or use Rescan plugin folders in the WebUI plugin area to load the plugin.

Discovery relies on \`"keywords": ["aalis-plugin"]\` in package.json (the scaffold adds it; do not remove it).
Plugins are enabled by default; to disable one, add its package name to the top-level \`disabledPlugins\` array of \`aalis.config.yaml\`.
The plugin configuration goes in the \`plugins."${a.packageName}"\` section; there is no \`enabled\` switch. If you declare a
\`configSchema\` for the plugin, it defines the keys and fields (fields outside the schema are trimmed on start).
To read the configuration, install \`@aalis/schema-config\` (>=0.15.0), define the schema with \`defineConfig\` and call
\`parseConfig(schema, config.use, logger.use)\` at the start of apply. Both \`config\` and \`logger\` go into uses;
read only the parsed result afterwards. Reject wrong values of fields such as addresses and startup arguments with \`onInvalid: 'error'\`.
${
  a.features.sessionSetting
    ? `
Fields with \`session\` can be set per session (the greeting in this template): the host does not pass them to \`config\`, and
\`parseConfig\` does not produce them; call \`sessionFields.use.fields(configSchema, { config, document, logger })\` once in apply for a
reader and read per session with \`fields.get(session id, { platform: entry platform })\`. Without the session settings plugin
the reader only takes the values in the plugin configuration.
`
    : ''
}
### Languages

Text shown to people is in \`src/texts.ts\`; the translation into the other language is in \`src/locales/${other}.ts\`.
After changing the source text or adding keys, run \`npm test\` (\`checkTexts\` checks the dictionary).
See the [languages guide](${I18N_GUIDE_URL}) on the documentation site for the full picture.

### Extension points

The entry is \`export default definePlugin({ uses, apply })\`. Services in use are imported as descriptors and listed in
\`uses\` (this template matches \`src/index.ts\`):

\`${usesLine}\`

${bullets && `${bullets}\n\n`}Open \`src/index.ts\` and change it as needed.
${
  a.features.webui === 'frame'
    ? `
### Plugin frontend

The page has its own frontend: \`webui/\` holds a static page that the host draws in an isolated frame on the page in the plugin
details. It has a different origin from the host page and no login state; it reaches the host's data and actions only by calling
the data sources and actions declared in \`src/index.ts\` through the host. It can use the network: styles, fonts, images and
data requests from other sites are allowed; scripts are only the files packed in \`webui/\`, inline scripts in the page do not
run, and the frame cannot embed other pages.

- \`webui/index.html\` is the entry and links the host's style baseline \`/frames/_base/frame.css\` (it follows the host theme);
  \`webui/main.js\` handshakes through the host's helper \`/frames/_base/frame.js\`, reads the data source \`items\` and calls
  the action \`remove\`. Neither needs a build.
- The text of buttons and status comes from \`src/texts.ts\` through \`frame.t\` (the host can only hand it over because the server
  side imports it) and shows in the language of the host interface; the helper sets \`<html lang>\` to the chosen language.
- The \`files\` of \`package.json\` include \`webui\`, so it is packed when publishing.
- There is one document: switching inside the page uses in-memory state only and does not change the address; links are opened
  by the host through \`frame.open({ url })\`; confirmation is left to the action's \`effect\`; untrusted text (group members'
  nicknames and messages, page titles) is inserted with \`textContent\`, never as HTML.
- Page width: plugin pages follow the main area, the session panel is about 340 pixels and phones 390 pixels; lay out by the
  container width, use rem for sizes and 44 pixels for touch targets.

See the "Plugin frontend" section of api-webui in the Aalis docs for the contract.
`
    : ''
}`,
  },
};

// 仅在作为 CLI 直接执行时运行 main；被 import（单测纯函数）时不自动跑。
// 用 realpath 比较两侧：经 .bin 软链调用时 argv[1] 是软链路径，直接比 import.meta.url 会不相等。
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
