import { DeniedError, TransientError } from '@aalis/api-llm';
import type { Network, ServeHandlers } from '@aalis/api-network';
import { isStorageNotFound, type PluginDirStorage } from '@aalis/api-storage';
import type { Logger } from '@aalis/core';
import { TextError, type TextRef, textClauses, textOf } from '@aalis/schema-i18n';
import { t } from './texts.js';

// ===== 线上的约定（Sign in with ChatGPT 开源程序的接法） =====

const AUTH = 'https://auth.openai.com';
/** 令牌的资源，也是模型请求的地址前缀 */
export const RESOURCE = 'https://api.openai.com/v1';
/** 授予的范围里有它才能花订阅额度 */
const PLAN_SCOPE = 'chatgpt.tokens.use.direct';
const SCOPE = `openid profile email offline_access resource.invoke ${PLAN_SCOPE}`;
/** 第一次登录与换账号时用它做动态注册，回调带回签发给本机的 client id */
const DYNAMIC_CLIENT = 'dynamic_agent_client';
/** 续期时报这几种错误，长期令牌就用不了了，只能重新登录 */
const TERMINAL_REFRESH = new Set([
  'invalid_grant',
  'invalid_refresh_token',
  'token_expired',
  'refresh_token_expired',
  'refresh_token_invalidated',
  'refresh_token_reused',
]);

const FILE = 'credentials.json';
/** 点「登录」之后多久没完成就关掉回调口 */
export const LOGIN_WINDOW_MS = 10 * 60_000;
/** access 离到期不到这么久就先续期 */
const REFRESH_AHEAD_MS = 5 * 60_000;
/** 登录服务每个请求的时限 */
const AUTH_TIMEOUT_MS = 30_000;
/** 停下时至多等排着的操作落定这么久：续期请求自己至多 AUTH_TIMEOUT_MS，另留 5 秒写凭据 */
const CLOSE_WAIT_MS = AUTH_TIMEOUT_MS + 5_000;

// ===== 凭据 =====

interface Session {
  accessToken: string;
  refreshToken: string;
  /** access 到期的时刻（毫秒） */
  expiresAt: number;
}

/**
 * 存在私有目录里的凭据，标成密钥。hostId 是这台机器的标识，第一次登录之前就定下、一直沿用，换账号也不变；clientId、email 是
 * 这个账号的登记信息，退出登录后留着，下次登录沿用，换账号登录成功时与 session 一起换掉；session 只在登录着时有
 */
interface Credentials {
  hostId: string;
  clientId?: string;
  email?: string;
  session?: Session;
}

/** 交给请求的 access token 与它所属的登记：client id 和登录的账号绑在一起，换了账号就是另一个 */
export interface Grant {
  token: string;
  clientId: string;
}

/** 外来的值按对象读：不是对象时当空对象 */
export const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};

/** 读全了的应答正文按 JSON 读成对象：不是 JSON、不是对象时当空对象 */
export function jsonOf(raw: string): Record<string, unknown> {
  try {
    return record(JSON.parse(raw));
  } catch {
    return {};
  }
}

/** 带 cause 的 TextError 是本插件在抛出处连原因记过日志的（写不进凭据文件、没收全登录服务的应答），接住的一处不再记 */
export const logged = (err: unknown) => err instanceof TextError && err.cause !== undefined;

const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined);

/** Bearer 令牌的写法（RFC 6750 第 2.1 节的 b64token），整串匹配：夹了换行等字符的放进请求头时，fetch 的报错会带出原值 */
const BEARER_TOKEN = /^[A-Za-z0-9._~+/-]+=*$/;

/** 等 promise 落定；signal 先结束时随即按它的原因抛出，promise 照旧做完 */
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

/**
 * 读回的凭据文件没人核：形状不对的字段当没有（access token 与令牌端点交回的一样要合 Bearer 令牌的写法），hostId 都没有的整份
 * 不认
 */
