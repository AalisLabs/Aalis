import { useState } from 'react';
import { Disclosure } from '../components/Disclosure';
import { tr } from '../language';
import { withInstance } from '../pages/registry';
import { usePluginNames } from '../plugins/list';
import { authorDefault, dependencyOf, type Row, unsetOf } from './field';
import { SettingRow } from './SettingRow';

// 会话设置的一组行，会话的「设置」标签、设置的「会话默认」与房间的「场所设置」共用：composer 与 common 在前，advanced 收进默认
// 折叠的「高级」，按声明它的插件实例分组；会话之上一层的行（会话默认、场所设置）在 composer 与 common 的每行名字旁也写插件实例，
// 会话的行只在 composer 与 common 里名字相同的几行旁写。
// 插件实例都写插件显示名（后缀实例写「显示名 · 实例名」）。每行写生效值；生效值出自写入的
// 这一层的行有恢复按钮（全局层叫「恢复默认」，值已等于作者默认的不出；其余层「恢复继承」），其余写来源（称呼由调用方按层表
// 给）。全局层自己的各行（设置的「会话默认」选了全局）写作者默认：等于默认标「默认」，不等写「默认：<值>」与「恢复默认」；
// 会话的「设置」改到全局时，生效值出自全局层或作者默认、又等于作者默认的行同样标「默认」。别的层自己的各行，这一层存着值、
// 生效值却不出自它（存的值不合法）时，写明按哪一层生效，并给「恢复继承」清掉它。没有生效值的写声明给的「没设时」，另写此刻
// 实际在用的值，编辑从它开始（见 SettingRow）

interface SettingRowsProps {
  rows: readonly Row[];
  /** 改动写进的那一层的层名 */
  layer: string;
  /** 行是这一层自己的（value 是这一层写的值），不是一个会话的 */
  own?: boolean;
  /** composer 与 common 的每行在名字旁写声明它的插件实例（advanced 已按插件实例分组） */
  labelPlugins?: boolean;
  /** 来源写成值下面的一句 */
  originOf(source: string): string;
  /** 这一层存的值不合法、按 source 那一层生效的一句（别的层自己的各行用） */
  invalidOf?(source: string): string;
  /** 写一项：给值即写入，null 恢复继承（全局层恢复默认）；没落盘时交回那一句 */
  update(row: Row, value: unknown): Promise<string | undefined>;
}

export function SettingRows({ rows, layer, own = false, labelPlugins, originOf, invalidOf, update }: SettingRowsProps) {
  const names = usePluginNames();
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const global = layer === 'global';
  // 全局层自己的各行写作者默认，其余写来源
  const authored = own && global;
  /** 生效值出自全局层（或全局层没有、按作者默认）且等于作者默认：恢复默认回不到别处 */
  const atDefault = (row: Row) =>
    (row.source === 'global' || row.source === 'default') &&
    authorDefault(row.field, row.effective)?.isDefault === true;
  /** 别的层自己的一行：这一层存着值，生效值却不出自它（存的值不合法） */
  const invalid = (row: Row) => own && !global && row.value !== undefined && row.source !== layer;
  const note = (row: Row) => {
    if (invalid(row) && invalidOf) return invalidOf(row.source ?? 'default');
    return !authored && row.source !== undefined && row.source !== layer ? originOf(row.source) : undefined;
  };
  const line = (row: Row, plugin?: string) => {
    const fallback = authored ? authorDefault(row.field, row.value) : undefined;
    const reset = global ? tr('resetDefault') : tr('resetInherit');
    const resettable = authored
      ? fallback?.isDefault === false
      : (row.source === layer && !atDefault(row)) || invalid(row);
    return (
      <SettingRow
        key={`${row.plugin}/${row.key}`}
        field={row.field}
        plugin={plugin}
        value={row.effective}
        source={(authored ? fallback?.isDefault : global && atDefault(row)) ? tr('sourceDefault') : undefined}
        note={note(row)}
        defaultNote={
          fallback?.isDefault === false ? options => authorDefault(row.field, row.value, options)?.note : undefined
        }
        reset={resettable ? reset : undefined}
        dependency={dependencyOf(rows, row)}
        unset={unsetOf(row, authored)}
        actual={row.actual?.value}
        save={value => update(row, value)}
      />
    );
  };
  const advanced = rows.filter(row => row.prominence === 'advanced');
  const shown = rows.filter(row => row.prominence !== 'advanced');
  /** 不止一行用的名字：几个插件各自声明了同名的字段，名字旁不写插件实例就分不出 */
  const shared = new Set(shown.map(row => row.field.label).filter((label, i, labels) => labels.indexOf(label) !== i));
  const groups = new Map<string, Row[]>();
  for (const row of advanced) groups.set(row.plugin, [...(groups.get(row.plugin) ?? []), row]);
  const pluginLabel = (plugin: string) => {
    const named = names.instances.get(plugin);
    return named ? withInstance(named.label, plugin) : plugin;
  };
  return (
    <>
      {shown.map(row => line(row, labelPlugins || shared.has(row.field.label) ? pluginLabel(row.plugin) : undefined))}
      {advanced.length > 0 && (
        <div className="settings-advanced">
          <Disclosure expanded={advancedOpen} onToggle={() => setAdvancedOpen(!advancedOpen)}>
            {tr('advanced')}
          </Disclosure>
          {advancedOpen && names.error && (
            <p className="settings-advanced-note" role="alert">
              {tr('pluginNamesFailedGroup', { error: names.error.message })}
            </p>
          )}
          {advancedOpen &&
            [...groups].map(([plugin, group]) => (
              <section key={plugin} aria-label={pluginLabel(plugin)}>
                <h3 className="settings-group">{pluginLabel(plugin)}</h3>
                {group.map(row => line(row))}
              </section>
            ))}
        </div>
      )}
    </>
  );
}
