// node:fs/node:path 用于发现前端 dist 静态目录（位于工作区外部）与写数据目录 run 目录下的运行文件，
// 已在 biome.json noRestrictedImports 中作为基础设施例外列出。

import { Buffer } from 'node:buffer';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import type { IncomingMessage, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { approvals } from '@aalis/api-approval';
import { commands } from '@aalis/api-commands';
import { contributions } from '@aalis/api-contributions';
import { servicesBySeat } from '@aalis/api-doctor';
import { events } from '@aalis/api-events';
import { DEFAULT_APP_NAMES, hostPaths } from '@aalis/api-host-paths';
import { i18n } from '@aalis/api-i18n';
import { llm, modelRefOf, resolveLLMModel } from '@aalis/api-llm';
import { messageArchive } from '@aalis/api-message-archive';
import { network } from '@aalis/api-network';
import { packageManager } from '@aalis/api-package-manager';
import { aggregatePlatformDetails, type PlatformConnection, platform } from '@aalis/api-platform';
import { processService } from '@aalis/api-process';
import { sessionManager } from '@aalis/api-session-manager';
import { sessionProtocol } from '@aalis/api-session-protocol';
import { isStorageNotFound, storage } from '@aalis/api-storage';
import { tools } from '@aalis/api-tools';
import {
  CLIENT_TEXTS_FILE,
  type ErrorResponse,
  logMatcher,
  type OkResponse,
  type OptionDetail,
  type PluginTheme,
  parseTheme,
  type ServiceListResponse,
  type WebUIService,
  webuiClient,
  webuiServer,
} from '@aalis/api-webui';
import {
  type BoundOf,
  config,
  definePlugin,
  hostConfig,
  hostLogs,
  hostRestart,
  lifecycle,
  logger,
  optional,
  type PreferenceScope,
  pluginSource,
  pluginsService,
  provide,
  type ServiceView,
  services,
} from '@aalis/core';
import { type ConfigOf, configError, defineConfig, parseConfig } from '@aalis/schema-config';
import {
  asText,
  isTextError,
  registerCatalogEntry,
  type TextRef,
  textLines,
  textOf,
  toSource,
} from '@aalis/schema-i18n';
import type { LogEntry } from '@aalis/schema-log';
import type { OutgoingMessage } from '@aalis/schema-message';
import express from 'express';
import { type WebSocket, WebSocketServer } from 'ws';
import { ADMIN_PATH, createAdminChannel } from './admin-channel.js';
import { blockedStatus, createAttention, runtimeConfigOf } from './attention.js';
import { createAuthSystem, openBrowser, ownerIdentity } from './auth.js';
import { collectLocalPackageDeps, type DiscoveryEnv, discoverClients, pickFreshClients } from './client-discovery.js';
import { CLIENT_SWITCH_SCRIPT, clientSwitchTexts, renderClientSwitchPage } from './client-switch-page.js';
import { pageLanguageOf, withAppName, withPageLanguage } from './html.js';
import { createLayoutStore } from './layout.js';
import { createLocalizer } from './localize.js';
import { parseLogFilter } from './logs.js';
import { createPageFiles } from './page-files.js';
import { createPageRegistry } from './pages.js';
import { route } from './route.js';
import { registerFileRoutes } from './routes/files.js';
import { registerFrameRoutes } from './routes/frames.js';
import { frameTexts, interfaceLanguage, registerI18nRoutes } from './routes/i18n.js';
import { installedPackageJson, localPackageLookup, registerMarketplaceRoutes } from './routes/marketplace.js';
import { registerMediaRoutes } from './routes/media.js';
import { registerPageRoutes } from './routes/pages.js';
import { registerPluginRoutes, reportSaveFailure, saveAfterApply } from './routes/plugins.js';
import { registerProxyRoutes } from './routes/proxy.js';
import { acceptSessionSocket, SESSION_PATH } from './session-transport.js';
import { t } from './texts.js';
import { createWsHeartbeat } from './ws-heartbeat.js';

// ===== 插件元数据 =====

const name = '@aalis/plugin-webui-server';

// 按宿主身份记打开记录：插件重载保留，新 App 独立；弱引用不延长宿主寿命。
const browserOpenedFor = new WeakSet<object>();

/**
 * fixed 模式的 token 最短长度。持有 token 就是 owner，带 cookie 的请求又不限速（见 auth.ts 的登录限速），
 * 防猜靠的是 token 本身够长：32 个十六进制字符是 128 位
 */
const FIXED_TOKEN_MIN_LENGTH = 32;

/** 随机生成的登录口令：24 字节，写成十六进制 */
const randomToken = () => Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString('hex');

/** 扫描发现、由本插件代登记的前端的优先级：低于插件主动提供的（缺省 0），主动覆盖默认胜出 */
const DISCOVERED_CLIENT_PRIORITY = -1;

/** 文档级 CSP */
const DOCUMENT_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' blob: data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
].join('; ');

/** 请求体解析（express.json）的拒绝按 type 给的整句；别的 type 给 badRequest */
const BODY_REJECTIONS: Readonly<Record<string, TextRef>> = {
  'entity.too.large': t('bodyTooLarge'),
  'entity.parse.failed': t('bodyNotJson'),
  'charset.unsupported': t('bodyEncoding'),
  'encoding.unsupported': t('bodyEncoding'),
};

const configSchema = defineConfig({
  port: {
    type: 'number',
    label: t('portLabel'),
    default: 3000,
    integer: true,
    min: 0,
    max: 65535,
    onInvalid: 'error',
    description: t('portDescription'),
  },
  host: {
    type: 'string',
    label: t('hostLabel'),
    default: '127.0.0.1',
    pattern: '\\S',
    onInvalid: 'error',
    description: t('hostDescription'),
  },
  autoOpen: {
    type: 'boolean',
    label: t('autoOpenLabel'),
    default: true,
    onInvalid: 'error',
    description: t('autoOpenDescription'),
  },
  tokenMode: {
    type: 'select',
    label: t('tokenModeLabel'),
    default: 'persist',
    onInvalid: 'error',
    secret: false,
    options: [
      { label: t('tokenEphemeral'), value: 'ephemeral' },
      { label: t('tokenPersist'), value: 'persist' },
      { label: t('tokenFixed'), value: 'fixed' },
    ],
    description: t('tokenModeDescription'),
  },
  fixedToken: {
    type: 'string',
    label: t('fixedTokenLabel'),
    default: '',
    onInvalid: 'error',
    secret: true,
    description: t('fixedTokenDescription', { min: FIXED_TOKEN_MIN_LENGTH }),
  },
  marketplaceRegistry: {
    type: 'string',
    label: t('registryLabel'),
    default: 'https://registry.npmjs.org',
    format: 'base-url',
    onInvalid: 'error',
    description: t('registryDescription'),
  },
  // 活跃前端不在此配置：前端即 `webui-client` 服务的多 provider，活跃者由「服务偏好」
  // （servicePreferences['webui-client']）决定——在 WebUI 设置「系统」的服务偏好里切换。
});

// ===== 配置 =====

type WebUIConfig = ConfigOf<typeof configSchema>;

// ===== 插件入口 =====

/**
 * 本地包扫描目录：安装集（host-paths 的 `app`）下的 `packages/` 与 `node_modules/@aalis`，与插件加载器读的是同一处。
 * 宿主不提供 host-paths 时没有可扫的目录。
 *
 * **不可按本文件位置推算**（如 `resolve(dirname(import.meta.url), '../../')`）：那是个位置
 * 假设，只在 webui-server 恰好躺在 `<根>/packages/<包>/dist` 时成立。装进用户项目后它解析成
 * `<proj>/node_modules/@aalis`，与第二条重合、退化成同一目录扫两遍，而**用户自己的
 * `packages/` 从来不在范围内** —— 「私有插件放 packages/、第三方插件从 npm 装」这种混合
 * 形态下，本地插件在市场里将不可见。
 */
function localScanDirs(appDir: string | undefined): string[] {
  return appDir ? [join(appDir, 'packages'), join(appDir, 'node_modules', '@aalis')] : [];
}

