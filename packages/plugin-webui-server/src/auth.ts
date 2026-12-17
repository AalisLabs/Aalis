import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { UserIdentity } from '@aalis/api-authority';
import type { HostPaths } from '@aalis/api-host-paths';
import type { ProcessService } from '@aalis/api-process';
import { BUILTIN_THEMES, type BuiltinThemeId, DEFAULT_THEMES, type ErrorResponse } from '@aalis/api-webui';
import type { Localized, TextRef } from '@aalis/schema-i18n';
import express from 'express';
import { escapeHtml, pageLanguageOf, textsBlock } from './html.js';
import type { Localizer } from './localize.js';
import { route } from './route.js';
import { t } from './texts.js';

/**
 * 登录接口的请求体上限。请求体只有 `{ token }`；登录之后每个请求都在 Cookie 头里带着口令，Node 的 HTTP 服务默认请求头合计
 * 不过 16 KB，比这长的口令登录了也用不了
 */
const LOGIN_BODY_LIMIT = '16kb';

/** 同一来源地址在一个窗口内登录失败满这么多次，到窗口结束前它的登录一律回 429（正确的 token 也不收） */
const LOGIN_MAX_FAILURES = 10;
/** 登录失败的计数窗口，从这个地址的第一次失败算起；窗口结束自动解除，计数归零 */
const LOGIN_FAILURE_WINDOW_MS = 10 * 60 * 1000;
/** 失败计数表最多记这么多个地址：满了再记新地址时丢掉最早的那条，内存有界，也不因此变成全局锁定 */
export const LOGIN_FAILURE_ADDRESSES_MAX = 10_000;

/**
 * token 的定时安全比较：两边先取 SHA-256 摘要再逐字节比，比较耗时与 token 的内容和长度都无关，
 * 逐字节试探与按长度试探都得不到信号。
 */
function tokenEquals(given: string, expected: string): boolean {
  const digest = (s: string) => createHash('sha256').update(s).digest();
  return timingSafeEqual(digest(given), digest(expected));
}

/**
 * 这次导航是不是别的网页发起的：Sec-Fetch-Site 为 cross-site 或 same-site。粘贴链接、书签与启动时自动打开的
 * 一键登录链接是 none，本服务自己页面里的跳转是 same-origin；不带这个头的（浏览器之外的客户端、旧浏览器）不算
 */
function navigatedFromOtherSite(req: Pick<IncomingMessage, 'headers'>): boolean {
  const site = req.headers['sec-fetch-site'];
  return site === 'cross-site' || site === 'same-site';
}

/**
 * Cookie 头里叫这个名字的每一项的值，解不开的跳过。同名的可以有几项：同一主机别的端口上的网页能种下同名、路径更长的，浏览器
 * 把它排在前面（RFC 6265 §5.4），不能只认第一项
 */
function cookieValues(header: string | undefined, name: string): string[] {
  const values: string[] = [];
  for (const pair of header?.split(';') ?? []) {
    const eq = pair.indexOf('=');
    if (eq < 0 || pair.slice(0, eq).trim() !== name) continue;
    try {
      values.push(decodeURIComponent(pair.slice(eq + 1).trim()));
    } catch {
      // 解不开的不是本服务设的
    }
  }
  return values;
}

