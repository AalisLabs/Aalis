// ============================================================
// core-config —— 宿主自己的核心配置键（logLevel、stopTimeoutSeconds）：表单描述与哪些键改了要重启
//
// 两个键都由宿主的装配（host.ts）读。默认值与合法范围只写在这里：装配读值、配置文档补缺省、主配置文件里的说明与
// WebUI 设置页取的都是这一份。
// ============================================================

import type { ConfigSchema } from '@aalis/schema-config';
import { t } from './texts.js';

/** 核心键的 schema：一个键一个字段 */
export const CORE_CONFIG_SCHEMA: ConfigSchema = {
  logLevel: {
    type: 'select',
    label: t('logLevelLabel'),
    description: t('logLevelDescription'),
    default: 'info',
    options: [
      { label: 'debug', value: 'debug' },
      { label: 'info', value: 'info' },
      { label: 'warn', value: 'warn' },
      { label: 'error', value: 'error' },
    ],
  },
  stopTimeoutSeconds: {
    type: 'number',
    label: t('stopTimeoutSecondsLabel'),
    description: t('stopTimeoutSecondsDescription'),
    default: 30,
    min: 0,
    // 宿主用定时器计时：定时器最长 2^31−1 毫秒，更长的时长会被它当成 1 毫秒
    max: 2147483,
  },
};

/** 只在启动时读、改了要重启才生效的核心键：WebUI 设置页据此标「重启后生效」 */
export const CORE_RESTART_KEYS: readonly string[] = ['logLevel'];