function credentialsOf(r: Record<string, unknown>): Credentials | undefined {
  const hostId = text(r.hostId);
  if (!hostId) return undefined;
  const clientId = text(r.clientId);
  const s = record(r.session);
  const accessToken = text(s.accessToken);
  const refreshToken = text(s.refreshToken);
  const session =
    clientId && accessToken && BEARER_TOKEN.test(accessToken) && refreshToken && typeof s.expiresAt === 'number'
      ? { accessToken, refreshToken, expiresAt: s.expiresAt }
      : undefined;
  return { hostId, clientId, email: text(r.email), session };
}

/**
 * 令牌端点的应答写成 session：refresh_token 没给时沿用上一份（续期可以不换），合 Bearer 令牌写法的 access_token 与正数的
 * expires_in 必须有
 */
function sessionOf(b: Record<string, unknown>, previous?: Session): Session {
  const accessToken = text(b.access_token);
  const refreshToken = text(b.refresh_token) ?? previous?.refreshToken;
  if (
    !accessToken ||
    !BEARER_TOKEN.test(accessToken) ||
    !refreshToken ||
    typeof b.expires_in !== 'number' ||
    !(b.expires_in > 0)
  ) {
    throw new TextError(t('tokenMalformed'));
  }
  return { accessToken, refreshToken, expiresAt: Date.now() + b.expires_in * 1000 };
}

/**
 * id_token 的声明，不验签：它是用授权码直接向令牌端点换来的（TLS 认得出对端），按 OpenID Connect 这种情形可以不验签，
 * 只核 nonce 与 aud 是不是这次登录的、有没有 sub
 */
function claimsOf(idToken: unknown): Record<string, unknown> {
  try {
    const claims: unknown = JSON.parse(Buffer.from(String(idToken).split('.')[1] ?? '', 'base64url').toString('utf8'));
    if (typeof claims === 'object' && claims !== null) return claims as Record<string, unknown>;
  } catch {}
  throw new TextError(t('idTokenInvalid'));
}

const base64url = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');
const randomToken = (size: number) => base64url(crypto.getRandomValues(new Uint8Array(size)));

/** 令牌端点拒绝了请求（429 以外的 4xx）：code 是它报的 error */
class TokenRejected extends DeniedError {
  constructor(
    readonly code: string | undefined,
    status: number,
  ) {
    super(t('tokenRejected', { status, code: code ?? '' }));
  }
}

// ===== 登录 =====

type Server = Awaited<ReturnType<Network['serve']>>;
type CallbackArgs = Parameters<ServeHandlers['request']>;

/** 点了「登录」、等浏览器回来的这一次 */
interface Pending {
  url: string;
  state: string;
  nonce: string;
  verifier: string;
  redirect: string;
  /** 沿用的 client id；第一次登录与换账号时没有，由回调带回 */
  clientId?: string;
  server?: Server;
  timer?: ReturnType<typeof setTimeout>;
  /** 回调已经来过（state 对得上的那一次），之后的不再处理 */
  answered: boolean;
  /** 点登录时点过几次退出登录：之后又点了的，这次登录作废 */
  signOuts: number;
}

/** 登录状态只看令牌：有一次登录在等浏览器另由 link 表示，已登录时再点登录照样算已登录 */
type AccountState = 'signedIn' | 'signedOut' | 'expired';

interface AccountDeps {
  storage: PluginDirStorage;
  network: Network;
  logger: Logger;
  /** 这次激活的中止信号 */
  signal: AbortSignal;
  /** 登录时报给 OpenAI 的名字：宿主应用的显示名 */
  agentName: string;
  /** 回调页上给人看的一句话按读者的语言渲染 */
  render(text: TextRef): string;
  /** 登录状态变了（登录、退出、失效、等待结束）：更新模型条目与账号页 */
  changed(): Promise<void>;
  /** 不用更新模型条目时只让账号页重取：续期换了令牌、到期时刻随之变了，或点了退出登录、还没排到 */
  invalidatePage(): void;
}

