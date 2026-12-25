import { authority } from '@aalis/api-authority';
import { contributions } from '@aalis/api-contributions';
import { events } from '@aalis/api-events';
import { gateway } from '@aalis/api-gateway';
import { hooks } from '@aalis/api-hooks';
import { historyCleared, memory } from '@aalis/api-memory';
import { isUnfiled, rootSessionOf, sessionManager } from '@aalis/api-session-manager';
import { sessionSettings } from '@aalis/api-session-settings';
import { storage } from '@aalis/api-storage';
import { backgroundTasks, tools } from '@aalis/api-tools';
import { webuiServer } from '@aalis/api-webui';
import { config, definePlugin, lifecycle, liveConfig, logger, optional, ownHostConfig, provide } from '@aalis/core';
import { defineConfig } from '@aalis/schema-config';
import { type TextRef, textOf } from '@aalis/schema-i18n';
import { BackgroundTasks, DEFAULT_LIMITS } from './background.js';
import { defineSessionToolsPage, defineToolsPage, type PanelScope, type PanelTarget } from './pages.js';
import { t } from './texts.js';
import { readSelection, ToolRegistry } from './tools.js';

const configSchema = defineConfig({
  background: {
    live: true,
    label: t('backgroundLabel'),
    fields: {
      maxWaitSeconds: {
        type: 'number',
        label: t('maxWaitSecondsLabel'),
        default: DEFAULT_LIMITS.maxWaitSeconds,
        min: 1,
        // 计时器能表示的最长时限（2147483647 毫秒）：超过时 Node 按 1 毫秒算，等于立即转后台
        max: 2_147_483,
        integer: true,
        description: t('maxWaitSecondsDescription'),
      },
      maxPerSession: {
        type: 'number',
        label: t('maxPerSessionLabel'),
        default: DEFAULT_LIMITS.maxPerSession,
        min: 1,
        integer: true,
        description: t('maxPerSessionDescription'),
      },
    },
  },
  // 按会话字段：空列表即一组不开，只有 owner 能改；哪一层都没设时见 unsetGroups。与下面的开关都管她够得着哪些工具，是严格字段
  // （onInvalid: 'error'）：某一层的值认不出时不取更宽的一层，按最窄的算（readSelection）
  enabledToolGroups: {
    type: 'multiselect',
    label: t('groupsLabel'),
    description: t('groupsDescription'),
    dynamicOptions: 'toolGroups',
    allowCustom: true,
    onInvalid: 'error',
    session: { prominence: 'common', order: 30, unset: t('groupsUnset') },
  },
  // 按会话字段：单个工具的开关，越过分组开或关一个工具；只有 owner 能改
  toolSwitches: {
    type: 'map',
    label: t('switchesLabel'),
    description: t('switchesDescription'),
    default: {},
    validate: value =>
      Object.values(value as Record<string, string>).every(v => v === 'on' || v === 'off')
        ? undefined
        : t('switchesInvalid'),
    onInvalid: 'error',
    session: { prominence: 'advanced' },
  },
});

