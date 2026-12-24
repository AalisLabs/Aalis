import type { SettingRow } from '@aalis/api-session-protocol';
import { isSessionField, readFieldValue, type WireSchemaField } from '@aalis/schema-config';
import type { Localized } from '@aalis/schema-i18n';
import { listText } from '../format';
import { groupBy } from '../group-by';
import { tr } from '../language';
import { isRecord, strings } from '../rest';

// 设置项、插件配置与页面动作输入的字段（schema-config 的词汇）：取值写成一句、选项的键、作者默认的说法，以及可选项接口回应的
// 解析。前端不认识任何设置键，只按字段类型与声明渲染；模型字段（llm-ref）的取值是 { provider, model }，可选项来自模型服务

/** 设置的一行：给人看的文字已按读者语言渲染成字符串 */
export type Row = Localized<SettingRow>;
/** 经 JSON 下发的字段：设置行上的带 session 声明，插件配置与页面动作的不一定带 */
export type Field = Localized<WireSchemaField>;

/** 可按会话覆盖的顶层字段（schema-config 的 isSessionField，按线上的形状收窄） */
export const isSessionEntry = (entry: unknown): entry is Field & { session: NonNullable<Field['session']> } =>
  isSessionField(entry);

/**
 * 一个可选项：key 用来比较，也是选择器里选项的值；value 是写回去的取值；isDefault 是可选项接口标的默认那一项；
 * description 是写在选项下面的一行说明；capabilities 是模型的能力（如 chat、vision），只有模型的可选项有；members 是选上
 * 这一项会带上的成员的名字（如工具分组里的工具），有成员才有；all 是可选项接口标的代表其余全部的那一项（如工具分组的 *）；
 * group 是多选里这一项所属的一组（如平台之下的各类型），多选控件把同组的项列在组名下，行上写取值时写「组名（项名）」
 */
export interface Option {
  key: string;
  label: string;
  value: unknown;
  isDefault?: boolean;
  description?: string;
  capabilities?: string[];
  members?: string[];
  all?: boolean;
  group?: { id: string; label: string };
}

export const isModelField = (field: Field) => String(field.type) === 'llm-ref';

/** 模型字段写明要的能力（api-llm 给 llm-ref 声明的 modelCapability），这一项没登记的话是它。不带能力的（不在可选项里的当前值）说不准，不算 */
const lacking = (field: Field, { capabilities }: Option) => {
  const { modelCapability } = field as { modelCapability?: string };
  return modelCapability && capabilities?.includes(modelCapability) === false ? modelCapability : undefined;
};

/** 选项在列表里的写法：登记了看图能力的模型注明能看图，没登记字段要的能力的注明没登记，可选项接口标了默认的那一项注明是默认 */
export const optionLabel = (field: Field, option: Option) => {
  const capability = lacking(field, option);
  const label = capability
    ? tr('optionLacks', { label: option.label, capability })
    : option.capabilities?.includes('vision')
      ? tr('optionVision', { label: option.label })
      : option.label;
  return option.isDefault ? tr('optionDefault', { label }) : label;
};

/** 选上的模型没登记字段要的能力：写明这一项用不上它、去哪加 */
export function lackingNote(field: Field, options: readonly Option[], value: unknown): string | undefined {
  const option = findOption(field, options, value);
  const capability = option && lacking(field, option);
  return capability && tr('modelLacks', { model: option.label, capability });
}

/**
 * 一行没有生效值时写的一句：声明给的「没设时」，全局层由服务偏好承担的项（global 为真时）写跟随全局偏好；声明字段的插件给了
 * 此刻实际在用的值时另写它（「跟随服务偏好（此刻：<模型名>）」）
 */
export function unsetOf(row: Row, global: boolean): string | undefined {
  const unset =
    global && row.field.session.preference !== undefined ? tr('followGlobalPreference') : row.field.session.unset;
  const now = actualOf(row);
  return now === undefined ? unset : tr('unsetNow', { unset: unset ?? '', now });
}

/** 没有生效值时从此刻实际在用的值开始。 */
export const currentValue = (row: Row) => row.effective ?? row.actual?.value;

/** 声明字段的插件交来的此刻实际在用的值写成的一句；没交时为 undefined */
export const actualOf = (row: Row, options?: readonly Option[]) =>
  row.actual && (row.actual.label ?? formatValue(row.field, row.actual.value, options));

/** 可选项依赖的另一项：它的名字，与它的取值写成的可选项接口的 dependency（没有取值时没有） */
export interface Dependency {
  label: string;
  value?: string;
}

/** 取值写成可选项接口的 dependency：模型写条目 id `<提供者实例 id>/<模型 id>`，文字原样，其余写 JSON */
export function dependencyText(field: Field, value: unknown): string | undefined {
  return value === undefined ? undefined : valueKey(field, value, '/');
}

