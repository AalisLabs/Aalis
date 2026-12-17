/**
 * rename-watcher —— 平台 displayName → Person 节点的轻量同步器。
 *
 * 提取只补空名。这里从归档消息的 metadata.nickname 同步已有的昵称。
 *
 * 策略：
 * - 仅同步已存在的 Person（不创建新节点，避免给水群幽灵建图）；
 * - 不动 mentionCount / lastMentionedAt（与「显式提及」区分），改名时刷 lastSeenAt；
 * - 时间戳早于名字取自的那一句的不认（那一句的时间戳记在人物节点上，见 syncDisplayName）：等附件识别的旧话，归档事件会在新话
 *   之后才到；
 * - 与 extractionEnabled 解耦：即便关掉写入提取，改名同步仍生效。
 */

import type { Events } from '@aalis/api-events';
import type { Logger } from '@aalis/core';
import { identityKey, WellKnownMetadataKeys } from '@aalis/schema-message';
import type { RelationService } from './service.js';

/** 本 watcher 用到的能力 */
interface RenameWatcherCaps {
  events: Events;
  logger: Logger;
}

export function startRenameWatcher({ events, logger }: RenameWatcherCaps, service: RelationService): void {
  events.on('inbound:message:archived', ({ archivedMessage }) => {
    const meta = archivedMessage.metadata;
    if (!meta) return;
    const platform = meta[WellKnownMetadataKeys.Platform] as string | undefined;
    const userId = meta[WellKnownMetadataKeys.UserId] as string | undefined;
    const nickname = meta[WellKnownMetadataKeys.Nickname] as string | undefined;
    if (!platform || !userId || !nickname) return;

    const pid = identityKey(platform, userId);
    service.syncDisplayName(platform, userId, nickname, archivedMessage.timestamp).catch(err => {
      logger.debug(`[user-relation] rename-watcher 同步失败 pid=${pid}: ${err}`);
    });
  });
}
