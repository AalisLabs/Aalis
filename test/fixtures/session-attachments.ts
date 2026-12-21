import type { SessionAttachmentsService } from '../../packages/api-media/src/index.js';
import type { StorageService } from '../../packages/api-storage/src/index.js';
import { createSessionAttachments } from '../../packages/plugin-session-manager/src/attachments.js';
import { silentLogger } from '../helpers/silent-logger.js';
import { fixedRef, ref } from './service-ref.js';
import { sessionTableManager } from './session-table.js';

/**
 * 会话附件服务：会话管理里的那一份实现，接上用例自己的存储，用在不装会话管理插件的用例里。会话表不在（取不到会话，不写说明），
 * 代号恒为 0（不换代）；不按保留期清；还在路上的附件只记在这一份里
 */
export function sessionAttachmentsOver(store: StorageService): SessionAttachmentsService {
  return createSessionAttachments({
    storage: fixedRef(store),
    sessions: sessionTableManager([]),
    i18n: ref(),
    logger: silentLogger(),
    retention: { days: 0, maxBytes: 0 },
    host: {},
  }).service;
}