// 被管对象一律 optional：webui 是管理面，任何被管对象缺席都只该让对应页面降级，不该把整个控制台拖进 pending。
// storage 是必需：登录令牌存在里面，监听、自动打开、写 access.txt 与第一个请求的认证之前都要读回。storage 的提供者重载时
// 本插件跟着重起，连接全部断开、页面登记表清空（登记门面随后重挂），网页自动重连。
// events 不能必需：总线由插件提供、可以在管理页停用，required 的话停用它本插件随之下线，停用又已写进配置，只能手改配置文件
// 救回。监听经归属表登记，总线不在时留着，回来后补挂。
// network 是必需：HTTP 监听经它开，在管理页停用网络服务时本插件随之下线
const uses = {
  events: optional(events),
  logger,
  lifecycle,
  config,
  provide,
  services,
  hostConfig: optional(hostConfig),
  /** 日志页的历史（/api/logs/*）与 /admin 上的实时推送 */
  logs: optional(hostLogs),
  paths: optional(hostPaths),
  /** 设置页的重启按钮（POST /api/restart）；宿主不提供重启时回 500 */
  restart: optional(hostRestart),
  plugins: optional(pluginsService),
  source: optional(pluginSource),
  packageManager: optional(packageManager),
  storage,
  network,
  commands: optional(commands),
  // platform 既被本插件提供又被平台页枚举：required 会让激活等一个由自己提供的服务
  platform: optional(platform),
  process: optional(processService),
  /** /session 的连接接到它；每条连接到达时现取，不在时关闭连接并写明原因。会话文件的下载请它核验句柄 */
  sessionProtocol: optional(sessionProtocol),
  /** 登记 webui 审批面：/session 连接上的在场上报与应答记在这个登记身份名下 */
  approvals: optional(approvals),
  /** 会话面板：调用前核会话存在、按会话种类判断适用的页面 */
  sessions: optional(sessionManager),
  tools: optional(tools),
  llm: optional(llm),
  /** 插件经贡献点 webui:theme 提供的主题（GET /api/themes） */
  contributions: optional(contributions),
  /** 发往 WebUI 自己会话的出站消息经它的 recordOutbound 记进会话历史，记成了才算送达 */
  archive: optional(messageArchive),
  /** 回应里的文字对象按全局层的语言渲染（localize.ts）；缺席时按原文 */
  i18n: optional(i18n),
};
type Caps = BoundOf<typeof uses>;

export default definePlugin({
  name,
  displayName: t('displayName'),
  subsystem: 'platform',
  configSchema,
  uses,
  apply: startWebuiServer,
});

