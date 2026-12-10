// ════════════════════════════════════════════════════════════
// 文件句柄：条目里她发出的文件不给存储地址，给本服务签发的句柄；传输层下发文件之前请这里核验。
//
// 句柄是「载荷.签名」两段 base64url：载荷是存储地址与文件名，签名是密钥对会话 id 与载荷的 HMAC-SHA256。
// 用签名而不用服务端的表：同一会话同一文件每次算出同一个句柄，历史翻多少遍都不必记下什么，内存不随之增长。
// 密钥每次启动随机生成、只在内存里，重启之后旧句柄一律失效：重启也换了 epoch，客户端本来就要重新订阅，拿到新句柄；
// 换来的是不必把密钥落盘。
// 插件状态、插件私有数据与日志的根里的文件不签发（api-storage 的 canIssueFileHandle，页面单元格的句柄同用这一条）。会话附件
// 另按会话判：本会话树的签发，别的会话的判得出来历才签发（读者是 owner，api-media 的 attachmentForOwner；签发是同步的，不读历史）。
// ════════════════════════════════════════════════════════════

// biome-ignore lint/style/noRestrictedImports: 条目在拼出的同一拍里带上句柄，推送按 seq 排序、历史按页同步归并，签名与核验都要同步；Web Crypto 的 HMAC 只有异步接口
import { createHmac, timingSafeEqual } from 'node:crypto';
import { ATTACHMENTS_ROOT, attachmentForOwner } from '@aalis/api-media';
import type { SessionManagerService } from '@aalis/api-session-manager';
import { canIssueFileHandle } from '@aalis/api-storage';
import type { ServiceSelection } from '@aalis/core';

export function createFileHandles(sessionManager: ServiceSelection<SessionManagerService>) {
  const key = crypto.getRandomValues(new Uint8Array(32));
  const signature = (sessionId: string, payload: string) =>
    createHmac('sha256', key)
      .update(JSON.stringify([sessionId, payload]))
      .digest();

  return {
    /** 给这个会话里的一个文件签发句柄；不是存储地址、根不认识、在不签发的根里或是这个会话取不到的会话附件时回 undefined */
    sign(sessionId: string, uri: string, name: string): string | undefined {
      if (!canIssueFileHandle(uri)) return undefined;
      if (uri.startsWith(`${ATTACHMENTS_ROOT}:/`) && !attachmentForOwner(uri, sessionId, sessionManager))
        return undefined;
      const payload = Buffer.from(JSON.stringify([uri, name])).toString('base64url');
      return `${payload}.${signature(sessionId, payload).toString('base64url')}`;
    },

    /** 核验句柄：是这次启动内为这个会话签发的，回存储地址与文件名，否则回 undefined */
    resolve(sessionId: string, handle: string): { uri: string; name: string } | undefined {
      const parts = /^([\w-]+)\.([\w-]+)$/.exec(handle);
      if (!parts) return undefined;
      const [, payload, given] = parts;
      const expected = signature(sessionId, payload);
      const actual = Buffer.from(given, 'base64url');
      if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return undefined;
      const [uri, name] = JSON.parse(Buffer.from(payload, 'base64url').toString()) as [string, string];
      return { uri, name };
    },
  };
}
