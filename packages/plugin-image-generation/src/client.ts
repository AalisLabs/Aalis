// ============================================================
// client.ts — 向图像接口要一张图
//
// 给了图走 images/edits（表单），没给走 images/generations（JSON），都是 OpenAI 的写法。只发一次：对方断线照样计费，5xx 也可能是画完了、
// 回来的路上断的，自动重发会多收一次。没成时报错写明是哪一种：没有生成、可以再试，还是可能已经收费、不要自己再试；认不出发没发
// 出去的按发出去了说。报错的文字是给模型看的。
// ============================================================

import { Buffer } from 'node:buffer';
import { type ChatResponse, describeError, responseErrors, tokenUsage } from '@aalis/api-llm';
import { type Network, neverSent, readCapped } from '@aalis/api-network';
import { isTextError, toSource } from '@aalis/schema-i18n';
import { errorIn, quotaExhausted } from '@aalis/util-openai-compat';
import { truncateChars } from '@aalis/util-text-normalize';
import type { PreparedImage } from './prepare.js';

const { bodyExcerpt, upstreamMessage } = responseErrors(truncateChars);

const MIB = 1024 * 1024;
/** 高画质的一张要 6 到 10 分钟 */
const REQUEST_TIMEOUT_MINUTES = 10;
/** 应答里的图是 base64，比原图大三分之一 */
const MAX_REPLY_BYTES = 64 * MIB;
const MAX_IMAGE_BYTES = 40 * MIB;
const DOWNLOAD_TIMEOUT_MS = 60_000;

/** 说不准收没收费的，报错都以这句收尾 */
export const MAYBE_CHARGED = '可能已经收费，不要自己再试，先告诉对方';

interface ImageRequest {
  prompt: string;
  /** 要改的图，空的是从零画 */
  images: readonly PreparedImage[];
  size?: string;
}

/** 配置里写的图像服务 */
interface ImageService {
  baseUrl: string;
  apiKey: string;
  model: string;
  quality: string;
}

/** 图像服务回了 2xx 的应答：图写成 base64 或网址，都没有时 said 是它说的话 */
interface ImageReply {
  usage: ChatResponse['usage'];
  base64?: string;
  url?: string;
  said: string;
}

const reasonOf = (err: unknown) => toSource(describeError(err));

/** 应答里说的话：认得出的报错说明，否则正文的开头 */
const saidIn = (body: string) => upstreamMessage(body) || bodyExcerpt(body);

const text = (value: unknown) => (typeof value === 'string' ? value : undefined);

/** 图像服务明说没成（状态码不是 2xx，或应答写明额度用完）时的报错 */
function refusal(status: number, body: string): Error {
  const error = errorIn(body);
  const said = saidIn(body);
  const reason = said ? `HTTP ${status}：${said}` : `HTTP ${status}`;
  if (status === 402 || quotaExhausted(error)) {
    return new Error(`图像服务的额度用完了（${reason}），没有生成，要 owner 去充值，再试没有用`);
  }
  if (status === 429) return new Error(`图像服务现在忙（${reason}），没有生成，过一会儿可以再试`);
  if (status === 401 || status === 404) {
    return new Error(`图像服务不认配置里的密钥、地址或模型（${reason}），没有生成，要 owner 检查配置`);
  }
  if (status === 403 || /moderation|content_policy/.test(String(Object(error).code))) {
    return new Error(`图像服务不给做（${reason}），多半是内容审核，原样再试没有用`);
  }
  // 408 是中间一层等到时，与 5xx 一样说不准画没画
  if (status < 500 && status !== 408) {
    return new Error(`图像服务拒绝了（${reason}），没有生成，照它说的改了再试`);
  }
  return new Error(`图像服务出错（${reason}），${MAYBE_CHARGED}`);
}

