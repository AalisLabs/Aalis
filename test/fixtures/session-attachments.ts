import type { SessionAttachmentsService } from '../../packages/api-media/src/index.js';
import type { SessionManagerService } from '../../packages/api-session-manager/src/index.js';
import type { StorageService } from '../../packages/api-storage/src/index.js';
import { createSessionAttachments } from '../../packages/plugin-session-manager/src/attachments.js';
import { silentLogger } from '../helpers/silent-logger.js';
import { fixedRef, ref } from './service-ref.js';

/**
 * 会话附件服务：会话管理里的那一份实现，接上用例自己的存储，用在不装会话管理插件的用例里。会话表不在（取不到会话，不写说明），
 * 代号恒为 0（不换代）；不按保留期清
 */
export function sessionAttachmentsOver(store: StorageService): SessionAttachmentsService {
  const sessions = { getSession: () => undefined, generationOf: () => 0 } as unknown as SessionManagerService;
  return createSessionAttachments({
    storage: fixedRef(store),
    sessions,
    i18n: ref(),
    logger: silentLogger(),
    retention: { days: 0, maxBytes: 0 },
  }).service;
}
