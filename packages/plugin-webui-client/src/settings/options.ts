import { useMemo } from 'react';
import { LLM, usePlugins } from '../plugins/list';
import { useJson } from '../rest';
import { type Field, isModelField, optionsOf, staticOptions } from './field';

// 字段的可选项：静态选项在前，动态来源（dynamicOptions 指向的服务，模型字段是模型服务）的接在后面，重复的不再列。
// 可选项依赖另一项的（设置项的 dependsOn），取的时候带上那一项的取值写成的 dependency（field.ts 的 dependencyText）

/**
 * 插件列表更新或模型服务重新探测之后重取，dependency（可选项依赖的那一项的取值写成的文字）变了也重取。loaded：没有动态来源，
 * 或动态可选项已经取到。known 合并了可选项与来源另给的取值名称，只用来显示
 */
export function useFieldOptions(field: Field, dependency?: string) {
  const { optionsVersion, refreshOptions } = usePlugins();
  const service = isModelField(field) ? LLM : field.dynamicOptions;
  const query = dependency === undefined ? '' : `?dependency=${encodeURIComponent(dependency)}`;
  const source = service === undefined ? undefined : `/api/models/${encodeURIComponent(service)}${query}`;
  const { value, error } = useJson<'GET /api/models/:service'>(source, optionsVersion);
  const { options: dynamic, names } = useMemo(() => (value ? optionsOf(value) : { options: [], names: [] }), [value]);
  const own = staticOptions(field);
  const options = [...own, ...dynamic.filter(option => !own.some(existing => existing.key === option.key))];
  return {
    refetch: refreshOptions,
    options,
    known: names.length ? [...options, ...names] : options,
    loaded: source === undefined || value !== undefined,
    error,
  };
}
