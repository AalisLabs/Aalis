import type {} from '@aalis/api-agent'; // 加载 agent:* 钩子的 HookContextMap augmentation
import { authority } from '@aalis/api-authority';
import { checkpoint } from '@aalis/api-checkpoint';
import { contributions } from '@aalis/api-contributions';
import { events } from '@aalis/api-events';
import { hooks } from '@aalis/api-hooks';
import { memory } from '@aalis/api-memory';
import { reach } from '@aalis/api-reach';
import { roomClass, sessionManager } from '@aalis/api-session-manager';
import { sessionFields } from '@aalis/api-session-settings';
import { storage } from '@aalis/api-storage';
import { tools, withToolGroups } from '@aalis/api-tools';
import type {} from '@aalis/api-webui'; // 加载插件定义的 subsystem 字段声明
import { type BoundOf, config, definePlugin, lifecycle, logger, optional, ownHostConfig, provide } from '@aalis/core';
import { parseConfig } from '@aalis/schema-config';
import { textOf } from '@aalis/schema-i18n';
import { recordedStamps } from '@aalis/schema-message';
import { configSchema } from './config.js';
import { CheckpointServiceImpl, normalizeConfig } from './service.js';
import { t } from './texts.js';
import { registerVersionTools } from './tools.js';

// ════════════════════════════════════════════════════════════
// plugin-checkpoint — 文件操作快照与回滚（契约见 @aalis/api-checkpoint）
// ════════════════════════════════════════════════════════════

const uses = {
  /**
   * storage 是硬依赖：本插件的快照/manifest 全部经 storage 落盘；激活时经它取数据目录 tmp 的真实路径，回滚经它的本机文件视图写回。
   *
   * 声明成 required 同时决定关闭的先后：本插件关完 storage 才开始关，单独停用或重载唯一的 storage 提供者时本插件也随之先关，
   * 清理里的 flushAll 写得动。
   */
  storage,
  /**
   * 提交一轮时取这一轮消息的时间戳写进清单，删对话的回滚按它删消息，列旧版本时按它取那一轮说的话。
   *
   * 声明成 required 同时决定关闭的先后：本插件关完 memory 才开始关，单独停用或重载唯一的 memory 提供者时本插件也随之先关，
   * 拆卸时提交还在跑的回合取得到消息时间戳。
   */
  memory,
  /** 登记 /clear 的 checkpoint 类型，收各插件交来的会话状态（checkpoint:state） */
  contributions: optional(contributions),
  /**
   * 判会话的受众（房间类别，子会话取根会话的）：coverage 为按受众时用；会话管理缺席时判不出，不记。另判别的会话留下的旧版本能不能用：
   * 缺席时只有本会话的能用
   */
  sessionManager: optional(sessionManager),
  /** 房间类别里谁是 owner；缺席时没有人是 owner */
  authority: optional(authority),
  /** 按会话读 coverage；缺席时取插件配置里的值 */
  sessionFields: optional(sessionFields),
  /** 按会话字段的全局层：宿主配置文档里本实例的那一段 */
  document: optional(ownHostConfig),
  /** 登记看旧版本与恢复文件的工具，不在激活闸里：工具服务上线后自动补挂 */
  tools: optional(tools),
  /** 两个工具的调用按它签发的凭据交判定；缺席时回错误，不碰文件 */
  reach: optional(reach),
  events,
  hooks,
  lifecycle,
  logger,
  config,
  provide,
};
type Caps = BoundOf<typeof uses>;

export default definePlugin({
  name: '@aalis/plugin-checkpoint',
  displayName: t('displayName'),
  subsystem: 'scheduler',
  configSchema,
  uses,
  apply: run,
});