/**
 * 一个 OpenAI 账号的登录状态与令牌。改登录状态的操作（点登录、回调换令牌、续期、退出）排成一队、一个接一个做，各自在轮到时
 * 读凭据：交错时后存的会盖掉先存的（退出后续期又把令牌存回来、续期盖掉新登录），两个续期同时用同一个长期令牌还会被判重用、
 * 整个登录失效。换来的令牌先存进凭据文件再交给这次请求
 */
export class Account {
  private creds: Credentials | undefined;
  /** 凭据文件里的那份：写进去了才换上。与 creds 不是同一份时，文件里的还不是现在的（上一次写不进） */
  private stored: Credentials | undefined;
  private pending: Pending | undefined;
  /** 点过几次退出登录，见 Pending.signOuts */
  private signOuts = 0;
  /** 改登录状态的操作排成的队尾 */
  private queue: Promise<unknown> = Promise.resolve();
  /** 排着或在途的续期，按它要换掉的 access token 记：同时要换同一枚的请求共用一次，落定时删掉 */
  private readonly refreshing = new Map<string, Promise<Grant>>();
  /** 续期被拒、登录失效了；退出时清掉，登录着时不看它 */
  private expired = false;
  /**
   * 生成请求把它的信号并进请求信号。退出登录一进来就中止它，从这时起状态算没登录、不再交出令牌，不等排到；排到时清掉内存里的
   * 令牌，同时换上新的
   */
  private untilSignOut = new AbortController();
  /** 上一次点「登录」没成的原因，账号页显示；再点「登录」与登录成功时清掉 */
  lastError: string | TextRef | undefined;

  constructor(private readonly deps: AccountDeps) {}

  get state(): AccountState {
    if (this.untilSignOut.signal.aborted) return 'signedOut';
    if (this.creds?.session) return 'signedIn';
    return this.expired ? 'expired' : 'signedOut';
  }

  /** 退出登录时中止的信号，见 untilSignOut */
  get signal(): AbortSignal {
    return this.untilSignOut.signal;
  }

  get email(): string | undefined {
    return this.creds?.email;
  }

  get expiresAt(): number | undefined {
    return this.creds?.session?.expiresAt;
  }

  /** 等着登录时的授权链接 */
  get link(): string | undefined {
    return this.pending?.url;
  }

  /** 读凭据文件：没有的当没登录过，认不出的记 warn、当没登录过 */
  async load(): Promise<void> {
    let raw: string;
    try {
      raw = String(await this.deps.storage.readFile(FILE, 'utf8'));
    } catch (err) {
      if (!isStorageNotFound(err)) throw err;
      return;
    }
    this.creds = this.stored = credentialsOf(jsonOf(raw));
    if (!this.creds) this.deps.logger.warn(`凭据文件 ${this.deps.storage.uri(FILE)} 认不出，按没登录过处理`);
  }

  /** 排到队尾，前面的都落定（成没成都算）才做 */
  private exclusive<T>(op: () => Promise<T>): Promise<T> {
    const run = this.queue.then(op);
    this.queue = run.catch(() => {});
    return run;
  }

  /** 写进凭据文件再换上；写不进时把原因记 warn，报给人看的「存不了凭据」，原始错误作 cause */
  private async save(creds: Credentials): Promise<void> {
    try {
      await this.deps.storage.writeFile(FILE, JSON.stringify(creds), { secret: true });
    } catch (err) {
      this.deps.logger.warn('OpenAI 账号的凭据写不进文件:', err);
      throw new TextError(t('credentialsUnsaved'), { cause: err });
    }
    this.creds = creds;
    this.stored = creds;
  }

  /** 内存里换了、还没写进凭据文件的写进去 */
  private async sync(): Promise<void> {
    if (this.creds !== this.stored) await this.save(this.creds as Credentials);
  }

