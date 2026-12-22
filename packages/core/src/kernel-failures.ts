// ============================================================
// kernel-failures.ts — 内核抛的错误写成什么句子
//
// 内核抛的错只有代号与数据（见 KernelFailure）。装载本包时把写句子的函数交给内核，此后经本包用内核时抛出来的错误都已
// 配好：message 是原文，日志照旧可读；text 是文字对象，界面按读者语言显示。少写一个代号编译不过：switch 走完没有返回值。
// ============================================================

import { type KernelFailure, setFailureWords } from '@aalis/kernel';
import type { TextRef } from '@aalis/schema-i18n';
import { t } from './texts.js';

/** 一个失败的句子。status 是 HTTP 出口用的状态码：都不是请求方写错了，不给的话带文字的错误会被当成 400 */
export function failureWords(what: KernelFailure): { message: string; text: TextRef; status: number } {
  const text = sentenceOf(what);
  return { message: text.source, text, status: 500 };
}

function sentenceOf(what: KernelFailure): TextRef {
  switch (what.code) {
    case 'service-unavailable': {
      const { service, consumer, provider } = what;
      return provider === undefined
        ? t('serviceUnavailable', { service, consumer })
        : t('pinnedUnavailable', { service, consumer, provider });
    }
    case 'exclusive-conflict':
      return t('exclusiveConflict', { service: what.service });
    case 'provide-invalid-descriptor':
      return t('provideInvalidDescriptor');
    case 'provide-empty-implementation':
      return t('provideEmpty');
    case 'provide-invalid-priority':
      return t('providePriority', { priority: String(what.priority) });
    case 'service-name-empty':
      return t('serviceNameEmpty');
    case 'builtin-unknown-identity':
      return t('unknownIdentity', { service: what.service });
    case 'plugin-uses-not-plain':
      return t('usesNotPlain', { plugin: what.plugin });
    case 'plugin-uses-reserved-key':
      return t('usesReservedKey', { plugin: what.plugin, key: what.key });
    case 'plugin-uses-invalid-descriptor':
      return t('usesInvalidDescriptor', { plugin: what.plugin, key: what.key });
    case 'plugin-apply-not-function':
      return t('applyNotFunction', { plugin: what.plugin });
    case 'activation-closing':
      return t('activationClosing', { instance: what.instance || 'root' });
  }
}

setFailureWords(failureWords);
