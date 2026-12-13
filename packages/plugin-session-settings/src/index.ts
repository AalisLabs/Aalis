import { sessionSettings } from '@aalis/api-session-settings';
import type {} from '@aalis/api-webui'; // 加载插件定义的 subsystem 字段声明
import { definePlugin } from '@aalis/core';
import { type Caps, uses } from './caps.js';
import { registerCommands } from './commands.js';
import { SessionSettingsProvider } from './provider.js';
import { t } from './texts.js';

// 会话设置：插件配置字段（configSchema 顶层写了 session 的）按平台档、平台类型档、场所与本会话覆盖。读取器在各插件
// 进程内解析（@aalis/api-session-settings），本插件交出各层的原样值、管写入与校验、建子会话时写下的那一层，并登记 /session 系列。
// 会话、场所的增删与字段登记的增减都发 session-settings:changed；宿主文档的变化由宿主经 host-config 的 watch 通知，这里不转发。
export default definePlugin({
  name: '@aalis/plugin-session-settings',
  displayName: t('displayName'),
  subsystem: 'session',
  // 平台档、平台类型档写在配置文档顶层的 sessionConfig 里
  hostConfigKeys: {
    sessionConfig: {
      label: t('sessionConfigLabel'),
      description: t('sessionConfigDescription'),
      fields: {
        platforms: { label: t('platformsLabel'), description: t('platformsDescription') },
        platformTypes: { label: t('platformTypesLabel'), description: t('platformTypesDescription') },
      },
    },
  },
  uses,
  apply(caps: Caps) {
    const provider = new SessionSettingsProvider(caps);
    caps.provide.use(sessionSettings, provider, { label: t('displayName') });
    caps.events.use.on('session:created', () => provider.changed());
    caps.events.use.on('session:deleted', () => provider.changed());
    registerCommands(caps, provider.editor);
  },
});