/** 一行可选项依赖的那一行（同一实例里的 dependsOn）：取它的生效值，没有时取它此刻实际在用的值；那一行不在这一组里时没有 */
export function dependencyOf(rows: readonly Row[], row: Row): Dependency | undefined {
  const key = row.field.session.dependsOn;
  const other = key === undefined ? undefined : rows.find(r => r.plugin === row.plugin && r.key === key);
  return other && { label: other.field.label, value: dependencyText(other.field, currentValue(other)) };
}

/** 能从一组选项里选的字段 */
export const hasChoices = (field: Field) => isModelField(field) || field.type === 'select' || field.type === 'boolean';

const modelOf = (value: unknown) =>
  isRecord(value) && typeof value.provider === 'string' && typeof value.model === 'string'
    ? { provider: value.provider, model: value.model }
    : undefined;

const modelKey = (provider: string, model: string, separator = '\n') => `${provider}${separator}${model}`;

export function valueKey(field: Field, value: unknown, separator?: string): string {
  const model = isModelField(field) ? modelOf(value) : undefined;
  if (model) return modelKey(model.provider, model.model, separator);
  return typeof value === 'string' ? value : JSON.stringify(value);
}

/** 字段自己的选项：静态的 options（带说明的连同说明），开关是开与关 */
export function staticOptions(field: Field): Option[] {
  if (field.type === 'boolean') {
    return [
      { key: 'true', label: tr('switchOn'), value: true },
      { key: 'false', label: tr('switchOff'), value: false },
    ];
  }
  return (field.options ?? []).map(option => ({
    key: String(option.value),
    label: option.label,
    value: option.value,
    ...(option.description !== undefined && { description: option.description }),
  }));
}

export function qualifyOptions<T extends { label: string }>(items: T[], key: keyof T, instance: (item: T) => string) {
  for (const group of groupBy(items, item => item.label).values()) {
    if (group.every(item => item[key] === group[0][key])) continue;
    for (const item of group) item.label = tr('qualifiedName', { name: item.label, qualifier: instance(item) });
  }
  return items;
}

/**
 * 可选项接口（/api/models/:service）的回应：模型服务给 providers（每个模型带提供它的插件实例 id，即 contextId，与它的能力），分组等给 details
 * （标了 default 的是没设时生效的那一项，标了 all 的代表其余全部，带成员的另有 members），其余给 models 的名字列表
 */
export function parseOptions(models: boolean, body: unknown): { options: Option[]; names: Option[] } {
  if (!isRecord(body)) throw new Error(tr('optionsMalformed'));
  const list = (key: string) => (Array.isArray(body[key]) ? (body[key] as unknown[]).filter(isRecord) : undefined);
  if (models) {
    const entries = (list('providers') ?? []).flatMap(entry => {
      const model = modelOf({ provider: entry.contextId, model: entry.model });
      const capabilities = strings(entry.capabilities);
      return model
        ? [{ ...model, label: typeof entry.provider === 'string' ? entry.provider : model.provider, capabilities }]
        : [];
    });
    const byModel = groupBy(entries, entry => entry.model);
    const options = entries.map(({ provider, model, label, capabilities }) => ({
      key: modelKey(provider, model),
      label: byModel.get(model)!.length > 1 ? tr('modelWithProvider', { model, provider: label }) : model,
      value: { provider, model },
      capabilities,
    }));
    return { options: qualifyOptions(options, 'key', option => option.value.provider), names: [] };
  }
  const details = list('details');
  const options: Option[] = details
    ? details.flatMap(entry => {
        if (typeof entry.value !== 'string') return [];
        // 成员的名字：字符串的项，重名的只留一个（界面按名字列出）
        const members = [...new Set(strings(entry.members))];
        const { group } = entry;
        return [
          {
            key: entry.value,
            label: typeof entry.label === 'string' ? entry.label : entry.value,
            value: entry.value,
            ...(entry.default === true ? { isDefault: true } : {}),
            ...(entry.all === true ? { all: true } : {}),
            ...(typeof entry.description === 'string' ? { description: entry.description } : {}),
            ...(members.length > 0 ? { members } : {}),
            ...(isRecord(group) && typeof group.id === 'string' && typeof group.label === 'string'
              ? { group: { id: group.id, label: group.label } }
              : {}),
          },
        ];
      })
    : strings(body.models).map(name => ({ key: name, label: name, value: name }));
  // labels 给出本次选项以外的取值名称，只用于显示。
  const labels = isRecord(body.labels) ? body.labels : {};
  const names = Object.entries(labels).flatMap(([value, label]) =>
    typeof label === 'string' ? [{ key: value, label, value }] : [],
  );
  return { options, names };
}