  /** 登录服务请求的中止信号：自己的时限与这次激活的合起来 */
  private authSignal(): AbortSignal {
    return AbortSignal.any([AbortSignal.timeout(AUTH_TIMEOUT_MS), this.deps.signal]);
  }

  /**
   * 会话 sessionId 告诉模型服务用的编号，登录过才有：由这台机器的标识与会话 id 算出，写成 UUID，同一个会话每次、重启之后都一样，不另存。
   * 会话 id 里有聊天账号，不直接发
   */
  async conversationId(sessionId: string): Promise<string> {
    const { hostId } = this.creds as Credentials;
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${hostId}\n${sessionId}`));
    const hex = Buffer.from(digest).toString('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
  }

  /**
   * 模型请求用的 access token：现在的快到期了、或正是 rejected（服务端拒了的那一枚）时排队续期，rejected 已经换掉了的不看它。
   * 同时要换同一枚的几个请求共用排着或在途的那一次，成没成都交给每个等它的，它落定之前不另排；没登录（含点了退出登录、还没
   * 排到）、登录失效时抛给人看的错。signal 先结束时只是这个请求不再等，按它的原因抛出，续期照旧做完、存好
   */
  async token(signal?: AbortSignal, rejected?: string): Promise<Grant> {
    const { clientId, session } = this.creds ?? {};
    if (!clientId || !session || this.untilSignOut.signal.aborted) {
      throw new DeniedError(t(this.expired ? 'loginExpired' : 'notSignedIn'));
    }
    const stale = session.accessToken;
    if (stale !== rejected && session.expiresAt - Date.now() > REFRESH_AHEAD_MS) {
      return { token: stale, clientId };
    }
    let refreshed = this.refreshing.get(stale);
    if (!refreshed) {
      refreshed = this.exclusive(() => this.refresh(stale)).finally(() => this.refreshing.delete(stale));
      this.refreshing.set(stale, refreshed);
    }
    return signal ? abortable(refreshed, signal) : refreshed;
  }

  /**
   * 续期换掉 stale 这一枚并存好；长期令牌用不了了（被拒、被判重用）就清掉登录、抛要重新登录，模型随后撤下。不等撤下：撤下要先
   * 取模型列表，取列表本身可能正等着这次续期
   */
  private async refresh(stale: string): Promise<Grant> {
    // 轮到时重读：重新登录了的（现在的已经不是 stale）直接用现在的。排在前面的续期换的是更早的那一枚，换成了或轮到时已被
    // 换掉，都不会把登录判失效
    const creds = this.creds;
    const session = creds?.session;
    if (!creds?.clientId || !session) throw new DeniedError(t('notSignedIn'));
    const { clientId } = creds;
    if (session.accessToken !== stale) return { token: session.accessToken, clientId };
    // 停下之后不再发起
    this.deps.signal.throwIfAborted();
    let body: Record<string, unknown>;
    try {
      // 不接这次激活的中止信号：服务端收下请求就作废了原来的长期令牌，换来的不能半路丢掉，停下时由 close 等它存好
      body = await this.tokenRequest(
        { grant_type: 'refresh_token', client_id: clientId, refresh_token: session.refreshToken },
        AbortSignal.timeout(AUTH_TIMEOUT_MS),
      );
    } catch (err) {
      if (!(err instanceof TokenRejected) || !TERMINAL_REFRESH.has(err.code ?? '')) throw err;
      this.deps.logger.warn(`OpenAI 账号的长期令牌用不了了（${err.code}），要重新登录`);
      // 先清掉内存里的再写盘：写不进时报存不了凭据，登录照样算失效，之后的请求不再拿用不了的长期令牌续期
      this.creds = { ...creds, session: undefined };
      this.expired = true;
      void this.deps.changed();
      await this.save(this.creds);
      throw new DeniedError(t('loginExpired'));
    }
    // 先换上内存里的再写盘：写不进时报存不了凭据，换来的照样用，再续期用的也是它
    const next = sessionOf(body, session);
    this.creds = { ...creds, session: next };
    this.deps.invalidatePage();
    await this.save(this.creds);
    return { token: next.accessToken, clientId };
  }

  /**
   * 发到令牌端点：没收全应答（连不上、读到一半断开、超时）报可以重发的错并把原因记 warn，停下时按中止原因抛；限速（429）与 5xx
   * 报可以重发的错，别的 4xx 报 TokenRejected。应答不是 JSON 的当没有内容
   */
  private async tokenRequest(fields: Record<string, string>, signal: AbortSignal): Promise<Record<string, unknown>> {
    let res: Response;
    let raw: string;
    try {
      res = await this.deps.network.fetchFixed(`${AUTH}/api/accounts/oauth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ ...fields, resource: RESOURCE }),
        signal,
      });
      raw = await res.text();
    } catch (err) {
      this.deps.signal.throwIfAborted();
      this.deps.logger.warn('没收全 OpenAI 登录服务的应答:', err);
      throw new TransientError(t('authUnreachable'), { cause: err });
    }
    const body = jsonOf(raw);
    if (res.ok) return body;
    if (res.status === 429 || res.status >= 500) throw new TransientError(t('authUpstream', { status: res.status }));
    // error 有字符串与带 code 的对象两种写法
    throw new TokenRejected(text(body.error) ?? text(record(body.error).code), res.status);
  }

  /**
   * 点了「登录」：先关掉上一次没完成的，在 127.0.0.1 的空闲端口上开回调口，备好 PKCE、state、nonce 与授权链接，10 分钟没完成
   * 就关掉。这台机器的标识在第一次登录之前存下；已登记过的沿用 client id、带上次的邮箱，第一次的与换账号的（another）带应用名
   * 做动态注册。排队期间点了退出登录的作废，不开回调口
   */
  signIn(another: boolean): Promise<void> {
    const { signOuts } = this;
    return this.exclusive(() => this.start(signOuts, another));
  }

  private async start(signOuts: number, another: boolean): Promise<void> {
    if (signOuts !== this.signOuts) throw new TextError(t('callbackStale'));
    this.cancel();
    this.lastError = undefined;
    if (!this.creds) await this.save({ hostId: `urn:uuid:${crypto.randomUUID()}` });
    const creds = this.creds as Credentials;
    const clientId = another ? undefined : creds.clientId;
    const verifier = randomToken(32);
    const challenge = base64url(
      new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))),
    );
    const pending: Pending = {
      url: '',
      state: randomToken(16),
      nonce: randomToken(16),
      verifier,
      redirect: '',
      clientId,
      answered: false,
      signOuts,
    };
    const server = await this.deps.network.serve(
      { host: '127.0.0.1', port: 0 },
      { request: (req, res) => void this.answer(pending, req, res) },
    );
    // 开好之前插件停下了：停下时的 cancel 已经跑过，这个口没人会关
    if (this.deps.signal.aborted) {
      server.close();
      this.deps.signal.throwIfAborted();
    }
    // 监听之后的错误（如接连接时文件句柄用尽）没人接会让进程崩掉；只影响那一个连接，口照样开着
    server.on('error', err => this.deps.logger.warn('登录回调口出错:', err));
    pending.server = server;
    const { port } = server.address() as { port: number };
    pending.redirect = `http://127.0.0.1:${port}/auth/callback`;
    const query = new URLSearchParams({
      client_id: clientId ?? DYNAMIC_CLIENT,
      ext_agent_host_id: creds.hostId,
      response_type: 'code',
      redirect_uri: pending.redirect,
      scope: SCOPE,
      resource: RESOURCE,
      state: pending.state,
      nonce: pending.nonce,
      code_challenge_method: 'S256',
      code_challenge: challenge,
    });
    if (!clientId) query.set('agent_name_hint', this.deps.agentName);
    else if (creds.email) query.set('login_hint', creds.email);
    pending.url = `${AUTH}/api/accounts/authorize?${query}`;
    pending.timer = setTimeout(() => {
      this.cancel();
      void this.deps.changed();
    }, LOGIN_WINDOW_MS);
    pending.timer.unref();
    this.pending = pending;
  }

  /**
   * 插件停下时：关掉等着的回调口，等排着的操作落定，之后凭据文件还不是现在的就再写一次（写不进只记 warn），至多等
   * CLOSE_WAIT_MS，等满还没落定记 warn。续期之外的请求接这次激活的中止信号，此时已经停下
   */
  async close(): Promise<void> {
    this.cancel();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settled = await Promise.race([
      this.queue.then(() => true),
      new Promise<false>(resolve => {
        timer = setTimeout(() => resolve(false), CLOSE_WAIT_MS);
      }),
    ]);
    clearTimeout(timer);
    // 再写不进时 save 已记 warn
    if (settled) await this.sync().catch(() => {});
    else {
      this.deps.logger.warn(
        `停下时等登录与续期的操作落定等了 ${CLOSE_WAIT_MS / 1000} 秒还没完，不再等：续期换来的令牌可能没存进凭据文件，之后报登录失效就重新登录`,
      );
    }
  }

  /** 关掉等着的回调口（再点登录、等待超时、回调处理完、退出登录、插件停下时） */
  private cancel(): void {
    const pending = this.pending;
    if (!pending) return;
    this.pending = undefined;
    clearTimeout(pending.timer);
    pending.server?.close();
  }

  /**
   * 浏览器回到回调口：只认 GET /auth/callback 且 state 对得上的那一次，处理期间再来的回「用过了」。处理完（换令牌、存凭据、
   * 更新模型与账号页）再回一页给人看的话，回调口随即关掉
   */
  private async answer(pending: Pending, ...[req, res]: CallbackArgs): Promise<void> {
    const reply = (status: number, message: TextRef) => {
      const body = this.deps
        .render(message)
        .replace(/[&<>"]/g, c => `&#${c.charCodeAt(0)};`)
        .replace(/\n/g, '<br>');
      res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', connection: 'close' });
      res.end(`<!doctype html><meta charset="utf-8"><p>${body}</p>`);
    };
    // 请求目标是外来的，解析不了的（如 //%zz）同样回 404
    const url = URL.parse(req.url ?? '/', pending.redirect);
    if (req.method !== 'GET' || url?.pathname !== '/auth/callback') return reply(404, t('callbackNotFound'));
    if (url.searchParams.get('state') !== pending.state || pending.answered) return reply(400, t('callbackStale'));
    pending.answered = true;
    let status = 200;
    let message = t('callbackDone');
    try {
      await this.exclusive(() => this.complete(pending, url.searchParams));
      this.lastError = undefined;
    } catch (err) {
      if (!logged(err)) this.deps.logger.warn('OpenAI 账号登录没成:', err);
      this.lastError = textOf(err);
      status = 400;
      message = t('callbackFailed', { reason: this.lastError });
    }
    if (this.pending === pending) this.cancel();
    await this.deps.changed();
    reply(status, message);
  }

  /**
   * 回调带回的授权结果换成令牌，核过 id_token 与授予的范围再存；点登录之后点过退出登录的作废。本机还没有 client id 时，动态注册
   * 签发的那个在换令牌之前先存下：换令牌没成也留着，再点登录沿用它，不再登记一个应用。已有的（换账号）留到最后一步存下新的才
   * 换掉，没走到那一步的照旧用原来的
   */
  private async complete(pending: Pending, params: URLSearchParams): Promise<void> {
    if (pending.signOuts !== this.signOuts) throw new TextError(t('callbackStale'));
    const error = params.get('error');
    if (error) throw new TextError(t('loginDenied', { error }));
    const code = params.get('code');
    const clientId = params.get('client_id') ?? pending.clientId;
    if (!code || !clientId || clientId === DYNAMIC_CLIENT) throw new TextError(t('loginIncomplete'));
    if (pending.clientId && clientId !== pending.clientId) throw new TextError(t('loginClientMismatch'));
    const creds = this.creds as Credentials;
    if (!creds.clientId) await this.save({ ...creds, clientId });
    const body = await this.tokenRequest(
      {
        grant_type: 'authorization_code',
        client_id: clientId,
        code,
        code_verifier: pending.verifier,
        redirect_uri: pending.redirect,
      },
      this.authSignal(),
    );
    const claims = claimsOf(body.id_token);
    const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (claims.nonce !== pending.nonce || !audience.includes(clientId) || !text(claims.sub)) {
      throw new TextError(t('idTokenInvalid'));
    }
    const session = sessionOf(body);
    // 授予的范围与请求的相同时应答可以不写 scope（RFC 6749 第 5.1 节）
    const { scope } = body;
    if (!(typeof scope === 'string' ? scope : SCOPE).split(' ').includes(PLAN_SCOPE)) {
      throw new TextError(t('loginNoPlanScope'));
    }
    await this.save({ hostId: creds.hostId, clientId, email: text(claims.email), session });
    this.deps.logger.info('OpenAI 账号已登录');
  }

  /**
   * 退出登录：一进来就中止 untilSignOut，在飞的生成请求随之停下，状态算没登录、不再交出令牌；作废还排着的登录与登录回调，关掉
   * 等着的回调口，让账号页重取。排到时先清掉内存里的令牌、换上新的 untilSignOut、撤下模型条目，再吊销长期令牌（吊销地址取自
   * 登录服务的 OpenID 配置），不管吊销成没成（含插件停下、吊销的请求随之中止）都把留下登记信息的凭据写盘，之前没写进文件的这时同样
   * 再写。写进去了交回远端确认吊销了没有；写不进时报存不了凭据，吊销也没成的一并写明，本地照样已退出。停下时 close 等这次写盘
   * 落定
   */
  async signOut(): Promise<boolean> {
    this.untilSignOut.abort();
    this.signOuts++;
    this.cancel();
    this.deps.invalidatePage();
    return this.exclusive(async () => {
      // 点退出时正在开的回调口，排到这里才开好
      this.cancel();
      this.expired = false;
      const creds = this.creds;
      if (creds?.session) this.creds = { ...creds, session: undefined };
      this.untilSignOut = new AbortController();
      // 状态已是没登录，这次取模型列表不要令牌；正在取的那次若在等续期，那次续期排在这次退出之前、已经落定
      await this.deps.changed();
      let confirmed = true;
      if (creds?.session && creds.clientId) {
        await this.revoke(creds.clientId, creds.session.refreshToken).catch(err => {
          confirmed = false;
          this.deps.logger.warn('吊销 OpenAI 长期令牌没成，本地照样退出:', err);
        });
      }
      // 写不进时 save 已记 warn
      await this.sync().catch(err => {
        throw confirmed ? err : new TextError(textClauses([textOf(err), t('signedOutUnconfirmed')]), { cause: err });
      });
      return confirmed;
    });
  }

  private async revoke(clientId: string, refreshToken: string): Promise<void> {
    const config = await this.deps.network.fetchFixed(`${AUTH}/.well-known/openid-configuration`, {
      signal: this.authSignal(),
    });
    if (!config.ok) {
      await config.body?.cancel().catch(() => {});
      throw new Error(`OpenID 配置 ${config.status}`);
    }
    const endpoint = text(record(await config.json()).revocation_endpoint);
    if (!endpoint?.startsWith(`${AUTH}/`)) throw new Error(`OpenID 配置里的吊销地址不在登录服务上：${endpoint}`);
    const res = await this.deps.network.fetchFixed(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: refreshToken, token_type_hint: 'refresh_token', client_id: clientId }),
      signal: this.authSignal(),
    });
    await res.body?.cancel().catch(() => {});
    if (!res.ok) throw new Error(`吊销 ${res.status}`);
  }
}
