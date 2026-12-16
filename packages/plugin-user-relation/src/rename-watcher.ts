/**
 * rename-watcher —— 平台 displayName → Person 节点的轻量同步器。
 *
 * 背景：当前 Person.displayName 只在 LLM extractor 命中 persons[] 时更新，
 * 用户在平台改名后可能数天内 webui 关系图仍显示旧名。本 watcher 监听
 * `inbound:message:archived`，从 metadata.nickname 直接同步到已存在的 Person。
 *
 * 策略：
 * - 仅同步已存在的 Person（不创建新节点，避免给水群幽灵建图）；
 * - 不动 mentionCount / lastMentionedAt（与「显式提及」区分），仅刷 lastSeenAt；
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
    service.syncDisplayName(platform, userId, nickname).catch(err => {
      logger.debug(`[user-relation] rename-watcher 同步失败 pid=${pid}: ${err}`);
    });
  });
}
