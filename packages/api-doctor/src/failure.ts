// ============================================================
// failure.ts — 插件失败给人看的说明
//
// core 只存失败的原值（PluginStatusEntry.failure），不碰字典、不出文字。说明在这里按原值现取：挂了文字对象的错误
// 取它，core 自己的失败按 code 给本包字典的说明，其余给原值的摘要。出口只交出这里给的说明，不下发原值。
// ============================================================

import type { CoreFailureCode, PluginStatusEntry } from '@aalis/core';
import { isTextError, type TextRef } from '@aalis/schema-i18n';
import { summarizeError } from '@aalis/schema-log';
import { t } from './texts.js';

/** core 自己的失败挂的数据属性（各 code 带哪几项见 core 的 CoreFailureCode） */
interface FailureData {
  service?: unknown;
  provider?: unknown;
}

const CORE_FAILURES: { readonly [C in CoreFailureCode]: (data: FailureData) => TextRef } = {
  'exclusive-conflict': ({ service }) => t('exclusiveConflict', { service: String(service) }),
  'service-unavailable': ({ service, provider }) =>
    provider === undefined
      ? t('unavailable', { service: String(service) })
      : t('unavailableFrom', { service: String(service), provider: String(provider) }),
};

/** core 自己的失败按 code 给说明（code 与数据属性见 core 的 CoreFailureCode）；不是 core 的 code、没有失败时 undefined */
function describeFailure({ failure }: Pick<PluginStatusEntry, 'failure'>): TextRef | undefined {
  if (typeof failure !== 'object' || failure === null) return undefined;
  const { code } = failure as { code?: unknown };
  return typeof code === 'string' && Object.hasOwn(CORE_FAILURES, code)
    ? CORE_FAILURES[code as CoreFailureCode](failure)
    : undefined;
}

/**
 * 插件失败给人看的说明：挂了文字对象的错误（TextError、configError 等）取它，core 自己的失败按 code 给本包字典的说明，
 * 其余给原值的摘要（错误消息原样保留，多行消息照样多行，后接 cause 链各层消息的首行）。没有失败时 undefined
 */
export function failureText(entry: Pick<PluginStatusEntry, 'failure'>): string | TextRef | undefined {
  const { failure } = entry;
  if (failure === undefined) return undefined;
  return isTextError(failure) ? failure.text : (describeFailure(entry) ?? summarizeError(failure));
}
