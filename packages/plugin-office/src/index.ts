import { DEFAULT_APP_NAMES, hostPaths } from '@aalis/api-host-paths';
import { network } from '@aalis/api-network';
import { processService } from '@aalis/api-process';
import { reach } from '@aalis/api-reach';
import { sandbox } from '@aalis/api-sandbox';
import { storage } from '@aalis/api-storage';
import { type BoundTools, type RegisteredTool, tools, withToolGroups } from '@aalis/api-tools';
import type {} from '@aalis/api-webui'; // 加载插件定义的 subsystem 字段声明
import { type BoundOf, config, definePlugin, lifecycle, logger, optional } from '@aalis/core';
import { defineConfig, parseConfig } from '@aalis/schema-config';
import { DocSessionManager } from './session.js';
import { t } from './texts.js';
import { registerDocxTools } from './tools/docx.js';
import { registerPdfTools } from './tools/pdf.js';
import { registerPptTools } from './tools/pptx.js';
import { registerExcelTools } from './tools/xlsx.js';

const configSchema = defineConfig({
  docx: {
    label: t('docxLabel'),
    fields: {
      enabled: { type: 'boolean', label: t('docxEnabledLabel'), default: true, onInvalid: 'error' },
    },
  },
  xlsx: {
    label: t('xlsxLabel'),
    fields: {
      enabled: { type: 'boolean', label: t('xlsxEnabledLabel'), default: true, onInvalid: 'error' },
    },
  },
  pptx: {
    label: t('pptxLabel'),
    fields: {
      enabled: { type: 'boolean', label: t('pptxEnabledLabel'), default: true, onInvalid: 'error' },
    },
  },
  pdf: {
    label: t('pdfLabel'),
    fields: {
      enabled: { type: 'boolean', label: t('pdfEnabledLabel'), default: true, onInvalid: 'error' },
    },
  },
});

// ===== 插件入口 =====

// 保存、读本机图片与 pdf_convert 碰本机：经触及判定，经存储的本机文件视图读写。process 只被 pdf_convert 用到（调
// LibreOffice），缺它其余工具照常工作，故 optional；沙箱同样只被它用到，缺它时转换按在沙箱外执行判。host-paths 给 Word 文档的默认作者（应用的显示名），缺它按缺省。
const uses = {
  tools,
  reach,
  storage,
  network,
  processService: optional(processService),
  sandbox: optional(sandbox),
  paths: optional(hostPaths),
  logger,
  lifecycle,
  config,
};
type Caps = BoundOf<typeof uses>;

export default definePlugin({
  name: '@aalis/plugin-office',
  displayName: t('displayName'),
  subsystem: 'tools',
  configSchema,
  uses,
  apply: registerOffice,
});

function registerOffice(caps: Caps): void {
  const { logger } = caps;
  const cfg = parseConfig(configSchema, caps.config.use, logger.use);
  const local = { reach: caps.reach.use, storage: caps.storage.use };
  const sessions = new DocSessionManager();

  caps.tools.use.registerGroup({
    name: 'office',
    label: t('displayName'),
    summary: t('groupSummary'),
    description: '创建和编辑 Word、Excel、PPT、PDF 文档',
  });

  // 都声明按叫的先后做：各次改的是内存里同一份文档，pdf_convert 转的是前面刚存下的文件，新建一份会挤掉最久没用的一份
  const grouped = withToolGroups(caps.tools.use, ['office']);
  const tools: BoundTools = Object.assign(Object.create(grouped), {
    register: (tool: Omit<RegisteredTool, 'pluginName'>) => grouped.register({ ...tool, inOrder: true }),
  });

  if (cfg.docx.enabled) {
    const author = (caps.paths.present ? caps.paths.use : DEFAULT_APP_NAMES).displayName;
    registerDocxTools(tools, sessions, local, caps.network.use, author);
    logger.use.info('Word (docx) 工具已启用');
  }

  if (cfg.xlsx.enabled) {
    registerExcelTools(tools, sessions, local);
    logger.use.info('Excel (xlsx) 工具已启用');
  }

  if (cfg.pptx.enabled) {
    registerPptTools(tools, sessions, local, caps.network.use);
    logger.use.info('PPT (pptx) 工具已启用');
  }

  if (cfg.pdf.enabled) {
    // process 是 optional，可能晚于本插件上线，每次调用现查。缺它时不取句柄：pdf_convert 要回「请启用 process 提供方」
    // 的明确提示，而不是让句柄在调用点抛出被当成转换失败
    registerPdfTools(tools, sessions, local, caps.processService, caps.sandbox, logger.use);
    logger.use.info('PDF 工具已启用');
  }

  caps.lifecycle.use.onDispose(() => sessions.clear());
  logger.use.info('Office 文档工具插件已启动');
}