async function startWebuiServer(caps: Caps): Promise<void> {
  const { events, logger, lifecycle, provide, services } = caps;
  const uiConfig: WebUIConfig = parseConfig(configSchema, caps.config.use, logger.use);

  // 创建 storage gateway；所有文件读写（token、访问凭据、媒体与会话文件）都走这里
  const storage = caps.storage.use;
  // 给人看的文字按全局层的语言渲染（localize.ts）：回应、登录页与恢复页、access.txt
  const localizer = createLocalizer(caps.i18n, logger.use);
  /** 应用名与显示名：宿主经 host-paths 给出，不提供时按缺省 */
  const names = caps.paths.present ? caps.paths.use : DEFAULT_APP_NAMES;
  /** 多语言路由与插件前端的字典要的：i18n、语言包的来源与全局层的语言链 */
  const i18nDeps = { i18n: caps.i18n, contributions: caps.contributions, localizer };

  // ---- Token 解析 ----
  // - ephemeral：每次激活随机生成，进程重启、插件重载都换
  // - persist：首次生成后写入 storage data:/webui/token，重启复用（默认）
  // - fixed：使用 fixedToken 配置项，至少 FIXED_TOKEN_MIN_LENGTH 个字符；为空时降级为 persist
  // 所有模式都会写出 data:/webui/access.txt 便于查找访问 URL
  // 两个文件都是凭据，按凭据写（只给本机用户读，0600）
  const tokenFileUri = 'data:/webui/token';
  const accessFileUri = 'data:/webui/access.txt';
  const fixedToken = uiConfig.tokenMode === 'fixed' ? uiConfig.fixedToken.trim() : '';
  if (fixedToken && fixedToken.length < FIXED_TOKEN_MIN_LENGTH) {
    throw configError(t('tokenTooShort', { min: FIXED_TOKEN_MIN_LENGTH, length: fixedToken.length }));
  }
  let authToken = fixedToken || randomToken();
  /** 实际的口令模式：fixed 而 fixedToken 为空的按 persist */
  let tokenMode: 'ephemeral' | 'persist' | 'fixed' = fixedToken
    ? 'fixed'
    : uiConfig.tokenMode === 'ephemeral'
      ? 'ephemeral'
      : 'persist';
  // 本激活自己发起、没有请求在等的写 access.txt（开始监听时写，一次激活至多一次），与在换着的口令（见「看与换口令」）：关闭时
  // 等它们落定。停机、停用或重载返回之后本实例不再往数据目录里写，接手的实例写下的 access.txt、token 文件与运行文件也不会被
  // 旧实例晚到的一次盖掉
  let accessWrite: Promise<void> | undefined;
  /**
   * 口令变更一次一个：换新与改成固定排进同一条队，上一次做完、回执写好（成没成）才开始下一次。存进 token 文件、改配置、认证换认、
   * 改写 access.txt 与运行文件不交错，回执写的是这一次做完时的口令与模式。轮到时本次激活已经开始关的回 503、不做：关监听不掐断
   * 已在处理的请求（例如关之前已过访问闸、还在等请求体的），它们照样会排进来。再核发起的请求此刻还认不认：它带的口令可能
   * 已被排在前面的换掉，不认的回 401、不做
   */
  let tokenChange: Promise<unknown> = Promise.resolve();
  function queueTokenChange(
    req: Pick<IncomingMessage, 'headers'>,
    res: express.Response<ErrorResponse>,
    change: () => Promise<void>,
  ): Promise<void> {
    const queued = tokenChange.then(async () => {
      if (lifecycle.use.signal.aborted) res.status(503).json({ error: t('tokenChangeStopping') });
      else if (auth.authed(req)) await change();
      else res.status(401).json({ error: t('unauthenticated') });
    });
    tokenChange = queued.catch(() => {});
    return queued;
  }
  // 运行文件：本机的客户端据它找到这个实例，内容是地址与带着就算已认证的 Cookie 串。开始监听时写，换口令时重写，关闭时删；
  // 内容已不是这次写的（别的 WebUI 服务实例后来写了它）就留着
  const runFile = caps.paths.present ? join(caps.paths.use.run, 'webui.json') : undefined;
  /** 写下的内容，没写成时为 undefined */
  let runFileWrite: Promise<string | undefined> | undefined;
  // 最先登记、最后执行：开始关之前轮到的口令变更都做完，之后轮到的不做（见 queueTokenChange），这时再删运行文件，删掉之后
  // 本实例不再写它
  lifecycle.use.onDispose(async () => {
    await Promise.all([accessWrite, tokenChange]);
    const written = await runFileWrite;
    if (runFile === undefined || written === undefined) return;
    try {
      if ((await readFile(runFile, 'utf-8')) === written) await rm(runFile);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT')
        logger.use.warn(`删运行文件失败: ${(err as Error).message}`);
    }
  }, '等访问凭据落盘，删运行文件');

  /**
   * 写运行文件，交回写下的内容，没写成时为 undefined。按凭据写（0600）：先写随机名的临时文件再改名盖过去，读的一方读不到写了
   * 一半的
   */
  async function writeRunFile(file: string, url: string): Promise<string | undefined> {
    const content = `${JSON.stringify({ url, cookie: auth.cookie })}\n`;
    const staging = `${file}.${crypto.randomUUID()}`;
    try {
      await mkdir(dirname(file), { recursive: true, mode: 0o700 });
      await writeFile(staging, content, { mode: 0o600, flag: 'wx' });
      await rename(staging, file);
      return content;
    } catch (err) {
      logger.use.warn(`运行文件 ${file} 没能写入，本机的客户端找不到这个实例: ${(err as Error).message}`);
      await rm(staging, { force: true }).catch((cleanup: Error) =>
        logger.use.warn(`删运行文件的临时文件 ${staging} 失败: ${cleanup.message}`),
      );
      return undefined;
    }
  }

  /** 一键登录的地址：access.txt 与自动打开浏览器都用它 */
  const loginUrl = (url: string) => `${url}?token=${encodeURIComponent(auth.token)}`;

  /** 返回是否真的写成了：调用方据此决定能不能宣称「凭据已写入」。说明行按全局层的语言写 */
  async function writeAccessFile(url: string): Promise<boolean> {
    const lines = textLines([
      t('accessTitle', { app: names.displayName }),
      t('accessGenerated', { time: new Date().toISOString() }),
      t('accessMode', { mode: tokenMode }),
      '',
      `URL: ${url}`,
      `Token: ${auth.token}`,
      t('accessLogin', { url: loginUrl(url) }),
      '',
      t('accessHint'),
    ]);
    try {
      await storage.writeFile(accessFileUri, `${localizer.render(lines)}\n`, { secret: true });
      return true;
    } catch (err) {
      logger.use.warn(`写入访问文件失败: ${(err as Error).message}`);
      return false;
    }
  }

  // persist：监听、自动打开、写 access.txt 与第一个请求的认证都用持久化的那份（浏览器里 30 天的 cookie 就是它），这里先读回，
  // 没有就写下这次生成的
  // token 重新生成后旧页面失效，即使同一 App 已打开过，也要给出新的登录页。
  let tokenFresh = fixedToken === '';
  /** persist 的 token 存进了 storage，重启沿用 */
  let tokenPersisted = false;
  if (tokenMode === 'persist') {
    const existing = await storage.readFile(tokenFileUri, 'utf-8').then(
      raw => (typeof raw === 'string' ? raw : raw.toString('utf-8')).trim(),
      () => '', // 不存在或读不了
    );
    if (existing) {
      authToken = existing;
      tokenFresh = false;
      tokenPersisted = true;
      // 读回的照样按凭据重写一遍：文件原先的权限（别处拷来、按默认权限写下的）一律收紧
      await storage
        .writeFile(tokenFileUri, existing, { secret: true })
        .catch((err: Error) => logger.use.warn(`token 文件没能按凭据重写，别的系统用户可能读得到它: ${err.message}`));
    } else {
      try {
        await storage.writeFile(tokenFileUri, authToken, { secret: true });
        tokenPersisted = true;
      } catch (err) {
        logger.use.warn(`持久化 token 失败，本次仍可使用但重启会再生成: ${(err as Error).message}`);
      }
    }
  } else {
    // token 文件只在一直是 persist 时有效：改模式（经配置或改成固定的接口）都按新配置重载，离开 persist 的就是这一次激活。留着它，
    // 之后回到 persist（含 fixed 而 fixedToken 留空）会读回离开之前的口令，泄露过、已经换掉的口令与带着它的 cookie 又能登录。
    // 删不掉（不存在的不算）就不起、写明原因：不在别的模式下照常服务而留着它，这次离开不生效，由 owner 删掉它或修好数据目录
    await storage.delete(tokenFileUri).catch((err: unknown) => {
      if (isStorageNotFound(err)) return;
      throw new Error(
        `token 文件 ${tokenFileUri} 删不掉，WebUI 不起：它存着 persist 模式的口令，留着的话改回 persist 会读回它（${(err as Error).message}）`,
        { cause: err },
      );
    });
  }
  // 读写 token 期间本实例可能已被定下要关（reload、disable、unload）：不再往下登记与监听，否则它成了占着端口的旧实例，
  // 接手的新实例 listen 报 EADDRINUSE，禁用之后端口照样应答
  lifecycle.use.signal.throwIfAborted();
  /** 实际监听的端口，开始监听时取定，之前没有：登录 cookie 的名字并进它（开始监听之后才有请求，认证取它时一定有） */
  let listenPort: number | undefined;
  const auth = createAuthSystem(authToken, localizer, names, () => listenPort!);

  const expressApp = express();
  // 回应里的文字按全局层的语言渲染：中间件最早挂上，之后的路由与中间件回的 JSON 都经过它
  expressApp.use(localizer.middleware);
  // 文档级 CSP：脚本只许同源，样式放开内联（Mermaid 的输出带内联样式），图片只认同源与本地生成的；不许被别的页面嵌入。
  // 每个响应都带上，前端的 HTML、登录页与恢复页都在其中；媒体路由另设更严的沙箱，插件前端的文件另设框架 CSP
  expressApp.use((_req, res, next) => {
    res.setHeader('Content-Security-Policy', DOCUMENT_CSP);
    next();
  });
  // 插件前端的文件：注册在认证之前，凭页面登记时的 token 取，不看 cookie
  registerFrameRoutes(expressApp, token => pages.frameDir(token));
  auth.install(expressApp);
  // 请求体解析在认证之后：没登录的请求不读、不解析请求体。解析完再过一次访问闸：等请求体可能要几分钟，期间口令可能已换，放行时
  // 带的旧口令不再算数。之后登记的路由都经过它们
  expressApp.use(express.json({ limit: '10mb' }), auth.gate);
  /** 开始监听之后的服务端，关闭时关掉；监听失败时没有 */
  let listened: Server | undefined;
  // 一个 WebSocketServer 接全部端点，连接按路径分给各自的处理，认证对各端点一样。升级请求经网络服务的监听交来（见文末开始
  // 监听那一段），主机名与来源已由它核对
  const wsPaths = new Set([SESSION_PATH, ADMIN_PATH]);
  const wsPath = (req: IncomingMessage) => (req.url ?? '').split('?')[0];
  const approvalSurface = caps.approvals.use.registerSurface('webui');
  const wss = new WebSocketServer({
    noServer: true,
    verifyClient: (info, cb) => {
      if (!auth.authed(info.req)) cb(false, 401, 'unauthenticated');
      else if (!wsPaths.has(wsPath(info.req))) cb(false, 404);
      else cb(true);
    },
  });
  // 日志按插件筛时用登记表分开后缀实例与插件分出的子作用域
  const matchLogs = logMatcher(
    instance => (caps.plugins.present ? caps.plugins.use.getPlugin(instance) : undefined) !== undefined,
  );
  const admin = createAdminChannel(logger.use, matchLogs);
  /** 打开着的 /session 连接：webui 平台的连接状态按它数 */
  const sessionSockets = new Set<WebSocket>();
  // 半开连接回收：清理只挂 'close' 时，睡眠/断网的客户端永远等不到事件，
  // 日志广播持续往死连接的发送缓冲堆数据。详见 ws-heartbeat.ts。
  const heartbeat = createWsHeartbeat<WebSocket>({
    onStale: ws => logger.use.debug(`WebUI 客户端心跳超时，回收半开连接 (bufferedAmount=${ws.bufferedAmount})`),
    onError: (_ws, err) => logger.use.warn(`WebUI 客户端连接错误: ${err.message}`),
  });

  // ---- 看与换口令（要登录；持有口令就是 owner）----
  // 换新：ephemeral 与 persist 模式当场换成新的随机口令，persist 的先存进 token 文件（存不进去就不换）；fixed 模式的口令在配置里，
  // 不换，回 409。改成固定：写进本实例的配置，宿主按新配置重载本插件，新的一次激活用它；宿主受理了就回执、不等重载做完，本实例
  // 关掉之前也换成新口令与固定模式。两种排进同一条队（见 queueTokenChange）。换了之后旧口令立即失效：认证只认新的，开着的连接全部
  // 断开，页面重连时查到没登录、回到登录页。回执带上新口令的登录 cookie：发起换口令的页面不用再登录
  /** access.txt 与运行文件里写的地址：开始监听之后才有 */
  let listenUrl: string | undefined;
  route(expressApp, 'GET /api/auth/token', (_req, res) => {
    res.json({ token: auth.token, mode: tokenMode });
  });
  route(expressApp, 'POST /api/auth/token/regenerate', async (req, res) => {
    const next = randomToken();
    await queueTokenChange(req, res, async () => {
      // 排到了才看模式：排在前面的可能把此刻的口令改成了固定，带着它的照样认，模式已是 fixed
      if (tokenMode === 'fixed') {
        res.status(409).json({ error: t('tokenPinned') });
        return;
      }
      if (tokenMode === 'persist') {
        try {
          await storage.writeFile(tokenFileUri, next, { secret: true });
        } catch (err) {
          res.status(500).json({ error: t('tokenNotSaved', { error: textOf(err) }) });
          return;
        }
      }
      auth.setToken(next);
      for (const ws of wss.clients) ws.close(1008, '登录口令换了');
      if (listenUrl !== undefined) {
        // 开始监听时写的两个文件是旧口令：等它们写完再写，免得晚到的盖掉新的。口令变更一次一个，此外没有别的在写
        await Promise.all([accessWrite, runFileWrite]);
        await writeAccessFile(listenUrl);
        if (runFile !== undefined) {
          runFileWrite = writeRunFile(runFile, listenUrl);
          await runFileWrite;
        }
      }
      auth.grant(res);
      res.json({ token: next, mode: tokenMode });
    });
  });
  route(expressApp, 'POST /api/auth/token/fixed', async (req, res) => {
    const next = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
    if (next.length < FIXED_TOKEN_MIN_LENGTH) {
      res.status(400).json({ error: t('tokenTooShort', { min: FIXED_TOKEN_MIN_LENGTH, length: next.length }) });
      return;
    }
    if (!caps.hostConfig.present) {
      res.status(503).json({ error: t('noHostConfig') });
      return;
    }
    const doc = caps.hostConfig.use;
    const self = lifecycle.use.id;
    await queueTokenChange(req, res, async () => {
      const result = await doc.applyPluginConfig(self, {
        ...doc.getPluginConfig(self),
        tokenMode: 'fixed',
        fixedToken: next,
      });
      if (result.status === 'refused') {
        res.status(409).json({ error: t('refused', { instance: self, action: 'config' }) });
        return;
      }
      tokenMode = 'fixed';
      auth.setToken(next);
      auth.grant(res);
      if (result.saveError !== undefined) {
        reportSaveFailure(res, result.saveError, 'reload');
        return;
      }
      res.json({ token: next, mode: 'fixed' });
    });
  });

  // 前端静态文件托管：前端包不是插件（无 apply，纯静态资源），托管权在本插件——
  // 开门时由 client-discovery 按 `aalis.client` 标记发现候选，本插件把每个候选注册成
  // 一条 webui-client 服务 provider，再由服务解析（偏好 > 优先级 > 位次）定出活跃前端。
  let clientDist = '';
  let staticMiddleware: express.RequestHandler | null = null;

  function mountStaticDir(dir: string): void {
    if (existsSync(dir)) {
      // 目录请求不自动查找入口文件，显式入口路径在分派时跳过静态中间件
      staticMiddleware = express.static(dir, { index: false });
      logger.use.info(`前端静态目录: ${dir}`);
      registerClientTexts(join(dir, CLIENT_TEXTS_FILE));
    } else {
      staticMiddleware = null;
      logger.use.warn(`前端目录不存在: ${dir}`);
    }
  }

  /**
   * 前端随它带的字典（api-webui 的 CLIENT_TEXTS_FILE）登记进服务进程的目录：「翻译」页列得出它们，语言包作者拿得到原文指纹。
   * 目录没有删除，换掉的前端的字典留着。没有这个文件的前端照常挂载；读不出、不是数组时不登记，有条目不合格时合格的照登，都告警
   */
  function registerClientTexts(file: string): void {
    if (!existsSync(file)) return;
    let entries: unknown;
    try {
      entries = JSON.parse(readFileSync(file, 'utf-8'));
    } catch (err) {
      logger.use.warn(`前端的字典 ${file} 读不出，没有登记:`, err);
      return;
    }
    if (!Array.isArray(entries)) {
      logger.use.warn(`前端的字典 ${file} 不是数组，没有登记`);
      return;
    }
    const refused = entries.filter(entry => !registerCatalogEntry(entry)).length;
    if (refused > 0) logger.use.warn(`前端的字典 ${file} 里有 ${refused} 条不合格，没有登记`);
  }

  // 已发现的前端候选（开门时填充，逐个注册为 webui-client 服务 provider）。
  const clientCandidates: ReturnType<typeof discoverClients> = [];
  /**
   * 候选 id → 它那条 webui-client provider 的注销句柄。
   *
   * 单独一张表而不是往 ClientCandidate 上加字段：那个类型是 client-discovery 的产出契约，
   * 「怎么注销」是本文件的注册细节，不该反向污染它。核对时只从数组里删掉候选是不够的——
   * 服务池里那条 provider 还在，仍可能被解析到一个已删除的目录。
   */
  const clientProviderDisposers = new Map<string, () => void>();
  /** 当前活跃前端目录 = 解析后的 webui-client 服务（servicePreferences 偏好 > 优先级 > 位次）。 */
  function currentClientDir(): string | undefined {
    // 动态查而不写进 uses：条目多由本插件代前端包登记，声明它会让本插件的按插件偏好也改到选择，静态目录的重挂只跟全局偏好
    return services.use.get(webuiClient)?.getClientDir();
  }
  /** 提供者一家不剩、托管的仍是最后挂上的那个目录：刚变成这样时告警一次 */
  let orphaned = false;
  /** 开门之后取当前活跃前端目录；一家不剩时照旧托管原来的目录，不换成 404 */
  function activeClientDir(): string | undefined {
    const dir = currentClientDir();
    if (!dir && clientDist && !orphaned)
      logger.use.warn(`已没有前端提供者（webui-client），仍在托管最后挂上的前端目录: ${clientDist}`);
    orphaned = !dir;
    return dir;
  }
  /**
   * 活跃前端可能变了时调用（改或清除 webui-client 的服务偏好、摘掉已不在的前端包、插件上线或下线换了胜者）：重挂当前活跃前端，
   * 经 /admin 推 client.reload 让页面整页重载，换前端不重启进程。
   */
  function remountActiveClient(): void {
    const dir = activeClientDir();
    if (dir) {
      clientDist = dir;
      mountStaticDir(dir);
    }
    admin.send({ type: 'client.reload' });
  }

  // 动态静态文件中间件（支持运行时切换前端）
  expressApp.use((req, res, next) => {
    if (staticMiddleware && req.path !== '/index.html') {
      staticMiddleware(req, res, next);
    } else {
      next();
    }
  });

  // ---------- REST API ----------

  // ---------- 插件管理 + 全局配置 ----------
  // fs 扫描 env：discoverClients（开门时）与市场「已装」兜底共用一份，避免两处重复。
  const fsScanEnv = {
    existsSync,
    readdirSync: (p: string) => {
      try {
        return readdirSync(p);
      } catch {
        return [];
      }
    },
    readJson: (p: string) => {
      try {
        return JSON.parse(readFileSync(p, 'utf-8'));
      } catch {
        return undefined;
      }
    },
    join: (...parts: string[]) => resolve(...parts),
  };
  // 市场「已装」判定、依赖图、插件列表的版本与前端候选发现共用这一份扫描目录（pnpm 工作区下 require.resolve
  // 从仓库根解析不到工作区包，只能扫盘）。每请求懒扫，量小。host-paths 由宿主在根上提供，不会中途换。
  const appDir = caps.paths.present ? caps.paths.use.app : undefined;
  const scanDirs = localScanDirs(appDir);
  registerPluginRoutes(expressApp, {
    restart: caps.restart,
    plugins: caps.plugins,
    source: caps.source,
    hostConfig: caps.hostConfig,
    tools: caps.tools,
    commands: caps.commands,
    services: services.use,
    self: lifecycle.use.id,
    dataDir: caps.paths.present ? caps.paths.use.data : undefined,
    versions: () => {
      if (!appDir) return () => undefined;
      const lookup = localPackageLookup(appDir, collectLocalPackageDeps(scanDirs, fsScanEnv));
      return name => lookup(name)?.version;
    },
    logger: logger.use,
  });
  // 页面：插件经 webui-server 的绑定接口登记，页面的数据源与动作、插件前端的文件、会话面板与布局记录的路由按这张登记表分派
  const pageFiles = createPageFiles();
  const pages = createPageRegistry({
    logger: logger.use,
    send: event => admin.send(event),
    sessions: caps.sessions,
    signFile: pageFiles.sign,
  });
  const layout = createLayoutStore(storage.own, logger.use);
  registerPageRoutes(expressApp, {
    registry: pages,
    layout,
    send: event => admin.send(event),
    logger: logger.use,
    texts: plugin => frameTexts(i18nDeps, plugin),
  });
  registerMarketplaceRoutes(
    expressApp,
    {
      logger: logger.use,
      plugins: caps.plugins,
      services: services.use,
      packageManager: caps.packageManager,
      appDir,
      network: caps.network.use,
    },
    uiConfig.marketplaceRegistry,
    () => collectLocalPackageDeps(scanDirs, fsScanEnv),
    () => discoverAndProvideClients(),
  );

  // 「需要处理」：插件故障与提示，界面的首页摘要、插件详情与标签页标题都读这一个列表
  const attention = createAttention({
    plugins: () => {
      const pm = caps.plugins.present ? caps.plugins.use : undefined;
      return pm
        ? blockedStatus({
            plugins: pm,
            bySeat: servicesBySeat(services.use),
            source: caps.source,
            doc: caps.hostConfig.present ? caps.hostConfig.use : undefined,
            runtimeConfig: runtimeConfigOf(services.use),
          })
        : [];
    },
    notices: pages.notices,
    send: event => admin.send(event),
  });
  route(expressApp, 'GET /api/attention', (_req, res) => {
    res.json({ items: attention.items() });
  });

  /** 按查询参数里的筛选读日志的历史回给前端，给了 before 时往前翻；筛选写法不对回 400 */
  const sendLogs = async (
    query: express.Request['query'],
    res: express.Response<LogEntry[] | ErrorResponse>,
    before?: number,
  ) => {
    const filter = parseLogFilter(query);
    if (!filter) {
      res.status(400).json({ error: t('logFilterInvalid') });
      return;
    }
    if (!caps.logs.present) {
      res.status(503).json({ error: t('noHostLogs') });
      return;
    }
    const limit = Math.min(Math.max(Number(query.limit) || 200, 1), 5000);
    res.json(await caps.logs.use.recent(limit, { before, match: matchLogs(filter) }));
  };
  // 日志的历史：最后 limit 条
  route(expressApp, 'GET /api/logs/tail', (req, res) => sendLogs(req.query, res));
  // 往前翻：seq 比 before 小的最后 limit 条
  route(expressApp, 'GET /api/logs/range', (req, res) => {
    const before = Number(req.query.before);
    if (!Number.isFinite(before)) {
      res.status(400).json({ error: t('logBeforeRequired') });
      return;
    }
    return sendLogs(req.query, res, before);
  });

  // 获取服务列表（含提供者信息）
  route(expressApp, 'GET /api/services', async (_req, res) => {
    const pluginMgr = caps.plugins.present ? caps.plugins.use : undefined;
    const pluginStatus = pluginMgr ? pluginMgr.getStatus() : [];
    const displayNameMap = new Map<string, string | TextRef>();
    for (const p of pluginStatus) {
      const name = asText(pluginMgr?.getPlugin(p.instanceId)?.definition.displayName);
      if (name) {
        displayNameMap.set(p.name, name);
        displayNameMap.set(p.instanceId, name);
      }
    }
    // 根激活归宿主：core 的内置服务与宿主登记的 host-config / plugin-source 都在这里（与市场依赖图同一标签）。
    // 别把内部 id 'root' 裸露给用户。
    displayNameMap.set('root', t('host'));

    const serviceNames = services.use.names();
    const detail: ServiceListResponse['services'] = {};

    for (const svcName of serviceNames) {
      // 枚举已按「偏好 > 优先级 > 位次」排序，附带 priority 字段；只取登记元数据，不取实例
      const entries = services.use.inspect(svcName);
      detail[svcName] = {
        providers: entries.map(e => ({
          contextId: e.contextId,
          displayName: displayNameMap.get(e.contextId),
          label: asText(e.label),
          priority: e.priority,
          exclusive: e.exclusive,
        })),
        preferred: services.use.preferred(svcName) ?? null,
      };
    }

    res.json({ services: detail });
  });

  /**
   * 改服务偏好，contextId 为 null 即清除：scope 不给 `for` 是全局偏好，给了是只对那个插件实例的本插件偏好。
   * 挑选规则：本插件偏好 > 全局偏好 > priority > 位次。偏好要跨重启保留就得写进文档（servicePreferences /
   * pluginServicePreferences），宿主没提供文档时不动运行态
   */
  const changePreference = async (
    svcName: string,
    contextId: string | null,
    scope: PreferenceScope,
    res: express.Response<OkResponse | ErrorResponse>,
  ) => {
    if (contextId !== null && !services.use.inspect(svcName).some(e => e.contextId === contextId)) {
      res.status(404).json({ error: t('noProvider', { service: svcName, id: contextId }) });
      return;
    }
    if (!caps.hostConfig.present) {
      res.status(503).json({ error: t('noHostConfigPreference') });
      return;
    }
    const host = caps.hostConfig.use;
    if (contextId === null) {
      services.use.unprefer(svcName, scope);
      host.removeServicePreference(svcName, scope);
    } else {
      services.use.prefer(svcName, contextId, scope);
      host.setServicePreference(svcName, contextId, scope);
    }
    // 切换前端：webui-client 是「前端」服务，全局偏好变更需重挂静态目录 + 通知客户端刷新。
    // 重挂与偏好同属内存态，必须在等落盘之前一起生效：save 拒绝时才不会留下「解析选 B、静态挂 A」。
    if (svcName === 'webui-client' && scope.for === undefined) remountActiveClient();
    if (!(await saveAfterApply(host, res, 'reload'))) return;
    res.json({ ok: true });
  };
  const preferredIn = (body: unknown, res: express.Response<ErrorResponse>) => {
    const id = (body as { contextId?: unknown } | undefined)?.contextId;
    const contextId = typeof id === 'string' ? id.trim() : '';
    if (!contextId) res.status(400).json({ error: t('contextIdRequired') });
    return contextId;
  };

  route(expressApp, 'POST /api/services/:name/prefer', async (req, res) => {
    const contextId = preferredIn(req.body, res);
    if (!contextId) return;
    await changePreference(String(req.params.name), contextId, {}, res);
  });
  route(expressApp, 'DELETE /api/services/:name/prefer', (req, res) =>
    changePreference(String(req.params.name), null, {}, res),
  );
  route(expressApp, 'POST /api/plugins/:instanceId/services/:name/prefer', async (req, res) => {
    const contextId = preferredIn(req.body, res);
    if (!contextId) return;
    const instanceId = String(req.params.instanceId);
    if (!caps.plugins.present || !caps.plugins.use.getPlugin(instanceId)) {
      res.status(404).json({ error: t('pluginMissing', { instance: instanceId }) });
      return;
    }
    await changePreference(String(req.params.name), contextId, { for: instanceId }, res);
  });
  route(expressApp, 'DELETE /api/plugins/:instanceId/services/:name/prefer', (req, res) =>
    changePreference(String(req.params.name), null, { for: String(req.params.instanceId) }, res),
  );

  // 插件经贡献点提供的主题：与导入的主题同一套校验，不合格式的不列出、每份告警一次。插件停用时贡献随之撤回，
  // 界面收到 plugins.changed 后重取。贡献点服务不在时没有插件主题
  const warnedThemes = new WeakSet<object>();
  route(expressApp, 'GET /api/themes', (_req, res) => {
    const themes: PluginTheme[] = [];
    for (const { key, spec } of caps.contributions.present ? caps.contributions.use.collect('webui:theme') : []) {
      const parsed = parseTheme((spec as { theme?: unknown }).theme);
      if (parsed.ok) themes.push({ id: key, instance: key.slice(0, key.lastIndexOf('/')), theme: parsed.theme });
      else if (!warnedThemes.has(spec)) {
        warnedThemes.add(spec);
        logger.use.warn(`插件主题 ${key} 不合主题文件的格式，没有列出：${toSource(parsed.errors).join('；')}`);
      }
    }
    res.json({ themes });
  });

  // 切换前端走「服务偏好」：前端是 webui-client 服务的多 provider，切换走
  // POST /api/services/webui-client/prefer（见上），webui-server 在该偏好变更时重挂 + 广播刷新，
  // 不另设切换前端的路由。

  // 获取所有平台适配器及其连接状态
  route(expressApp, 'GET /api/platforms', (_req, res) => {
    res.json({ platforms: aggregatePlatformDetails(caps.platform) });
  });

  // 触发指定 provider 重新探测远端模型列表（插件配置里模型字段旁的「刷新」按钮）
  // 仅对在 LLMModel 上实现了 refresh() 的 provider 生效（远端动态发现型）。
  // 同 provider 下所有 model entries 共享同一份 refresh 闭包，调任一个 entry 即可。
  // 按 providerId 找条目，与 /api/models/llm 给的 contextId 同一口径：条目自己的 contextId 是 `<provider>/<model>`，不等于 provider
  route(expressApp, 'POST /api/llm-providers/:contextId/refresh', async (req, res) => {
    const contextId = req.params.contextId;
    try {
      const llmEntries = caps.llm.list().filter(e => e.use.providerId === contextId);
      const target = llmEntries.find(e => typeof e.use.refresh === 'function');
      if (!target) {
        res.status(404).json({
          error:
            llmEntries.length > 0
              ? t('refreshUnsupported', { provider: contextId })
              : t('refreshNoModels', { provider: contextId }),
        });
        return;
      }
      const result = await target.use.refresh!();
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(500).json({ error: textOf(err) });
    }
  });

  // 获取某个服务的可用模型/选项列表
  route(expressApp, 'GET /api/models/:service', async (req, res) => {
    const serviceName = req.params.service;

    // 插件经贡献点 webui:options 登记的可选项来源先查：同名的取全局键最前的那家，dependency 原样交给它
    const source = caps.contributions.present
      ? caps.contributions.use.collect('webui:options').find(({ spec }) => spec.id === serviceName)
      : undefined;
    if (source) {
      const { dependency } = req.query;
      const options = await source.spec.list(typeof dependency === 'string' ? dependency : undefined);
      res.json({ models: options.map(option => option.value), details: options });
      return;
    }

    // 深度思考的档位：可选项依赖「模型」这一项，dependency 带它的值（条目 id，按 api-llm 的写法拆）；没带时没有可选项，
    // 不替调用方挑模型。默认档标 default（没设时界面据它写按哪一档跑），模型不能调时没有可选项。labels 是各模型声明过的
    // 档位的名字（同一个 id 取 list() 里排在前面的那一家的）：换了模型以后存着的档位不在可选项里，界面按它写出名字
    if (serviceName === 'llm-thinking') {
      const { dependency } = req.query;
      const ref = typeof dependency === 'string' ? modelRefOf(dependency) : undefined;
      if (dependency !== undefined && !ref) {
        res.status(400).json({ error: t('dependencyInvalid') });
        return;
      }
      const thinking = ref && resolveLLMModel(caps.llm, ref, ['chat'])?.use.thinking;
      const levels = thinking?.levels ?? [];
      const labels: Record<string, string | TextRef> = {};
      for (const entry of caps.llm.list()) {
        for (const level of entry.use.thinking?.levels ?? []) labels[level.id] ??= level.label;
      }
      res.json({
        models: levels.map(level => level.id),
        details: levels.map(level =>
          level.id === thinking?.default
            ? { value: level.id, label: level.label, default: true }
            : { value: level.id, label: level.label },
        ),
        labels,
      });
      return;
    }

    // 工具分组：已登记的分组与工具上出现过的分组取并集，按名字排；登记过的写名字、说明取 summary（description 只给模型），
    // 没登记的写原名。'*' 是全部分组（api-tools 的分组约定），总在最前、标 all、不带成员。有工具的分组带组内工具露出的名字（members，
    // 按名字排，一个工具在几组就在每组都列，同一组写了两遍的只列一次）
    if (serviceName === 'toolGroups') {
      const registered = new Map((caps.tools.present ? caps.tools.use.getGroups() : []).map(g => [g.name, g]));
      const members = new Map<string, string[]>();
      for (const tool of caps.tools.present ? caps.tools.use.getAll() : []) {
        for (const g of new Set(tool.groups)) {
          const list = members.get(g) ?? [];
          list.push(tool.exposed);
          members.set(g, list);
        }
      }
      const names = new Set([...registered.keys(), ...members.keys()]);
      const details: OptionDetail[] = [...names].sort().map(name => {
        const group = registered.get(name);
        return {
          value: name,
          label: group?.label ?? name,
          description: group?.summary,
          members: members.get(name)?.sort(),
        };
      });
      res.json({
        models: ['*', ...details.map(detail => detail.value)],
        details: [{ value: '*', label: t('allGroups'), description: t('allGroupsNote'), all: true }, ...details],
      });
      return;
    }

    // LLM 走 per-model entry 枚举（每个 entry 已对应一个具体 model，不再依赖 provider.listModels）。
    // contextId 给提供者的实例 id（条目自己的是 `<实例 id>/<模型 id>`）：llm-ref 的取值 { provider, model } 认的是它
    if (serviceName === 'llm') {
      try {
        const entries = caps.llm.list();
        const providers = entries.map(e => ({
          model: e.use.id,
          provider: asText(e.label) ?? e.id,
          contextId: e.use.providerId,
          capabilities: [...e.use.capabilities],
        }));
        res.json({ providers });
      } catch {
        res.json({ providers: [] });
      }
      return;
    }

    // 合并各提供者的取值（人设卡等服务走 listModels()）
    const allProviders = services.use.all(serviceName) as Array<ServiceView<{ listModels?(): Promise<unknown[]> }>>;
    const models: string[] = [];
    for (const provider of allProviders) {
      if (typeof provider.instance.listModels !== 'function') continue;
      try {
        models.push(...(await provider.instance.listModels()).map(String));
      } catch (err) {
        // 单个提供者获取失败不影响整体，它的取值从下拉里消失：记下是谁、为什么
        logger.use.warn(`取 ${serviceName} 的可选值时 ${provider.contextId} 失败，它的取值不在下拉里:`, err);
      }
    }
    res.json({ models });
  });

  registerI18nRoutes(expressApp, i18nDeps);
  registerProxyRoutes(expressApp, logger.use, caps.network.use);
  registerMediaRoutes(expressApp, storage, logger.use);
  registerFileRoutes(expressApp, storage, { sessions: caps.sessionProtocol, pages: pageFiles }, logger.use);

  // ---------- WebSocket ----------

  wss.on('connection', (ws, req) => {
    // 每条连接都过心跳，关掉的也一样：回收半开连接，track 同时挂上 'error' 兜底监听（见 ws-heartbeat.ts）
    heartbeat.track(ws);
    ws.on('close', () => heartbeat.untrack(ws));
    // 没登录的升级已被 verifyClient 拒掉：连上来的都是 owner
    const identity = ownerIdentity();
    logger.use.debug(`WebUI 客户端已连接: ${identity.platform}:${identity.userId}`);
    if (wsPath(req) === ADMIN_PATH) {
      admin.accept(ws);
      return;
    }
    sessionSockets.add(ws);
    ws.on('close', () => sessionSockets.delete(ws));
    acceptSessionSocket(
      ws,
      { identity, surface: approvalSurface },
      caps.sessionProtocol.present ? caps.sessionProtocol.use : undefined,
    );
  });

  // 管理面推送（/admin）：日志、插件状态、「需要处理」、重启。页面登记表与提示的变化、invalidate 在页面登记表（pages.ts）里推，
  // 布局记录的变化在它的路由里推，换前端在 remountActiveClient 里推
  caps.logs.use.subscribe(entry => admin.send({ type: 'log', entry }));
  caps.plugins.follow(plugins =>
    plugins.watch(() => {
      admin.send({ type: 'plugins.changed' });
      attention.pluginsChanged();
      // 主动提供前端的插件运行中上线或下线，webui-client 的胜者随之换人：目录换了才重挂
      const dir = activeClientDir();
      if (dir && dir !== clientDist) remountActiveClient();
    }),
  );
  // 宿主配置文档变了（插件详情保存、手改配置文件、会话设置写全局层与偏好）：插件详情与界面语言据它重取；配置里不合法的值按
  // 文档算，只改文档、插件不重载时也要重算「需要处理」
  caps.hostConfig.follow(config =>
    config.watch(() => {
      admin.send({ type: 'plugins.changed' });
      attention.pluginsChanged();
    }),
  );

  // 发往 WebUI 自己会话的出站消息：会话历史就是 WebUI 的收件箱，页面只是查看器，打开着的页面由会话服务推送。
  // 回执表示这条消息已经由存档记进会话历史（recordOutbound），不看有没有页面在线；送达就是写进历史，不另发 outbound:delivered。
  // owner 从 WebUI 驱动的 IM 房间（根会话记下了出生平台）由那个平台的适配器认领，子会话没有窗口、由存档认领。
  // 这两样都要查会话表才判得出：会话管理不在时不认领，免得把该发到房间的消息记成已送达
  events.use.on('outbound:message', (msg: OutgoingMessage) => {
    if (msg.delivery || msg.platform !== 'webui' || !caps.sessions.present) return;
    const session = caps.sessions.use.getSession(msg.sessionId);
    if (!session) {
      msg.delivery = Promise.resolve({ ok: false as const, error: t('sessionMissing', { session: msg.sessionId }) });
      return;
    }
    if (session.parentId || session.originPlatform !== undefined) return;
    if (!caps.archive.present) {
      msg.delivery = Promise.resolve({ ok: false as const, error: t('archiveAbsent') });
      return;
    }
    msg.delivery = caps.archive.use.recordOutbound(msg).then(
      () => ({ ok: true as const }),
      error => ({ ok: false as const, error: textOf(error) }),
    );
  });

  // 前端切换「逃生页」：由 webui-server 直出、独立于任何可被切换的前端，故任意前端（哪怕
  // 极简第三方前端无切换 UI）卡住时都能在此切回。受全局 auth 中间件登录保护；切换走
  // POST /api/services/webui-client/prefer，本页零新增后端逻辑（见 client-switch-page.ts）。
  // 注册在 SPA 兜底之前，故 `/__clients` 被本路由先接走、不落到前端 index.html。
  route(expressApp, 'GET /__clients', (_req, res) => {
    const text = localizer.render(clientSwitchTexts(names.displayName));
    res.type('html').send(renderClientSwitchPage({ ...text, lang: pageLanguageOf(text.lang, localizer.languages()) }));
  });
  route(expressApp, 'GET /__clients.js', (_req, res) => {
    res.type('application/javascript').send(CLIENT_SWITCH_SCRIPT);
  });

  // API 未命中：回 404 JSON，不落到 SPA 兜底（否则客户端拿到 HTML 去解析 JSON）。不是路由：任何方法都回它
  expressApp.use((req, res, next) => {
    if (!req.path.startsWith('/api/')) return next();
    res.status(404).json({ error: t('unknownApi', { method: req.method, path: req.path }) } satisfies ErrorResponse);
  });

  // /、/index.html 与其他前端页面共用入口，写入页面语言、界面的语言块与应用显示名。
  // /assets/ 下缺失的文件回 404，免得浏览器把 HTML 当脚本执行
  route(expressApp, 'GET /{*path}', (req, res) => {
    if (req.path.startsWith('/assets/')) {
      res.status(404).end();
      return;
    }
    // 还没有选中的前端时 clientDist 为空：不能拼出相对 cwd 的 index.html
    const indexPath = clientDist ? join(clientDist, 'index.html') : undefined;
    if (indexPath && existsSync(indexPath)) {
      // 每次再验证：页面随全局层的语言变
      const lang = pageLanguageOf(localizer.render(t('pageLanguage')), localizer.languages());
      res.set('Cache-Control', 'public, max-age=0');
      const html = withPageLanguage(readFileSync(indexPath, 'utf-8'), lang, interfaceLanguage(localizer));
      res.type('html').send(withAppName(html, names.displayName));
    } else {
      res.status(404).json({ error: t('noClient') });
    }
  });

  // 路由与中间件抛出的错误（请求体不是 JSON 或太大、路径参数解不开、处理函数出错）：/api/ 下回 ErrorResponse，别处回纯文本，
  // 都不带堆栈，原因只进日志。挂着文字对象的错误（TextError、withText）是写给人看的：状态取它的 status，没有时 400，
  // 按读者语言给出它的文字。请求体解析的拒绝按 type 给字典里的整句，库的原句（英文、带解析位置）只进 debug 日志。
  // 挂在全部路由之后（插件前端的挂载另有自己的，紧跟在挂载之后）
  expressApp.use((err: unknown, req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (res.headersSent) return next(err);
    const { status, type, message } = err as { status?: unknown; type?: unknown; message?: unknown };
    const told = isTextError(err);
    const code = typeof status === 'number' && status >= 400 && status < 600 ? status : told ? 400 : 500;
    if (code >= 500) logger.use.error(`${req.method} ${req.path} 处理出错:`, err);
    else logger.use.debug(`${req.method} ${req.path} 请求被拒 (${code}): ${String(message)}`);
    const reason = told
      ? err.text
      : code >= 500
        ? t('serverError')
        : typeof type === 'string' && Object.hasOwn(BODY_REJECTIONS, type)
          ? BODY_REJECTIONS[type]
          : t('badRequest');
    if (req.path.startsWith('/api/')) res.status(code).json({ error: reason } satisfies ErrorResponse);
    else res.status(code).type('text').send(localizer.render(reason));
  });

  /**
   * **幂等**，可重复调用：装完一个 `aalis-interface` 包后要立刻重跑，否则它不会出现在服务偏好
   * 的下拉里、必须重启才看得见。幂等是硬要求而非优化：同一个条目 id 再代登记一次（provide.use）
   * 不会顶掉前一条，服务容器里会堆出重复的条目。已登记过的 id 直接跳过（pickFreshClients）。
   *
   * 新增候选不主动切换前端。摘除消失的候选后，重新解析并挂载活跃前端。
   */
  function discoverAndProvideClients(): void {
    const env: DiscoveryEnv = {
      ...fsScanEnv,
      dirname,
      // 宿主不提供安装集目录时没有依赖表可读，只按扫描目录发现
      resolvePkgJson: id => (appDir ? installedPackageJson(appDir, id) : undefined),
    };
    let depIds: string[] = [];
    if (appDir) {
      try {
        // 每次重读：装完新包后根 dependencies 已变，缓存会让新前端发现不到。
        const rootPkg = JSON.parse(readFileSync(join(appDir, 'package.json'), 'utf-8')) as {
          dependencies?: Record<string, string>;
          optionalDependencies?: Record<string, string>;
        };
        depIds = Object.keys({ ...rootPkg.dependencies, ...rootPkg.optionalDependencies });
      } catch {
        /* 安装集没有 package.json，跳过 deps 扫描 */
      }
    }

    const scanned = discoverClients(scanDirs, depIds, env);

    // 核对：本轮扫不到的候选要摘掉，不能只增不删。卸载会删掉 node_modules 里的包，
    // 留着的候选指向一个已不存在的目录——它仍在服务池里，被解析到就是整站 404。
    const scannedIds = new Set(scanned.map(c => c.id));
    let removed = 0;
    for (let i = clientCandidates.length - 1; i >= 0; i--) {
      const stale = clientCandidates[i];
      if (scannedIds.has(stale.id)) continue;
      clientProviderDisposers.get(stale.id)?.();
      clientProviderDisposers.delete(stale.id);
      clientCandidates.splice(i, 1);
      removed++;
      logger.use.info(`前端已消失，摘除候选: ${stale.label} (${stale.dir})`);
    }
    // 摘掉 provider 只改了「服务解析结果」，**真正服务 HTTP 的是 clientDist / staticMiddleware**，
    // 它们在开门时绑定、之后只由 remountActiveClient 更新。不重挂的话，被摘掉的正好是当前
    // 活跃前端时，express.static 仍指向已删目录 —— 请求落到 SPA 兜底、`index.html` 不存在
    // → 整站 404，而服务池里明明还有别的可用前端。
    if (removed > 0) remountActiveClient();

    const fresh = pickFreshClients(
      clientCandidates.map(c => c.id),
      scanned,
    );
    clientCandidates.push(...fresh);
    // 把每个新发现的前端注册为 webui-client 服务的一个 provider（带 label，供服务偏好里切换）。
    // 代登记的优先级是 -1：外部插件在 apply 里主动提供的 webui-client（缺省 0）默认胜出，不看谁先登记，仍可被偏好切换。
    //
    // 代前端包登记：条目身份是前端**包名本身**——它是服务偏好里展示的 contextId，也是
    // servicePreferences['webui-client'] 里持久化的键，还是装卸闸按包名比对的对象。
    for (const candidate of fresh) {
      clientProviderDisposers.set(
        candidate.id,
        provide.use(
          webuiClient,
          { getClientDir: () => candidate.dir },
          { label: candidate.label, entryId: candidate.id, priority: DISCOVERED_CLIENT_PRIORITY },
        ),
      );
      logger.use.info(`发现前端: ${candidate.label} (${candidate.dir})`);
    }
  }

  lifecycle.use.onDispose(async () => {
    // 连接还开着时先告诉管理页服务端要关了，它据此在重连上以后整页重新加载；连接一关就发不出去了
    admin.send({ type: 'server.closing' });
    admin.dispose();
    heartbeat.dispose();
    pages.dispose();
    // 先把已建立的连接收口再关服务端：ws 的 close() 对 this.clients 一个都不动，
    // server.close() 也只停止 accept。不主动关的话，旧 socket 在插件卸载后
    // 仍然活着，照常把帧转给会话服务，发出的消息照样进入站事件。
    // 发 1001 触发前端既有的 onclose 重连路径，重载之后自动接回新实例。各端点的连接都在 wss.clients 里，
    // /session 的连接关闭时撤掉会话服务那头的连接。
    for (const ws of wss.clients) {
      try {
        ws.close(1001, 'webui 正在卸载');
      } catch {
        /* 单条连接关不掉不应阻塞拆卸 */
      }
    }
    wss.close();
    listened?.close();
    await layout.drain();
  });

  // 平台名 webui 标明说话的是从 WebUI 来的 owner。登记成平台，平台档、会话范围的候选与用户关系认的平台名里才有它；
  // 连接状态数的是打开着的 /session 连接。WebUI 的会话不经适配器收发：页面走会话协议，出站消息由上面的收件箱认领
  provide.use(platform, {
    adapterName: 'WebUI',
    platform: 'webui',
    getConnections(): PlatformConnection[] {
      const clients = sessionSockets.size;
      return clients === 0 ? [] : [{ id: 'webui', platform: 'webui', status: 'online', detail: { clients } }];
    },
    async sendMessage() {
      throw new Error('WebUI 的会话不经平台适配器发消息：页面经会话协议收发，发往 WebUI 会话的出站消息写进会话历史');
    },
  });

  // === 注册 WebUI 服务 ===
  // 在开始监听之前发布：服务一发布，要用它的插件就可以起、可以调它（页面登记不等监听）。端口报实际监听的，配成 0 时是系统挑的
  // 那个；还没开始监听、监听没成时没有，报 undefined
  const webuiService: WebUIService = {
    getPort: () => listenPort,
    getHost: () => uiConfig.host,
    addPage: pages.addPage,
    invalidate: pages.invalidate,
    addNotice: pages.addNotice,
  };
  provide.use(webuiServer, webuiService);

  // 开门：登记扫描到的前端、挂上活跃前端、开始监听。激活时就开门，不等别的插件：主动提供前端的插件之后才上线的，插件状态变了时
  // 换成它（见上文推 plugins.changed 的那一段）。放在最后：关闭时收口连接、关服务端的清理已经登记
  discoverAndProvideClients();
  // 活跃前端 = 解析后的 webui-client 服务（servicePreferences 偏好 > 优先级 > 位次）；零前端则 404。
  const activeDir = currentClientDir();
  if (activeDir) {
    clientDist = activeDir;
    mountStaticDir(activeDir);
    logger.use.info(`活跃前端: ${activeDir}`);
  } else {
    logger.use.warn('未发现任何前端（webui-client provider）；前端路由将 404，请安装一个 aalis.client 包');
  }

  // 监听失败（端口被占；监听地址不是本机回环、网络服务又没允许）与开始监听之后服务端的 'error'（如接受连接时文件描述符
  // 用尽）都只记一条 error：WebUI 不可用，其余照常运行（插件失败隔离）。服务端的 'error' 没人接会成为 uncaughtException，
  // runtime 因此结束进程
  const listenFailed = (err: Error) =>
    logger.use.error(
      `WebUI 监听 ${uiConfig.host}:${uiConfig.port} 失败: ${err.message}；WebUI 不可用，其余功能照常运行`,
    );
  const server = await caps.network.use
    .serve(
      { host: uiConfig.host, port: uiConfig.port },
      {
        request: expressApp,
        upgrade: (req, socket, head) => wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req)),
      },
    )
    .catch(listenFailed);
  if (!server) return;
  listened = server;
  // 等监听开好期间本实例可能已被定下要关：不再写访问凭据与运行文件、不再打开浏览器，开好的监听由上面登记的关闭收掉
  lifecycle.use.signal.throwIfAborted();
  server.on('error', listenFailed);
  // server.close() 只停止 accept 并关掉此刻闲着的连接；拆卸时还在处理请求的 keep-alive 连接（例如重载自己的那次）
  // 应答完会留下来，后面的请求照样落到已拆卸的旧实例。拆卸之后每次应答完就关掉闲下来的连接，浏览器改开新连接
  server.on('request', (_req, res) =>
    res.on('finish', () => {
      if (!server.listening) server.closeIdleConnections();
    }),
  );
  // 通配绑定地址（0.0.0.0 / ::）是"听在哪"，不是"从哪访问"——直接拼进 URL 会让
  // autoOpen 打开空白页、access.txt 给出不可点的链接。
  // 展示/打开一律用回环；局域网访问地址由用户按本机 IP 自行替换。
  const displayHost = uiConfig.host === '0.0.0.0' || uiConfig.host === '::' ? '127.0.0.1' : uiConfig.host;
  // 端口取实际监听的：配成 0 时由系统挑。IPv6 地址在 URL 里要加方括号
  listenPort = (server.address() as AddressInfo).port;
  const url = `http://${displayHost.includes(':') ? `[${displayHost}]` : displayHost}:${listenPort}/`;
  listenUrl = url;
  if (runFile !== undefined) runFileWrite = writeRunFile(runFile, url);
  logger.use.info(`WebUI 已启动: ${url}`);
  // 多前端时提示恢复页 URL：万一切到无切换 UI 的前端被卡住，可在此切回（详见 client-switch-page.ts）。
  if (clientCandidates.length > 1) {
    logger.use.info(`检测到多个前端；若卡在某前端无切换入口，可访问恢复页切回: ${url}__clients`);
  }
  const tokenHint =
    tokenMode === 'ephemeral'
      ? 'token 仅本次启动有效，重启轮换'
      : tokenMode === 'fixed'
        ? 'token 来自配置 fixedToken，固定不变'
        : tokenPersisted
          ? 'token 已持久化到 storage data:/webui/token，重启沿用'
          : 'token 尚未持久化，仅本次启动有效';
  // 不把 token 打进日志（会落 latest.log / 被 /api/logs/* 回放 / 贴日志求助时外泄）。
  // 仅打不带 token 的 URL；完整一键登录链接在 access.txt 里（按凭据写，只给本机用户读），写成了下面另记一条
  logger.use.info(`首次访问 URL（${tokenHint}）: ${url}`);
  accessWrite = (async () => {
    // 先把文件写出来，再解析它的绝对路径：resolveLocalPath 走 realpath，文件尚未落盘会抛
    // ENOENT 被吞掉，于是「绝对路径」退化成原样重复一遍 URI——偏偏首启（新用户唯一需要
    // 这行的时刻）必然命中，二次启动因文件已在反而正常。
    if (!(await writeAccessFile(url))) {
      // 写失败上面已 warn 过；再打一条「已写入」只会让人去找一个不存在的文件
      logger.use.warn(
        `访问凭据未能写入 ${accessFileUri}：修好数据目录 state/webui/ 的写权限后重启；` +
          `或把 tokenMode 设为 fixed、在 fixedToken 里填一个至少 ${FIXED_TOKEN_MIN_LENGTH} 个字符的 token，用它在登录页登录`,
      );
      return;
    }
    let absHint = accessFileUri;
    try {
      absHint = await storage.resolveLocalPath(accessFileUri, 'read');
    } catch (err) {
      logger.use.debug(`解析访问凭据文件绝对路径失败: ${(err as Error).message}`);
    }
    logger.use.info(`访问凭据已写入: ${accessFileUri}（绝对路径: ${absHint}）`);
  })();
  // 记的是根提供的插件管理服务实例（每个 App 一个；业务句柄每次激活各一个，认不出同一个宿主）
  const host = services.use.get(pluginsService);
  if (uiConfig.autoOpen && (tokenFresh || !host || !browserOpenedFor.has(host))) {
    if (host) browserOpenedFor.add(host);
    openBrowser(loginUrl(url), caps.process.use);
  }
}
