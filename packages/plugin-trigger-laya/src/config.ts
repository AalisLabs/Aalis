import { REPLY_AUDIENCE_FIELD } from '@aalis/api-gateway';
import type {} from '@aalis/api-session-settings'; // 按会话字段的声明成员经 declaration merging 并入 SessionFieldSpec
import { type ConfigOf, defineConfig } from '@aalis/schema-config';
import { t } from './texts.js';

// 生效范围与开口阈值可按会话设（平台档、平台类型档、场所、本会话），每条消息按会话现读；其余是插件配置
export const configSchema = defineConfig({
  // 范围外的消息直接放行，由后面的流控与 agent 照常处理（默认不含私聊：判别模型只用群聊训练过，频道里同样没有训练依据）
  audience: { ...REPLY_AUDIENCE_FIELD, session: { appliesTo: ['room'], prominence: 'common' } },
  threshold: {
    type: 'number',
    label: t('thresholdLabel'),
    description: t('thresholdDescription'),
    session: { appliesTo: ['room'], prominence: 'advanced', unset: t('thresholdUnset') },
  },
  triggerOnAt: {
    type: 'boolean',
    label: t('triggerOnAtLabel'),
    default: true,
    description: t('triggerOnAtDescription'),
  },
  triggerOnPoke: {
    type: 'boolean',
    label: t('triggerOnPokeLabel'),
    default: true,
  },
  triggerNames: {
    type: 'string',
    label: t('triggerNamesLabel'),
    description: t('triggerNamesDescription'),
    default: '',
  },
  muteKeywords: { type: 'string', label: t('muteKeywordsLabel'), default: '' },
  muteTimeSeconds: {
    type: 'number',
    label: t('muteTimeSecondsLabel'),
    default: 60,
    min: 1,
  },
  endpoint: {
    type: 'string',
    label: t('endpointLabel'),
    default: 'http://127.0.0.1:17878',
    format: 'base-url',
    onInvalid: 'error',
  },
  externalSidecar: {
    type: 'boolean',
    label: t('externalSidecarLabel'),
    default: false,
    description: t('externalSidecarDescription'),
  },
  sidecarDir: {
    type: 'string',
    label: t('sidecarDirLabel'),
    default: '',
    description: t('sidecarDirDescription'),
  },
  timeoutMs: {
    type: 'number',
    integer: true,
    min: 1,
    // 计时器能表示的最长时限：超过时 Node 按 1 毫秒算
    max: 2_147_483_647,
    label: t('timeoutMsLabel'),
    default: 1000,
    description: t('timeoutMsDescription'),
  },
  historyRows: {
    type: 'number',
    integer: true,
    min: 1,
    label: t('historyRowsLabel'),
    default: 80,
    description: t('historyRowsDescription'),
  },
});

type ParsedConfig = ConfigOf<typeof configSchema>;
type LayaConfig = Omit<ParsedConfig, 'triggerNames' | 'muteKeywords'> & {
  triggerNames: string[];
  muteKeywords: string[];
};

function splitNames(value: string): string[] {
  return value
    .split(/[,，、\r\n]+/)
    .map(s => s.trim())
    .filter(Boolean);
}

/** 文本名单在解析后派生，地址与目录去掉末尾的斜杠 */
export function normalizeConfig(cfg: ParsedConfig): LayaConfig {
  const endpoint = cfg.endpoint.replace(/\/+$/, '');
  return {
    ...cfg,
    endpoint,
    sidecarDir: cfg.sidecarDir.trim().replace(/(.)\/+$/, '$1'),
    triggerNames: splitNames(cfg.triggerNames),
    muteKeywords: splitNames(cfg.muteKeywords),
  };
}