function buildSetCookie(name: string, value: string, maxAgeSec: number): string {
  return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSec}`;
}

/** 登录页的脚本：文档级 CSP 只许同源脚本，不内联，由这个地址给出（不需登录） */
const LOGIN_SCRIPT_PATH = '/api/auth/login.js';

/** 提交 POST /api/auth/login，成功后刷新到 /；给人看的文字取自页面的 texts 块 */
const LOGIN_SCRIPT = `const T=JSON.parse(document.getElementById('texts').textContent);
const f=document.getElementById('f'),t=document.getElementById('t'),b=document.getElementById('b'),e=document.getElementById('e');
f.addEventListener('submit',async ev=>{
  ev.preventDefault();e.textContent='';b.disabled=true;
  try{
    const r=await fetch('/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({token:t.value.trim()})});
    if(r.ok){location.replace('/');}else{const j=await r.json().catch(()=>({}));e.textContent=j.error||T.tokenWrong;b.disabled=false;t.select();}
  }catch(err){e.textContent=T.networkError;b.disabled=false;}
});
`;

/** 一个内置主题的颜色令牌，写成 CSS 自定义属性的声明 */
const themeTokens = (id: BuiltinThemeId) =>
  Object.entries(BUILTIN_THEMES[id].colors)
    .map(([name, value]) => `${name}:${value}`)
    .join(';');

/**
 * 登录页的样式：颜色取默认主题的令牌，深浅跟随系统（界面在登录之后才读得到本浏览器选的主题）。与界面同一套写法：
 * 不用卡片、不加阴影，圆角用小档
 */
const LOGIN_STYLE = `:root{color-scheme:light dark;${themeTokens(DEFAULT_THEMES.dark)}}
@media (prefers-color-scheme: light){:root{${themeTokens(DEFAULT_THEMES.light)}}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;min-height:100dvh;display:flex;align-items:center;justify-content:center;padding:1rem;font-family:system-ui,-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;font-size:0.875rem;line-height:1.375rem;background:var(--color-bg);color:var(--color-text)}
form{width:min(22.5rem,100%);display:flex;flex-direction:column;gap:0.75rem}
h1{margin:0;font-size:1rem;line-height:1.5rem;font-weight:600}
p{margin:0;color:var(--color-text-2)}
p.note{color:var(--color-warning-text)}
input{width:100%;height:2.25rem;padding:0 0.75rem;font-family:ui-monospace,"SF Mono",Menlo,Consolas,monospace;font-size:1rem;color:var(--color-text);background:transparent;border:1px solid var(--color-border-control);border-radius:4px}
input:focus-visible,button:focus-visible{outline:2px solid var(--color-focus);outline-offset:2px}
button{height:2.25rem;font:inherit;font-weight:500;color:var(--color-on-accent);background:var(--color-accent);border:0;border-radius:4px;cursor:pointer}
button:hover{background:var(--color-accent-hover)}
button:disabled{opacity:0.6;cursor:wait}
.err{min-height:1.375rem;color:var(--color-danger-text)}`;

/** 登录页的文字，app 是应用的显示名；pageLanguage 是渲染时实际用的语言，写进 <html lang> */
const loginTexts = (app: string) => ({
  lang: t('pageLanguage'),
  title: t('loginTitle', { app }),
  hint: t('loginHint'),
  placeholder: t('tokenPlaceholder'),
  button: t('loginButton'),
  script: { tokenWrong: t('tokenWrong'), networkError: t('networkError') },
});

/** 登录页：只引用同源的登录脚本，不引入别的资源。text 是渲染过的文字，note 是这次要说明的一句 */
function loginPageHtml(app: string, text: Localized<ReturnType<typeof loginTexts>> & { note?: string }) {
  const note = text.note ? `<p class="note">${escapeHtml(text.note)}</p>` : '';
  return `<!DOCTYPE html><html lang="${escapeHtml(text.lang)}"><head>
<meta charset="utf-8"><title>${escapeHtml(text.title)}</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
${LOGIN_STYLE}
</style></head>
<body><form id="f">
<h1>${escapeHtml(app)} WebUI</h1>
<p>${escapeHtml(text.hint)}</p>
${note}
<input id="t" type="password" autocomplete="off" placeholder="${escapeHtml(text.placeholder)}" autofocus required>
<button type="submit" id="b">${escapeHtml(text.button)}</button>
<div class="err" id="e"></div>
</form>
${textsBlock(text.script)}
<script src="${LOGIN_SCRIPT_PATH}"></script></body></html>`;
}

/** 登录了的调用者：单 token 模式下持 token 就是 owner，身份恒为 `webui:console`。每次给一个新对象，交出去的被改了不影响别处 */
export function ownerIdentity(): UserIdentity {
  return { platform: 'webui', userId: 'console' };
}

interface AuthSystem {
  /**
   * 挂上认证，要在通用的请求体解析与其余路由之前：登录页的脚本、`?token=` 一键登录、登录、登录状态与注销，其余的过 gate，
   * 没登录的不读请求体
   */
  install(expressApp: express.Express): void;
  /** 访问闸：已登录的放行；没登录的 API 一律 401，GET 回内联登录页（覆盖 SPA shell，不暴露任何静态资源） */
  gate: express.RequestHandler;
  /** 这个请求（或 WebSocket 的升级请求）此刻登录着没有 */
  authed(req: Pick<IncomingMessage, 'headers'>): boolean;
  /** 此刻认的 token：只经 setToken 换 */
  readonly token: string;
  /** 带着就算已认证的 Cookie 请求头的值（`<cookie 名>=<token>`），写进运行文件给本机的客户端；换了 token 跟着换 */
  readonly cookie: string;
  /** 换 token：之后的请求与升级只认新的，带旧 cookie 的不再算已认证；已建立的连接由调用方断开 */
  setToken(next: string): void;
  /** 给这次回应带上认当前 token 的登录 cookie */
  grant(res: express.Response): void;
}

/**
 * 创建单 token 认证系统（单 owner）。
 *
 * - token 由调用方给出（persist 模式在创建之前已从 storage 读回，见 index.ts 的 token 解析），之后只经 setToken 换
 * - HttpOnly + SameSite=Strict cookie；`?token=` 一键登录；同源 POST /api/auth/login 提交
 * - 请求的主机名与来源已由网络服务在入站时核对（见 @aalis/api-network 的 serve）：DNS 重绑定的网页与跨源的改状态请求到不了
 *   这里，不进登录的比对与计数，带着 cookie 也不放行
 * - `?token=` 与登录接口按来源地址限速：失败计数见 LOGIN_MAX_FAILURES、LOGIN_FAILURE_WINDOW_MS，成功清零。
 *   别的站点打开的 `?token=` 不比对也不计数，免得别人借 owner 的浏览器替 owner 把地址锁住。按 cookie 认证不计数、不受锁定，
 *   带着有效 cookie 打开的 `?token=` 也不比对、不计数、不受锁定：各种模式的 token 都够长（随机生成的 24 字节，固定的至少 32
 *   个字符），按 cookie 逐个猜猜不中；对 cookie 也锁定的话，共用一个来源地址（同一个反向代理）的已登录页面会被别人一起锁住。
 *   登录接口不看 cookie，带着有效 cookie 提交的照样计数、受锁定
 * - 登录页与回应里的文字按全局层的语言（localizer）；登录页的标题写应用的显示名
 * - cookie 名按应用名与端口（`<应用名>_webui_token_<端口>`）：cookie 不分端口，同一台机器上的实例只要应用名或端口不同，
 *   登录互不顶掉。port 交回实际监听的端口（配成 0 时由系统挑），开始监听之后才有请求、才写运行文件，取 cookie 名时才问它
 */
export function createAuthSystem(
  initial: string,
  localizer: Pick<Localizer, 'render' | 'languages'>,
  app: Pick<HostPaths, 'name' | 'displayName'>,
  port: () => number,
): AuthSystem {
  const tokenCookie = () => `${app.name}_webui_token_${port()}`;
  const cookieMaxAge = 30 * 24 * 3600; // 30d；token 换了之后无效
  let token = initial;

  // 登录失败按来源地址计数。本机回环也计数：经同机反向代理来的请求全是回环地址，豁免回环等于不限速；
  // owner 自己输错满额也只等到窗口结束，已登录的页面不受影响。
  // 时间取单调时钟，键的插入顺序就是窗口结束的先后，过期的从表头剪掉；表满时也从表头丢，最多 LOGIN_FAILURE_ADDRESSES_MAX 条。
  const failures = new Map<string, { count: number; resetAt: number }>();

  /** 这个地址还要等多少毫秒才能再登录，不受限时为 0；先剪掉窗口已过的计数 */
  function lockedFor(address: string): number {
    const now = performance.now();
    for (const [key, entry] of failures) {
      if (entry.resetAt > now) break;
      failures.delete(key);
    }
    const entry = failures.get(address);
    return entry && entry.count >= LOGIN_MAX_FAILURES ? entry.resetAt - now : 0;
  }

  /** 记一次失败；须紧跟在 lockedFor 之后调用，表里留着的计数都还在窗口内 */
  function recordFailure(address: string): void {
    const entry = failures.get(address);
    if (entry) {
      entry.count++;
      return;
    }
    if (failures.size >= LOGIN_FAILURE_ADDRESSES_MAX) failures.delete(failures.keys().next().value as string);
    failures.set(address, { count: 1, resetAt: performance.now() + LOGIN_FAILURE_WINDOW_MS });
  }

  /**
   * 按这次给的 token 登录，`?token=` 与登录接口都经它：对的清零这个地址的计数、带上登录 cookie，返回 undefined；被限速的
   * （429，带 Retry-After）与不对的（401，计一次失败）写好状态码，返回给人看的说明，wrong 是不对时的那一句
   */
  function signIn(req: express.Request, res: express.Response, given: unknown, wrong: TextRef): TextRef | undefined {
    const address = req.socket.remoteAddress ?? '';
    const waitMs = lockedFor(address);
    if (waitMs > 0) {
      res.status(429);
      res.setHeader('Retry-After', String(Math.ceil(waitMs / 1000)));
      return t('tooManyFailures', { minutes: Math.ceil(waitMs / 60_000) });
    }
    if (typeof given !== 'string' || !tokenEquals(given, token)) {
      recordFailure(address);
      res.status(401);
      return wrong;
    }
    failures.delete(address);
    grant(res);
    return undefined;
  }

  /** 登录页，note 是要说明的一句 */
  function loginPage(note?: TextRef): string {
    const text = localizer.render({ ...loginTexts(app.displayName), note });
    return loginPageHtml(app.displayName, { ...text, lang: pageLanguageOf(text.lang, localizer.languages()) });
  }

  /**
   * 带着认当前 token 的 cookie（同名的几项里有一项就算），且请求不是跨站的。cookie 是 SameSite=Strict，本不随跨站请求发出，
   * 但 WebKit 上不透明来源的插件前端框架发往宿主的请求照样带着它（Sec-Fetch-Site 为 cross-site）：这里按这个头兑现 cookie 的属性。
   * HTTP 请求与 WebSocket 升级都经这里判
   */
  function authed(req: Pick<IncomingMessage, 'headers'>): boolean {
    if (req.headers['sec-fetch-site'] === 'cross-site') return false;
    return cookieValues(req.headers.cookie, tokenCookie()).some(value => tokenEquals(value, token));
  }

  function grant(res: express.Response): void {
    res.setHeader('Set-Cookie', buildSetCookie(tokenCookie(), token, cookieMaxAge));
  }

  /**
   * 302 到同一路径，只去掉 token，其余查询串（如日志的筛选）照留。路径开头连着的斜杠与反斜杠并成一个斜杠，去处一律是本服务
   * 自己的路径：按 WHATWG URL 标准的解析（relative slash state），http 与 https 下以斜杠或反斜杠开头、第二个字符又是斜杠或
   * 反斜杠的地址是协议相对的，浏览器跳到它写的主机（`//evil.example/`、`/\evil.example/`）。标准另把地址里的制表与换行去掉
   * 再解析，这些字符到不了这里：Node 的 HTTP 解析拒收请求行里带空白与控制字符的
   */
  function redirectWithoutToken(req: express.Request, res: express.Response): void {
    const rest = new URLSearchParams(req.originalUrl.slice(req.originalUrl.indexOf('?') + 1));
    rest.delete('token');
    const search = rest.toString();
    const path = `/${req.path.replace(/^[/\\]+/, '')}`;
    res.redirect(302, search ? `${path}?${search}` : path);
  }

  const gate: express.RequestHandler = (req, res, next) => {
    if (authed(req)) return next();
    if (req.path.startsWith('/api/')) {
      res.status(401).json({ error: t('unauthenticated') } satisfies ErrorResponse);
      return;
    }
    if (req.method === 'GET') {
      res.status(401).type('html').send(loginPage());
      return;
    }
    res.status(401).end();
  };

  function install(expressApp: express.Express): void {
    // 登录页的脚本不需登录
    route(expressApp, 'GET /api/auth/login.js', (_req, res) => {
      res.type('application/javascript').send(LOGIN_SCRIPT);
    });

    // ?token= 命中 → 设置 cookie → 去掉地址里的 token。哪些不比对、不计数见 createAuthSystem：别的站点打开的按没带 token 往下走，
    // 带着有效 cookie 的（书签、地址栏历史里的一键登录链接）只从地址里去掉 token
    expressApp.use((req, res, next) => {
      const given = req.query.token;
      if (req.method !== 'GET' || typeof given !== 'string' || !given || navigatedFromOtherSite(req)) return next();
      const refusal = authed(req) ? undefined : signIn(req, res, given, t('urlTokenWrong'));
      if (refusal) res.type('html').send(loginPage(refusal));
      else redirectWithoutToken(req, res);
    });

    // 登录：{ token }。跨源的已由网络服务拒掉，不计数。不登录也要读请求体的只有这一条，它自带上限小的解析
    route(expressApp, 'POST /api/auth/login', express.json({ limit: LOGIN_BODY_LIMIT }), (req, res) => {
      const error = signIn(req, res, (req.body as { token?: unknown } | undefined)?.token, t('tokenWrong'));
      res.json(error ? { error } : { ok: true });
    });

    route(expressApp, 'GET /api/auth/status', (req, res) => {
      res.json({ authed: authed(req) });
    });

    // 注销：清 token cookie
    route(expressApp, 'POST /api/auth/logout', (_req, res) => {
      res.setHeader('Set-Cookie', buildSetCookie(tokenCookie(), '', 0));
      res.json({ ok: true });
    });

    expressApp.use(gate);
  }

  return {
    install,
    gate,
    authed,
    get token() {
      return token;
    },
    get cookie() {
      return `${tokenCookie()}=${encodeURIComponent(token)}`;
    },
    setToken(next) {
      token = next;
    },
    grant,
  };
}

