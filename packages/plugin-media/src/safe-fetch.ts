// ============================================================
// safe-fetch.ts — 按出口策略取网址、带体积上限与超时的下载工具
//
// 设计目标：任何由 LLM / 用户输入触发的远程下载都必须走这里，
// 杜绝把 169.254.169.254 / 127.0.0.1 / 10.0.0.0/8 等内网地址打成
// vision 输入。目标与每一跳由网络服务的 fetchUntrusted 按出口策略判，
// 按本插件实例的出口连出去。
// ============================================================

import type { Buffer } from 'node:buffer';
import { readCapped } from '@aalis/api-network';
import { getMediaRuntime } from './runtime.js';

/** 单次下载上限，避免 LLM 触发把巨型文件灌进显存；也是直通给主模型的每张图的上限。 */
export const DEFAULT_MAX_BYTES = 20 * 1024 * 1024;
export const DOWNLOAD_LIMIT = `${DEFAULT_MAX_BYTES / 1024 / 1024} MiB`;
/** 上游连接 + 完整下载总超时。 */
const DEFAULT_TIMEOUT_MS = 15_000;

export class DownloadTooLarge extends Error {
  constructor() {
    super(`资源过大，超过网址下载上限 ${DOWNLOAD_LIMIT}`);
  }
}

/**
 * 按出口策略取网址、带体积上限和超时的 HTTP(S) 下载。
 * 仅支持 http/https；其他 scheme 抛错。
 */
export async function safeFetchBuffer(url: string, signal?: AbortSignal): Promise<Buffer> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), DEFAULT_TIMEOUT_MS);
  try {
    // fetchUntrusted 内含协议/host/逐跳重定向校验（SSRF），杜绝 30x 跳内网。
    const res = await getMediaRuntime().network.fetchUntrusted(url, {
      signal: signal ? AbortSignal.any([ac.signal, signal]) : ac.signal,
      headers: {
        'user-agent': 'Mozilla/5.0 (Aalis safe-fetch)',
        accept: '*/*',
      },
    });
    if (!res.ok) {
      ac.abort();
      throw new Error(`上游返回 ${res.status}`);
    }
    const declared = Number(res.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > DEFAULT_MAX_BYTES) {
      ac.abort();
      throw new DownloadTooLarge();
    }
    if (!res.body) throw new Error('上游无响应体');
    const bytes = await readCapped(res, DEFAULT_MAX_BYTES);
    if (!bytes) throw new DownloadTooLarge();
    return bytes;
  } finally {
    clearTimeout(timer);
  }
}
