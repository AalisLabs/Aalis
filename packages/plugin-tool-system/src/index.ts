import { commands } from '@aalis/api-commands';
import { network } from '@aalis/api-network';
import { processService } from '@aalis/api-process';
import { reach } from '@aalis/api-reach';
import { sessionManager } from '@aalis/api-session-manager';
import { storage } from '@aalis/api-storage';
import { tools, withToolGroups } from '@aalis/api-tools';
import { type BoundOf, config, definePlugin, logger, optional } from '@aalis/core';
import { defineConfig, parseConfig } from '@aalis/schema-config';
import { textLines } from '@aalis/schema-i18n';
import { t } from './texts.js';
import { registerFileTools } from './tools/file.js';
import { registerHttpTools } from './tools/http.js';
import { registerShellTools } from './tools/shell.js';
import { registerSystemTools } from './tools/system.js';

const configSchema = defineConfig({
  shell: {
    label: t('shellLabel'),
    fields: {
      enabled: { type: 'boolean', label: t('shellEnabledLabel'), default: true, onInvalid: 'error' },
      maxOutputSize: { type: 'number', label: t('maxOutputSizeLabel'), default: 65536 },
    },
  },
  file: {
    label: t('fileLabel'),
    fields: {
      enabled: { type: 'boolean', label: t('fileEnabledLabel'), default: true, onInvalid: 'error' },
      maxReadSize: { type: 'number', label: t('maxReadSizeLabel'), default: 1048576 },
      maxSearchBytes: { type: 'number', label: t('maxSearchBytesLabel'), default: 1048576 },
      maxWriteSize: { type: 'number', label: t('maxWriteSizeLabel'), default: 10485760 },
    },
  },
  system: {
    label: t('displayName'),
    fields: {
      enabled: { type: 'boolean', label: t('systemEnabledLabel'), default: true, onInvalid: 'error' },
    },
  },
  http: {
    label: t('httpLabel'),
    fields: {
      enabled: { type: 'boolean', label: t('httpEnabledLabel'), default: true, onInvalid: 'error' },
      defaultTimeout: {
        type: 'number',
        label: t('defaultTimeoutLabel'),
        default: 30000,
        description: t('defaultTimeoutDescription'),
      },
      maxResponseSize: { type: 'number', label: t('maxResponseSizeLabel'), default: 1048576 },
    },
  },
});

// ===== 插件入口 =====

const uses = {
  tools: optional(tools),
  logger,
  config,
  network,
  /** 碰本机的工具按它签发的凭据判定；没有判定就不碰本机，所以必需 */
  reach,
  /** 会话的当前目录 */
  sessionManager,
  commands: optional(commands),
  storage: optional(storage),
  process: optional(processService),
};
type Caps = BoundOf<typeof uses>;

export default definePlugin({
  name: '@aalis/plugin-tool-system',
  displayName: t('displayName'),
  subsystem: 'tools',
  configSchema,
  uses,
  apply: registerSystemToolset,
});

function registerSystemToolset(caps: Caps): void {
  const { tools, logger } = caps;
  const cfg = parseConfig(configSchema, caps.config.use, logger.use);
  // 文件工具、cd、cwd 与 exec 共用：凭据、会话的当前目录与本机文件视图
  const local = { reach: caps.reach.use, sessions: caps.sessionManager.use, storage: caps.storage.use };

  const systemTools = withToolGroups(tools.use, ['system']);

  // 注册工具分组
  tools.use.registerGroup({
    name: 'system',
    label: t('displayName'),
    summary: t('groupSummary'),
    description: 'Shell 命令执行、文件操作、系统信息查询、HTTP 请求等系统级工具',
  });

  // storage、process 是 optional：不在激活的条件里，可能晚于本插件上线，也可能中途换一家或下线。四组开着就登记，不跟着它们
  // 登记与撤下（撤工具会中止这条登记上在跑的调用）：业务句柄每次调用打到当时选中的那一家，不在时调用报服务不可用；
  // 缺 storage 时文件工具与 cd 调用报服务不可用，其余照常

  // 注册各工具组；/tools 列开着的组
  const registered: string[] = [];
  if (cfg.shell.enabled) {
    registerShellTools(systemTools, {
      ...local,
      logger: logger.use,
      proc: caps.process.use,
      maxOutputSize: cfg.shell.maxOutputSize,
    });
    registered.push('shell');
    logger.use.info('Shell 工具已启用');
  }

  if (cfg.file.enabled) {
    registerFileTools(systemTools, { ...cfg.file, ...local });
    registered.push('file');
    logger.use.info('文件工具已启用');
  }

  if (cfg.system.enabled) {
    registerSystemTools(systemTools, local);
    registered.push('system');
    logger.use.info('系统工具已启用');
  }

  if (cfg.http.enabled) {
    registerHttpTools(systemTools, { ...cfg.http, storage: caps.storage, network: caps.network.use });
    registered.push('http');
    logger.use.info('HTTP 工具已启用');
  }

  // 注册 /tools 指令以查看可用工具
  caps.commands.use
    .command('tools', t('toolsDescription'), { policy: { level: 0, confirm: false } })
    .action(async () => textLines([t('toolsHeading'), ...registered.map(g => `  ${g}`)]));

  logger.use.info('机器交互工具插件已启动');
}
