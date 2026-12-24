import { authority, type TurnPeople } from '@aalis/api-authority';
import { commands } from '@aalis/api-commands';
import { memory } from '@aalis/api-memory';
import { network } from '@aalis/api-network';
import { processService } from '@aalis/api-process';
import { reach } from '@aalis/api-reach';
import { sandbox } from '@aalis/api-sandbox';
import { sessionManager } from '@aalis/api-session-manager';
import { storage } from '@aalis/api-storage';
import { tools, withToolGroups } from '@aalis/api-tools';
import type {} from '@aalis/api-webui'; // 加载插件定义的 subsystem 字段声明
import { type BoundOf, config, definePlugin, logger, optional } from '@aalis/core';
import { defineConfig, parseConfig } from '@aalis/schema-config';
import { textLines } from '@aalis/schema-i18n';
import { registerDiffCommand } from './diff.js';
import { t } from './texts.js';
import { registerFileTake, registerFileTools } from './tools/file.js';
import { registerHttpTools } from './tools/http.js';
import { registerShellTools } from './tools/shell.js';
import { registerSystemTools } from './tools/system.js';

const configSchema = defineConfig({
  shell: {
    label: t('shellLabel'),
    fields: {
      enabled: { type: 'boolean', label: t('shellEnabledLabel'), default: true, onInvalid: 'error' },
      maxOutputSize: { type: 'number', label: t('maxOutputSizeLabel'), default: 65536, integer: true, min: 1 },
    },
  },
  file: {
    label: t('fileLabel'),
    fields: {
      enabled: { type: 'boolean', label: t('fileEnabledLabel'), default: true, onInvalid: 'error' },
      maxReadSize: { type: 'number', label: t('maxReadSizeLabel'), default: 1048576, min: 1 },
      maxSearchBytes: { type: 'number', label: t('maxSearchBytesLabel'), default: 1048576, min: 1 },
      maxWriteSize: { type: 'number', label: t('maxWriteSizeLabel'), default: 10485760, min: 1 },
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
        min: 1000,
        description: t('defaultTimeoutDescription'),
      },
      maxResponseSize: { type: 'number', label: t('maxResponseSizeLabel'), default: 1048576, min: 1 },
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
  /** 会话的当前目录；取文件经它判会话里收到的文件归哪个会话、能不能取 */
  sessionManager,
  /** 取文件的附件判据认调用所在会话历史里系统记下的引用；缺席时历史为空 */
  memory: optional(memory),
  commands: optional(commands),
  storage: optional(storage),
  process: optional(processService),
  /** exec 在沙箱档里经它起命令；缺席时命令要在沙箱外执行，按档位要问 */
  sandbox: optional(sandbox),
  /** /diff 判定要问的只问发指令的 owner；缺席时没有人是 owner */
  authority: optional(authority),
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
  /** 某会话最近的历史（第一方取 200 条）：记忆不在时为空 */
  const recentHistory = async (sessionId: string) =>
    caps.memory.present ? caps.memory.use.getFullHistory(sessionId, 200) : [];
  const cfg = parseConfig(configSchema, caps.config.use, logger.use);
  // 碰本机的工具（文件工具、cd、cwd、exec 与下载）共用：触及、写当前目录的会话管理与本机文件视图
  const local = { reach: caps.reach.use, sessions: caps.sessionManager.use, storage: caps.storage.use };
  /** 这一轮的人是不是都是 owner；权限服务不在时不是 */
  const isOwner = (people: TurnPeople) => caps.authority.present && caps.authority.use.meetsLevel(people, 'owner');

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
  // 缺 storage 时文件工具、cd 与 http_download 调用报服务不可用，其余照常

  // 注册各工具组；/tools 列开着的组
  const registered: string[] = [];
  if (cfg.shell.enabled) {
    registerShellTools(systemTools, {
      ...local,
      logger: logger.use,
      proc: caps.process.use,
      sandbox: caps.sandbox,
      maxOutputSize: cfg.shell.maxOutputSize,
    });
    registered.push('shell');
    logger.use.info('Shell 工具已启用');
  }

  if (cfg.file.enabled) {
    registerFileTools(systemTools, { ...cfg.file, ...local });
    registerFileTake(systemTools, {
      ...local,
      isOwner,
      received: { sessionManager: caps.sessionManager, history: recentHistory },
      maxWriteSize: cfg.file.maxWriteSize,
    });
    registered.push('file');
    logger.use.info('文件工具已启用');
  }

  if (cfg.system.enabled) {
    registerSystemTools(systemTools, local);
    registered.push('system');
    logger.use.info('系统工具已启用');
  }

  if (cfg.http.enabled) {
    registerHttpTools(systemTools, { ...cfg.http, ...local, network: caps.network.use });
    registered.push('http');
    logger.use.info('HTTP 工具已启用');
  }

  // 注册 /tools 指令以查看可用工具
  caps.commands.use
    .command('tools', t('toolsDescription'), { policy: { level: 0, confirm: false } })
    .action(async () => textLines([t('toolsHeading'), ...registered.map(g => `  ${g}`)]));

  registerDiffCommand(caps.commands.use, {
    reach: caps.reach.use,
    proc: caps.process.use,
    sandbox: caps.sandbox,
    isOwner,
  });

  logger.use.info('机器交互工具插件已启动');
}