export default definePlugin({
  name: '@aalis/plugin-tools',
  displayName: t('displayName'),
  subsystem: 'agent',
  configSchema,
  uses: {
    logger,
    provide,
    /** 后台任务的 tool:output、background:changed 与结束通知；会话删除 */
    events,
    /** 会话名下的后台任务登记在这里，删会话时由会话管理叫停；不在时会话管理不删会话 */
    contributions: optional(contributions),
    lifecycle,
    config,
    /**
     * 按会话读「工具分组」与「单个工具的开关」，会话右侧的工具页按层读写它们（管理面）。必需：不在时各会话取插件配置里的值，比某个
     * 会话设的宽，破坏性工具就够得着了
     */
    sessionSettings,
    /** 按会话字段的全局层与写了 live 的配置（改了当场生效）从这里现读：宿主配置文档里本实例的那一段；它变了时会话右侧的工具页重取 */
    document: optional(ownHostConfig),
    /** 后台任务登记写进插件数据；没有时只记在内存里 */
    storage: optional(storage),
    /** 工具调用的全文留在它的元数据里；没有时只有后台任务的末尾一段，在内存里 */
    memory: optional(memory),
    /** 清空消息历史时一并清掉留下的全文 */
    hooks: optional(hooks),
    /** 工具分组哪一层都没设时看根会话从哪里建的，限场所的工具按会话的场所出现；缺席时只开默认开的几组，限场所的工具不出现 */
    sessionManager: optional(sessionManager),
    /** 后台任务的结束通知只有它收；缺席时不发，日志写明没送到 */
    gateway: optional(gateway),
    /** 工具页；参数表里有保留参数、登记没生效的工具与同名工具列在「需要处理」。缺席时只记日志，它上线后补上 */
    webui: optional(webuiServer),
    /**
     * 交给模型的声明按它给的生效声明补申请参数（每次取声明时现问）；缺席时按插件的声明。权限插件可选地依赖本插件的工具服务，只靠
     * 可选依赖连成的环不排上下线的先后，哪边先上、先下都不出错
     */
    authority: optional(authority),
  },
  apply(caps) {
    const { logger, events, lifecycle } = caps;
    const live = liveConfig(configSchema, caps);

    /**
     * 工具分组哪一层都没设时：根会话（子会话取根会话的）带创建来源，即在本机的 WebUI 或终端建的，开全部分组；聊天平台的
     * 会话与内部会话只开默认开的几组（{@link ToolRegistry.defaultGroups}）。不按 owner 全开：开了就看不出 owner 默认用什么工具
     */
    const unsetGroups = (sessionId: string): { value: string[]; label: TextRef } => {
      const sm = caps.sessionManager.present ? caps.sessionManager.use : undefined;
      if (sm && rootSessionOf(sm.getSession(sessionId), id => sm.getSession(id))?.createdFrom !== undefined) {
        return { value: ['*'], label: t('groupsAll') };
      }
      const groups = registry.defaultGroups();
      return { value: groups.map(group => group.name), label: t('groupsList', { groups: groups.map(g => g.label) }) };
    };
    // 同一个值作为字段的 actual 交给会话设置：会话的行上写出来，编辑从它开始，建子会话时写下
    const fields = caps.sessionSettings.use.fields(configSchema, caps, {
      enabledToolGroups: sessionId => (sessionId === undefined ? undefined : unsetGroups(sessionId)),
    });

    const tasks = new BackgroundTasks({
      logger: logger.use,
      events: events.use,
      limits: () => live().background,
      signal: lifecycle.use.signal,
      gateway: caps.gateway,
      memory: caps.memory,
    });
    // 删会话：先经会话名下的事叫停在跑的、等它们落定，之后的删除事件里删掉登记
    caps.contributions.use.contribute('session:holdings', {
      id: 'background-tasks',
      label: t('holdingsLabel'),
      count: sessionIds => tasks.runningIn(sessionIds),
      stop: sessionIds => tasks.stopSessions(sessionIds),
    });
    events.use.on('session:deleted', sessionId => tasks.deleteSession(sessionId));
    // 全文随消息历史清（删会话也走这条链）：历史没清成时，指着全文的消息还在，全文也留着
    caps.hooks.use.middleware('memory:clear', async (data, next) => {
      await next();
      if (!historyCleared(data)) return;
      try {
        await tasks.forget(data.scope === 'all' ? undefined : (data.sessionId ?? ''));
      } catch (err) {
        logger.use.warn('工具调用的全文没清掉:', err);
        const message = t('textsNotCleared', { error: textOf(err) });
        data.results.push({ source: 'tool-output', success: false, message });
      }
    });
    // 关闭时：经门面登记的工具在开始关时已随撤回中止，它们在跑的后台任务已落成 interrupted（原因是工具撤回登记）；这里中止余下
    // 在跑的，落成 interrupted，等写盘落定。存储是 optional，这时不保证还在
    lifecycle.use.onDispose(() => tasks.close());
    // optional 依赖不在激活条件里，存储可能晚于本插件上线，上线时才读回登记
    const store = caps.storage.use;
    caps.storage.follow(() => void tasks.restore(store.own));

    const selectionOf = (sessionId: string, platform?: string) => {
      const values = fields.get(sessionId, { platform });
      const { groups, switches } = readSelection(values.enabledToolGroups, values.toolSwitches);
      return { groups: groups ?? unsetGroups(sessionId).value, switches };
    };
    // 限场所的工具按会话的场所出现；会话管理缺席时取不到场所，限场所的一条都不出现
    const placeOf = (sessionId: string) =>
      caps.sessionManager.present ? caps.sessionManager.use.placeOf(sessionId).key : undefined;
    const registry = new ToolRegistry(
      logger.use,
      tasks,
      selectionOf,
      notice => caps.webui.use.notify(notice),
      placeOf,
      () => {
        page.invalidate();
        panel.invalidate();
      },
      () => (caps.authority.present ? caps.authority.use.policies() : (_capability, declared) => declared),
    );
    const page = defineToolsPage(caps.webui.use, registry);
    /** 会话右侧的工具页每个标签写到哪：同会话的设置标签，子会话只有本会话，场所要根会话不是空记录、场所有记录 */
    const targetOf = (scope: PanelScope, sessionId: string): PanelTarget | undefined => {
      if (scope === 'session') return { sessionId };
      const sm = caps.sessionManager.present ? caps.sessionManager.use : undefined;
      const session = sm?.getSession(sessionId);
      if (!sm || !session || session.parentId !== undefined) return undefined;
      if (scope === 'global') return { layer: { scope: 'global' } };
      const key = sm.placeOf(sessionId).key;
      return !isUnfiled(session) && sm.getPlace(key) ? { layer: { scope: 'place', key } } : undefined;
    };
    const panel = defineSessionToolsPage(caps.webui.use, registry, {
      settings: caps.sessionSettings.use,
      self: lifecycle.use.id,
      targetOf,
      placeOf,
    });
    // 场所与会话记录上的值变了另有事件，插件配置（全局层）变了看宿主配置文档
    events.use.on('session-settings:changed', () => panel.invalidate());
    caps.document.follow(document => document.watch(() => panel.invalidate()));
    caps.provide.use(tools, registry);
    caps.provide.use(backgroundTasks, tasks);
  },
});
