/**
 * HTTP 工具组 —— 网络请求能力
 *
 * 提供：
 * - http_request: 发送 HTTP 请求（GET/POST/PUT/DELETE 等）
 * - http_download: 下载文件存到本机（经触及判定）
 */

import type { FetchUntrustedError, Network } from '@aalis/api-network';
import { localCall } from '@aalis/api-storage';
import { type BoundTools, wrapUntrustedContent } from '@aalis/api-tools';
import { isTextError } from '@aalis/schema-i18n';
import { decodeUtf8Text } from '@aalis/util-file-signature';
import type { LocalDeps } from './local.js';

interface HttpConfig extends LocalDeps {
  defaultTimeout: number;
  maxResponseSize: number;
  /** 两个工具取的网址来自模型或用户：经网络服务当不可信网址取 */
  network: Pick<Network, 'fetchUntrusted'>;
}

/** 流式读取响应体，累计超过 maxBytes 立即中止并抛错——防无 Content-Length 时全量缓冲耗尽内存。 */
async function readBodyCapped(response: Response, maxBytes: number): Promise<Buffer> {
  if (!response.body) return Buffer.from(await response.arrayBuffer());
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new Error(`响应体过大，超过限制 ${maxBytes} 字节`);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

/** 这种编码的严格解码器（解不开就抛错）；TextDecoder 不认的编码名为 undefined */
function strictDecoder(label: string) {
  try {
    return new TextDecoder(label, { fatal: true });
  } catch {
    return undefined;
  }
}

/**
 * 按服务端声明的 charset（Content-Type 的 charset 参数）解成文本，没声明的与 TextDecoder 不认的按 UTF-8；解不开与含 NUL
 * 字节（二进制的特征）的 text 为 null。encoding 是用的编码名，解不开时写进「不是 … 文本」
 */
function decodeBody(bytes: Uint8Array, contentType: string): { text: string | null; encoding: string } {
  const declared = /;\s*charset\s*=\s*"?([^";\s]+)/i.exec(contentType)?.[1] ?? '';
  const decoder = declared ? strictDecoder(declared) : undefined;
  if (!decoder) return { text: decodeUtf8Text(bytes), encoding: 'UTF-8' };
  try {
    const text = decoder.decode(bytes);
    return { text: text.includes('\0') ? null : text, encoding: declared };
  } catch {
    return { text: null, encoding: declared };
  }
}

/** 不改对方状态的方法：没拿到应答时再发一次没有害处 */
const SAFE_METHODS = ['GET', 'HEAD', 'OPTIONS'];

/**
 * fetchUntrusted 第一跳的这个报错出在请求发出之前：参数不对（TypeError，不带 cause）、出口拒绝（网络服务的文字报错）、域名解析
 * 不了、连接没建立成。fetch 把网络错误包成 TypeError，原因在 cause 里；试了几个地址的，各自的原因在 cause.errors 里。认不出的不算
 */
function neverSent(err: unknown): boolean {
  if (isTextError(err)) return true;
  const { cause, errors, code, syscall } = err as {
    cause?: unknown;
    errors?: unknown[];
    code?: string;
    syscall?: string;
  };
  if (cause) return neverSent(cause);
  if (errors) return errors.every(neverSent);
  return (
    err instanceof TypeError || syscall === 'getaddrinfo' || syscall === 'connect' || code === 'UND_ERR_CONNECT_TIMEOUT'
  );
}