async function run(caps: Caps): Promise<void> {
  const { storage, memory, events, hooks, lifecycle, provide, contributions, sessionManager, authority } = caps;
  /** 服务内部的 commitTurn / gc / flush 都写这个 source，日志页按 `…:checkpoint` 归组 */
  const logger = caps.logger.use.child('checkpoint');
  const gateway = storage.use;
  const cfg = normalizeConfig(
    parseConfig(configSchema, caps.config.use, logger),
    await gateway.resolveLocalPath('tmp:/'),
  );

  const service = new CheckpointServiceImpl(
    cfg,
    logger,
    gateway,
    () => (contributions.present ? contributions.use.collect('checkpoint:state') : []),
    lifecycle.use.signal,
  );
  provide.use(checkpoint, service);

  // 注入 memory 引用（每次调用解析当前提供者）与事件发出器
  service.setDeps({
    memory,
    emitMessagesDeleted: (sessionId, timestamps) => {
      events.use
        .emit('memory:messages-deleted', { sessionId, timestamps })
        .catch(err => logger.debug(`emit memory:messages-deleted 失败: ${(err as Error).message}`));
    },
    emitMessagesInserted: (sessionId, timestamps) => {
      events.use
        .emit('memory:messages-inserted', { sessionId, timestamps })
        .catch(err => logger.debug(`emit memory:messages-inserted 失败: ${(err as Error).message}`));
    },
    emitHistoryChanged: sessionId => {
      events.use
        .emit('history:changed', { sessionId })
        .catch(err => logger.debug(`emit history:changed 失败: ${(err as Error).message}`));
    },
    emitChanged: sessionId => {
      events.use
        .emit('checkpoint:changed', sessionId === undefined ? {} : { sessionId })
        .catch(err => logger.debug(`emit checkpoint:changed 失败: ${(err as Error).message}`));
    },
  });

  // ──────────── 回合生命周期 ────────────
  // agent:turn:before 的 next 就是这一轮的全部（后续中间件、输入的归档、模型调用、工具、回合结束钩子），
  // 用 agent 给的 turnId 把它包进 runTurn：期间的存储改动记进这一轮，next 返回（含被下游拦下、出错）即提交。
  // 只包 coverage 覆盖的会话：按受众时看根会话的房间类别，不看这一轮从哪个入口进来（入口平台取开轮那条输入的）。
  const fields = caps.sessionFields.use.fields(configSchema, caps);
  const lookup = (id: string) => (sessionManager.present ? sessionManager.use.getSession(id) : undefined);
  const isOwner = (platform: string, userId: string) => authority.present && authority.use.isOwner(platform, userId);
  const covered = (sessionId: string, platform: string): boolean => {
    const coverage = fields.get(sessionId, { platform }).coverage;
    return (
      coverage === 'all' || (coverage === 'ownerOnly' && roomClass(lookup(sessionId), lookup, isOwner) === 'owner-only')
    );
  };

  hooks.use.middleware('agent:turn:before', async (data, next) => {
    if (covered(data.sessionId, data.inputs[0].message.platform)) {
      await service.runTurn(data.turnId, data.sessionId, next, () => [...recordedStamps(data.inputs)]);
    } else {
      await next();
    }
  });
  hooks.use.middleware('agent:turn:after', async ({ sessionId, turnId }, next) => {
    await next();
    await service.turnEnded(sessionId, turnId);
  });

  // ──────────── 看旧版本与恢复文件 ────────────
  // 与文件工具在同一个分组，不随文件工具的开关关掉。分组由 plugin-tool-system 登记
  registerVersionTools(withToolGroups(caps.tools.use, ['system']), {
    service,
    local: { reach: caps.reach.use, storage: gateway },
    memory,
    sessionManager,
    tmpDir: cfg.tmpDir,
  });
  // 工具多时她只看得到一部分，看不到这两个会凭上下文重写。看会话选的工具，不看这一次给模型的：别的搜到了才给
  contributions.use.contribute('agent:prompt', {
    id: 'restore-file',
    anchor: 'knowledge',
    build({ sessionId, platform, tools: offered }) {
      if (!sessionId || offered.size === 0 || !caps.tools.present) return null;
      const registry = caps.tools.use;
      const selected = registry.getSummaries({ selection: registry.selectionOf(sessionId, platform), sessionId });
      if (!selected.some(({ name }) => name === 'file_restore')) return null;
      return '要把文件改回以前的样子，或找回删掉、改坏的内容：先用 file_versions 看旧版本，再用 file_restore 恢复；不要凭上下文重写一份当作恢复。';
    },
  });

  // ──────────── 参与统一的 memory:clear ────────────
  // /clear 与 session-manager.deleteSession 都通过 memory:clear hook 编排，
  // 不监听的话 checkpoint 目录无人清理，长期泄漏。登记 checkpoint 类型，/clear -t 才选得中。
  contributions.use.contribute('memory:clear-type', { id: 'checkpoint', label: t('clearType') });
  hooks.use.middleware('memory:clear', async (data, next) => {
    if (data.types && !data.types.includes('checkpoint')) {
      if (!data.types.includes('context')) return next();
      const target = data.scope === 'all' ? undefined : data.sessionId;
      // 清历史期间又回滚过的也有记录，清掉之后再删一遍，删不掉的那时报
      await service.forgetRanges(target).catch(() => {});
      await next();
      await service.forgetRanges(target).catch(err => {
        data.results.push({
          source: 'checkpoint',
          type: 'checkpoint',
          success: false,
          message: t('clearFailed', { error: textOf(err) }),
        });
      });
      return;
    }
    try {
      if (data.scope === 'all') {
        const n = await service.clearAll();
        data.results.push({
          source: 'checkpoint',
          type: 'checkpoint',
          success: true,
          message: t('clearedAll', { count: n }),
        });
      } else if (data.sessionId) {
        const n = await service.clearSession(data.sessionId);
        data.results.push({
          source: 'checkpoint',
          type: 'checkpoint',
          success: true,
          message: n > 0 ? t('clearedSession', { count: n }) : t('noneInSession'),
        });
      }
    } catch (err) {
      data.results.push({
        source: 'checkpoint',
        type: 'checkpoint',
        success: false,
        message: t('clearFailed', { error: textOf(err) }),
      });
    }
    await next();
  });

  // 拆卸时提交所有还在跑的回合，避免崩溃/重载时丢失。清理执行时 agent:turn:before 上的中间件与本服务已撤回，不再有新的回合与回滚
  // 进来，做一次就是全部
  lifecycle.use.onDispose(() => service.flushAll());

  logger.info(`checkpoint 服务就绪 rootUri=${cfg.rootUri} maxFileSize=${cfg.maxFileSize}`);
}
