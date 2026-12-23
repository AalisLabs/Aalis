import type { Network } from '@aalis/api-network';
import type { ReachCredential, ReachService } from '@aalis/api-reach';
import { type BoundStorage, isWebUrl, localCall, readLocalFileWithin } from '@aalis/api-storage';
import type { ToolCallContext } from '@aalis/api-tools';
import { detectMediaFormat, FILE_HEAD_BYTES, type MediaFormat } from '@aalis/util-file-signature';
import type { DocSessionManager } from './session.js';

/** XML 1.0 的字符范围按码点判断，保留完整的代理对。竖直制表与换页表示换行。 */
export function xmlText(text: string): string {
  return text.replace(/[^\t\n\r\x20-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu, ch =>
    ch === '\v' || ch === '\f' ? '\n' : '',
  );
}

/**
 * 核对十六进制颜色，交回去掉 #、换成大写的写法。hex 是收的位数，format 是写给模型的说法；颜色名、rgb() 等别的写法报错，
 * 不交给库去猜：写错的颜色库会照写进文件或换成黑色
 */
export function hexColor(color: string, hex: RegExp, format: string): string {
  const digits = color.replace(/^#/, '').toUpperCase();
  if (!hex.test(digits)) throw new Error(`颜色要写成${format}：${color}`);
  return digits;
}

export type CellValue = string | number | boolean | null;
export const cellRow = { type: 'array', items: { type: ['string', 'number', 'boolean', 'null'] } };

export function checkImageSize(width?: number, height?: number) {
  for (const side of [width, height]) {
    if (side !== undefined && (!Number.isFinite(side) || side <= 0)) throw new Error('图片宽高必须是有限正数');
  }
}

/** 碰本机的读写：按这次调用经触及判定，经存储的本机文件视图 */
export interface OfficeLocal {
  readonly reach: ReachService;
  readonly storage: Pick<BoundStorage, 'local'>;
}

/** 保存工具的可选参数 filename：给了存到它，没给存到建文档时给的位置（没批的保存文档留着，可以换个位置再存） */
export function saveParameters() {
  return {
    type: 'object' as const,
    properties: {
      docId: { type: 'string', description: '文档会话 ID' },
      filename: {
        type: 'string',
        description: '保存文件名、相对当前目录的路径或绝对路径。省略时使用创建文档时指定的位置',
      },
    },
    required: ['docId'],
  };
}

/** 保存位置：非空白的文件名接在这次调用的当前目录后（绝对路径原样），取规整后的绝对路径 */
export function documentPath(credential: Pick<ReachCredential, 'at'>, filename: string): string {
  if (!filename.trim()) throw new Error('保存路径不能为空');
  return credential.at(filename);
}

/** 把文档存到本机：给了 filename 存到它，没给存到建文档时解析出的位置，按写交判定；交回写入的真实路径 */
export async function saveLocal(
  local: OfficeLocal,
  ctx: ToolCallContext,
  session: ReturnType<DocSessionManager['beginSave']>,
  data: Buffer,
  filename?: string,
): Promise<string> {
  const call = await localCall(local, ctx);
  const path = filename === undefined ? session.path : documentPath(call.credential, filename);
  const files = await call.open([{ effect: 'write', path }]);
  ctx.signal?.throwIfAborted();
  session.assertCurrent();
  return files.writeFile(path, data);
}

/** 远程图片下载与 plugin-media、ASR 同口径：20 MiB 上限，连接加读完响应体共 15 秒。 */
const DOWNLOAD_MAX_BYTES = 20 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 15_000;

/**
 * 从网址或本机路径加载图片，格式按文件头认（不看扩展名与 Content-Type），内容不是图片的抛错。
 * - http/https 网址按联网条件交触及判定，再限时、限量下载。
 * - 其它是本机路径：接在当前目录后，按读交判定，经本机文件视图限量读
 */
export async function loadImage(
  local: OfficeLocal,
  network: Pick<Network, 'fetchUntrusted'>,
  source: string,
  ctx: ToolCallContext,
): Promise<{ buffer: Buffer; format: MediaFormat }> {
  const buffer = isWebUrl(source)
    ? await downloadImage(local, network, source, ctx)
    : await readLocal(local, ctx, source);
  const format = detectMediaFormat(buffer.subarray(0, FILE_HEAD_BYTES));
  if (format?.kind !== 'image') throw new Error(`不是图片：${source}`);
  return { buffer, format };
}

/**
 * 下载之前按联网交触及的判定（档位许可联网的在范围内，不许可的要问）。取不可信网址只判目标与跟随跳转，不带超时也不限体积：
 * 源地址来自模型或用户，慢速对端会让整轮工具调用一直阻塞，超大响应整块读进内存。体积按流式累计判定——无 Content-Length 的
 * 响应要全部读完才看得到大小。
 */
async function downloadImage(
  local: OfficeLocal,
  network: Pick<Network, 'fetchUntrusted'>,
  source: string,
  ctx: ToolCallContext,
): Promise<Buffer> {
  const { signal } = ctx;
  const { credential } = await localCall(local, ctx);
  const verdict = await credential.require([{ effect: 'network' }], judgments => ctx.approveFor(judgments));
  if (!verdict.allowed) throw new Error(verdict.message);
  const timeout = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
  const resp = await network.fetchUntrusted(source, { signal: signal ? AbortSignal.any([timeout, signal]) : timeout });
  if (!resp.ok) {
    // 响应体不读也要取消，释放底层连接
    await resp.body?.cancel().catch(() => {});
    throw new Error(`图片下载失败：${resp.status} ${source}`);
  }
  const declared = Number(resp.headers.get('content-length'));
  if (declared > DOWNLOAD_MAX_BYTES) {
    await resp.body?.cancel().catch(() => {});
    throw new Error(`图片过大 (${declared} > ${DOWNLOAD_MAX_BYTES})：${source}`);
  }
  if (!resp.body) throw new Error(`图片下载失败：上游无响应体 ${source}`);
  const reader = resp.body.getReader();
  const chunks: Buffer[] = [];
  let received = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > DOWNLOAD_MAX_BYTES) {
      await reader.cancel().catch(() => {});
      throw new Error(`图片过大 (流式累计 > ${DOWNLOAD_MAX_BYTES})：${source}`);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

/** 本机图片与 plugin-image-sender 发本机文件同口径：最多读 100 MiB，超了读到上限就停 */
const LOCAL_MAX_BYTES = 100 * 1024 * 1024;

async function readLocal(local: OfficeLocal, ctx: ToolCallContext, source: string): Promise<Buffer> {
  const call = await localCall(local, ctx);
  const path = call.credential.at(source);
  const bytes = await readLocalFileWithin(await call.open([{ effect: 'read', path }]), path, LOCAL_MAX_BYTES);
  if (typeof bytes === 'number') throw new Error(`图片过大 (至少 ${bytes} > ${LOCAL_MAX_BYTES})：${source}`);
  return bytes;
}