/** 两个取值一样没有：值为 undefined 的键当作没有（JSON 丢掉它们） */
export function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((item, i) => sameValue(item, b[i]));
  if (isRecord(a) && isRecord(b)) {
    const keys = (value: Record<string, unknown>) => Object.keys(value).filter(key => value[key] !== undefined);
    const left = keys(a);
    return left.length === keys(b).length && left.every(key => sameValue(a[key], b[key]));
  }
  return false;
}

/**
 * 作者默认的说法，插件详情的配置表与设置的全局层共用这一处：取值等于作者默认（没有取值按作者默认算）时 isDefault；不等时 note
 * 是「默认：<作者默认>」，作者默认按 options 写称呼（与写这一项的值同一份可选项，动态的一并给）。没有作者默认的项：没设时
 * isDefault，note 是「不设时：<没设时的含义>」；设了时 note 是「默认：不设」。密钥字段不写作者默认；必填又没有作者默认的项
 * 没有可回去的默认，也不写
 */
export function authorDefault(
  field: Field,
  value: unknown,
): { isDefault: boolean; note?(options: readonly Option[]): string } | undefined {
  if (field.secret === true) return undefined;
  if (field.default === undefined) {
    if (field.required) return undefined;
    if (value !== undefined) return { isDefault: false, note: () => tr('defaultIs', { value: tr('defaultNone') }) };
    const unset = field.session?.unset;
    return { isDefault: true, note: unset === undefined ? undefined : () => tr('unsetIs', { unset }) };
  }
  if (value === undefined || sameValue(value, field.default)) return { isDefault: true };
  return { isDefault: false, note: options => tr('defaultIs', { value: formatValue(field, field.default, options) }) };
}

export function findOption(field: Field, options: readonly Option[], value: unknown) {
  if (!options.length) return;
  const key = valueKey(field, value);
  return options.find(option => option.key === key);
}

export const selectOption = (field: Field, option: Option) => ({
  value: option.key,
  label: optionLabel(field, option),
});

/**
 * 取值写成一句：开关写开或关，选项写选项名，模型写模型名，列表与映射的各项按界面的语言连起来，列表里有代表其余全部的那一项时
 * 只写它；空列表、空映射与不在选项里的空文字写「无」。可按会话覆盖的严格字段（onInvalid: 'error'）上认不出的值原样写，写明声明它
 * 的插件按最严的算
 */
export function formatValue(field: Field, value: unknown, options?: readonly Option[]): string {
  return isSessionField(field) && field.onInvalid === 'error' && 'invalid' in readFieldValue(field, value)
    ? tr('strictInvalid', { value: JSON.stringify(value) })
    : describeValue(field, value, options);
}

/** 同 {@link formatValue}，不判合不合法：多选里单独的一项也用它写 */
function describeValue(field: Field, value: unknown, options: readonly Option[] = staticOptions(field)): string {
  const labelOf = (item: unknown) => {
    const option = findOption(field, options, item);
    return option?.group ? tr('qualifiedName', { name: option.group.label, qualifier: option.label }) : option?.label;
  };
  const list = (items: string[]) => (items.length > 0 ? listText(items) : tr('emptyValue'));
  if (isModelField(field)) return modelOf(value)?.model ?? JSON.stringify(value);
  if (Array.isArray(value)) {
    const whole = options.find(option => option.all && value.some(item => valueKey(field, item) === option.key));
    return whole ? whole.label : list(value.map(item => labelOf(item) ?? String(item)));
  }
  if (field.type === 'map' && isRecord(value)) {
    return list(Object.entries(value).map(([key, item]) => `${key}=${String(item)}`));
  }
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return labelOf(value) ?? (value === '' ? tr('emptyValue') : String(value));
  }
  return JSON.stringify(value);
}

const unlisted = (field: Field, value: unknown, label: string): Option => ({
  key: valueKey(field, value),
  label,
  value,
});

/** 当前值不在选项里（服务不在了、手写的值）时也列出来，免得看起来像选了别的；known 包含来源另给的取值名称 */
export function withCurrent(field: Field, options: Option[], current: unknown, known: readonly Option[]): Option[] {
  if (current === undefined || findOption(field, options, current)) return options;
  return [unlisted(field, current, formatValue(field, current, known)), ...options];
}

/** 多选：已选的值不在选项里时接在后面列出来，known 同上 */
export function withChosen(
  field: Field,
  options: Option[],
  chosen: readonly unknown[],
  known: readonly Option[],
): Option[] {
  const listed = new Set(options.map(option => option.key));
  return [
    ...options,
    ...chosen
      .filter(item => !listed.has(valueKey(field, item)))
      .map(item => unlisted(field, item, describeValue(field, item, known))),
  ];
}