/**
 * 跨平台打开默认浏览器到指定 URL（无外部依赖）
 * 失败静默；此为便利功能，不影响服务启动。
 */
export function openBrowser(url: string, proc: ProcessService): void {
  try {
    const spawnDetached = (cmd: string, args: string[]) => {
      const handle = proc.spawn(cmd, args, { detached: true, stdio: 'ignore' });
      // **必须调 wait() 并接住它的拒绝**：`child.on('error')` 只在 wait() 内注册，而 `stdio:'ignore'`
      // 让 stdin 为 null、那条 handler 也挂不上——于是 handle 上零 error 监听。
      // spawn 失败（headless Linux/Docker 无 xdg-open 是常态）是**异步 emit**，
      // 外层 try/catch 接不住，直达 uncaughtException → runtime 的 process.exit(1)，
      // 把整个 bot 终止。而这只是个「启动时同时打开浏览器」的便利功能。
      void handle.wait().catch(() => {
        /* 打不开浏览器不影响服务；这里只是给 handle 挂上 error 监听 */
      });
      handle.unref();
    };
    if (process.platform === 'darwin') {
      spawnDetached('open', [url]);
    } else if (process.platform === 'win32') {
      spawnDetached('cmd', ['/c', 'start', '""', url]);
    } else {
      spawnDetached('xdg-open', [url]);
    }
  } catch {
    /* ignore */
  }
}
