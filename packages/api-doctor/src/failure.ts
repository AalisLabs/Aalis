// ============================================================
// failure.ts — 插件失败给人看的说明
//
// 内核只存失败的原值（PluginStatusEntry.failure），说明在这里按原值现取。出口只交出这里给的说明，不下发原值。
// ============================================================

import type { PluginStatusEntry } from '@aalis/core';
import { isTextError, type TextRef } from '@aalis/schema-i18n';
import { summarizeError } from '@aalis/schema-log';

/**
 * 插件失败给人看的说明：挂了文字对象的错误（TextError、configError 等，内核抛的由 core 挂上）取它，其余给原值的摘要
 * （错误消息原样保留，多行消息照样多行，后接 cause 链各层消息的首行）。没有失败时 undefined
 */
export function failureText({ failure }: Pick<PluginStatusEntry, 'failure'>): string | TextRef | undefined {
  if (failure === undefined) return undefined;
  return isTextError(failure) ? failure.text : summarizeError(failure);
}