/** 发一次请求，交回图像服务的应答；没连上、没等到或它说没成时抛错，消息就是给模型看的说法 */
export async function requestImage(
  { prompt, images, size }: ImageRequest,
  { baseUrl, apiKey, model, quality }: ImageService,
  network: Pick<Network, 'fetchFixed'>,
  signal: AbortSignal,
): Promise<ImageReply> {
  signal.throwIfAborted();
  const fields = Object.entries({ model, prompt, size, quality }).filter((field): field is [string, string] =>
    Boolean(field[1]),
  );
  const headers: Record<string, string> = { Authorization: `Bearer ${apiKey}` };
  let endpoint = 'images/generations';
  let body: FormData | string;
  if (images.length > 0) {
    endpoint = 'images/edits';
    body = new FormData();
    for (const [name, value] of fields) body.append(name, value);
    for (const image of images) {
      body.append(
        images.length > 1 ? 'image[]' : 'image',
        new Blob([image.body], { type: image.contentType }),
        image.name,
      );
    }
  } else {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(Object.fromEntries(fields));
  }

  const limited = AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MINUTES * 60_000)]);
  const lost = (err: unknown) => {
    const reason = signal.aborted
      ? '被停下了'
      : limited.aborted
        ? `等满了 ${REQUEST_TIMEOUT_MINUTES} 分钟`
        : reasonOf(err);
    return new Error(`请求已经发给图像服务，没等到结果（${reason}），${MAYBE_CHARGED}`, { cause: err });
  };
  const response = await network
    .fetchFixed(`${baseUrl.replace(/\/+$/, '')}/${endpoint}`, { method: 'POST', headers, body, signal: limited })
    .catch(err => {
      if (limited.aborted || !neverSent(err)) throw lost(err);
      // 设置写错的等多久都一样：网络服务自己拒绝的（出口没有定义），与请求造不出来的（密钥里有请求头不收的字）
      const next = isTextError(err)
        ? '要 owner 检查网络插件的设置'
        : err instanceof TypeError && !err.cause
          ? '要 owner 检查图像生成插件的 API Key'
          : '过一会儿可以再试';
      throw new Error(`请求没发到图像服务（${reasonOf(err)}），没有生成，${next}`, { cause: err });
    });
  const bytes = await readCapped(response, MAX_REPLY_BYTES).catch(err => {
    throw lost(err);
  });
  if (!bytes) throw lost(new Error(`应答超过 ${MAX_REPLY_BYTES / MIB} MiB`));
  const reply = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString();
  if (!response.ok) throw refusal(response.status, reply);

  let parsed: unknown;
  try {
    parsed = JSON.parse(reply);
  } catch {
    // 不是 JSON 的 2xx 里没有图，原文写进报错
  }
  const { data, usage, error } = Object(parsed);
  if (quotaExhausted(error)) throw refusal(response.status, reply);
  const image = Object(Array.isArray(data) ? data[0] : undefined);
  const base64 = text(image.b64_json);
  const url = text(image.url);
  return {
    usage: tokenUsage(Object(usage).input_tokens, Object(usage).output_tokens),
    base64,
    url,
    said: base64 || url ? '' : saidIn(reply),
  };
}

/** 取出应答里的图；写成网址的约 10 分钟失效，当场下载。没有图、下载不了时抛错 */
export async function imageBytes(
  { base64, url, said }: ImageReply,
  network: Pick<Network, 'fetchUntrusted'>,
  signal: AbortSignal,
): Promise<Uint8Array> {
  if (base64) return Buffer.from(base64, 'base64');
  if (!url) throw new Error(`图像服务没有给图，它说：${said}`);
  try {
    const response = await network.fetchUntrusted(url, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)]),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`HTTP ${response.status}`);
    }
    const bytes = await readCapped(response, MAX_IMAGE_BYTES);
    if (!bytes) throw new Error(`超过 ${MAX_IMAGE_BYTES / MIB} MiB`);
    return bytes;
  } catch (err) {
    throw new Error(`图画好了，下载失败（${reasonOf(err)}）`, { cause: err });
  }
}