export function registerHttpTools(tools: BoundTools, config: HttpConfig): void {
  // ==================== http_request ====================
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'http_request',
        description:
          '发送 HTTP 请求。支持 GET、POST、PUT、DELETE、PATCH 等方法。' +
          '可用于调用 API、检查服务状态、获取网页内容等。' +
          '返回 status（状态码）、head（状态说明与响应头）与 body（正文）；head 与 body 来自对方服务器，按不可信内容给出。',
        parameters: {
          type: 'object',
          properties: {
            url: {
              type: 'string',
              description: 'HTTP(S) URL',
            },
            method: {
              type: 'string',
              description: 'HTTP 方法（默认 GET）',
            },
            headers: {
              type: 'object',
              description: '请求头（键值对）',
            },
            body: {
              type: 'string',
              description: '请求正文（POST/PUT/PATCH 时使用），原样发出，不补请求头；要发 JSON 用 json',
            },
            json: {
              type: 'object',
              description:
                '按 JSON 发出的请求正文（POST/PUT/PATCH 时使用）；请求头里没写 Content-Type 时补 application/json。与 body 只给一个',
            },
            timeout: {
              type: 'number',
              description: `请求超时毫秒数（默认 ${config.defaultTimeout}）`,
            },
          },
          required: ['url'],
          additionalProperties: false,
        },
      },
    },
    policy: { level: 2, confirm: false },
    handler: async (args, callCtx) => {
      const url = args.url as string;
      const method = ((args.method as string) || 'GET').toUpperCase();
      const headers = (args.headers as Record<string, string>) || {};
      const body = args.body as string | undefined;
      const json = args.json;
      const timeout = (args.timeout as number) || config.defaultTimeout;
      if (body !== undefined && json !== undefined) return JSON.stringify({ error: 'body 与 json 只能给一个' });
      // 改对方状态的请求可能已经发出之后，各处失败的报错后面都接这一句
      const executed = SAFE_METHODS.includes(method) ? '' : '（对方可能已经执行，先查再决定要不要重发）';
      let sent = false;

      try {
        // 超时与执行器给这次调用的中止信号谁先到按谁停
        const deadline = AbortSignal.timeout(timeout);
        const signal = callCtx.signal ? AbortSignal.any([deadline, callCtx.signal]) : deadline;
        const fetchOptions: RequestInit = { method, headers, signal };

        // 字符串正文原样发出（fetch 给 text/plain;charset=UTF-8），不猜它是不是 JSON
        const payload = json !== undefined ? JSON.stringify(json) : body;
        if (payload && ['POST', 'PUT', 'PATCH'].includes(method)) {
          fetchOptions.body = payload;
          if (json !== undefined && !new Headers(headers).has('content-type')) {
            fetchOptions.headers = { ...headers, 'Content-Type': 'application/json' };
          }
        }

        const response = await config.network.fetchUntrusted(url, fetchOptions).catch((err: FetchUntrustedError) => {
          // 到时与被停说不出停在哪一步，按可能已经发出；跳转之后才失败的，第一跳已经发出
          sent = signal.aborted || err.requestSent === true || !neverSent(err);
          throw err;
        });
        sent = true;
        // 状态说明与响应头由对方服务器写，和正文一样是不可信内容
        const head = wrapUntrustedContent(
          JSON.stringify({ statusText: response.statusText, headers: Object.fromEntries(response.headers.entries()) }),
          `HTTP 响应头 ${url}`,
        );
        const contentType = response.headers.get('content-type') || '';
        const contentLength = parseInt(response.headers.get('content-length') || '0', 10);

        // 检查响应大小：超限的不读，取消响应体，不占着连接。没有正文的（HEAD 与 304 的应答）报的是对应 GET 的长度，不算超限
        if (response.body && contentLength > config.maxResponseSize) {
          await response.body.cancel();
          return JSON.stringify({
            status: response.status,
            error: `响应体过大 (${contentLength} 字节)，超过限制 ${config.maxResponseSize} 字节${executed}`,
            head,
          });
        }

        // 流式读取并设上限：无 Content-Length 时也不会全量缓冲耗尽内存
        const bodyBuf = await readBodyCapped(response, config.maxResponseSize);
        // 是不是文本按内容判（服务端声明的类型是标签）：按声明的编码解不开的（二进制，或编码与声明的不符）只返回元信息；
        // 声明是 JSON 的美化
        const { text, encoding } = decodeBody(bodyBuf, contentType);
        let responseBody: string;
        if (text === null) {
          responseBody = `[不是 ${encoding} 文本, ${bodyBuf.byteLength} 字节, Content-Type: ${contentType}]`;
        } else if (contentType.includes('application/json')) {
          try {
            responseBody = JSON.stringify(JSON.parse(text), null, 2);
          } catch {
            responseBody = text;
          }
        } else {
          responseBody = text;
        }

        // 截断过长的响应
        if (Buffer.byteLength(responseBody, 'utf-8') > config.maxResponseSize) {
          responseBody =
            Buffer.from(responseBody, 'utf-8').subarray(0, config.maxResponseSize).toString('utf-8') +
            '\n...[响应截断]';
        }

        return JSON.stringify({
          status: response.status,
          head,
          body: wrapUntrustedContent(responseBody, `HTTP 响应 ${url}`),
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return JSON.stringify({ error: `请求失败：${message}${sent ? executed : ''}` });
      }
    },
  });

  // ==================== http_download ====================
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'http_download',
        description: '从 URL 下载文件存到本机。保存路径用绝对路径，或相对当前目录的路径。',
        parameters: {
          type: 'object',
          properties: {
            url: {
              type: 'string',
              description: '下载链接',
            },
            savePath: {
              type: 'string',
              description: '保存路径：绝对路径，或相对当前目录的路径',
            },
          },
          required: ['url', 'savePath'],
          additionalProperties: false,
        },
      },
    },
    // 只限 owner、不声明确认，没有范围内门槛（存到范围内也只有 owner 能下）；存到哪按写交判定，问不问只看档位与判定
    policy: { level: 'owner', confirm: false },
    touches: ['local:write', 'local:network'],
    inOrder: true,
    // 大文件下载可能很久：等多久由执行器的让出时限管，停只认执行器给这次调用的中止信号
    background: {},
    handler: async (args, callCtx) => {
      const url = args.url as string;
      try {
        // 先判存到哪与联网，过了才下
        const local = await localCall(config, callCtx);
        const path = local.credential.at(args.savePath as string);
        const files = await local.open([{ effect: 'write', path }, { effect: 'network' }]);
        const response = await config.network.fetchUntrusted(url, { signal: callCtx.signal });

        // 不下的响应体一律取消，不占着连接
        if (!response.ok) {
          await response.body?.cancel();
          return JSON.stringify({
            error: `下载失败：HTTP ${response.status} ${response.statusText}`,
          });
        }

        const contentLength = Number(response.headers.get('content-length') || 0);
        if (contentLength > config.maxResponseSize) {
          await response.body?.cancel();
          return JSON.stringify({
            error: `下载内容过大 (${contentLength} 字节)，超过限制 ${config.maxResponseSize} 字节`,
          });
        }

        // 流式读取并设上限：无 Content-Length 时也不会全量缓冲耗尽内存（超限即中止抛错）
        const buffer = await readBodyCapped(response, config.maxResponseSize);

        return JSON.stringify({
          path: await files.writeFile(path, buffer),
          size: buffer.length,
          contentType: response.headers.get('content-type') || 'unknown',
          message: '下载完成',
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return JSON.stringify({ error: `下载失败：${message}` });
      }
    },
  });
}
