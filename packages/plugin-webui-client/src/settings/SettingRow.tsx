import { isBuiltinFieldType } from '@aalis/schema-config';
import { type KeyboardEvent, type Ref, useEffect, useId, useImperativeHandle, useRef, useState } from 'react';
import { Badge } from '../components/Badge';
import { Button } from '../components/Button';
import { useToast } from '../components/Toast';
import { Toggle } from '../components/Toggle';
import { composing } from '../keys';
import { tr } from '../language';
import { afterPress } from '../press';
import { useLatestRequest } from '../requests';
import { FieldInput, type FieldOptions, UNREADABLE } from './FieldInput';
import {
  type Dependency,
  type Field,
  findOption,
  formatValue,
  isModelField,
  lackingNote,
  type Option,
  optionLabel,
  sameValue,
} from './field';
import { useFieldOptions } from './options';
import './SettingRow.css';

// 设置的一行：名称、徽标（来源或「默认」）、生效时机、所属插件与生效值，值下面另写一句（「来自：…」、作者默认等），
// 点这一行就地修改、改完即存；开关直接拨。编辑控件就是表单用的 FieldInput，
// 可选项由这一行取一次交给它：选择与多选选了即存，其余回车或离开时存，Esc 放弃；数字清空、选择选空的一项写 null，与行尾的
// 恢复按钮一样回到下一层，文字与列表清空写的是空值。存的时候编辑控件不可用；写进去了、只是没落盘时写回来的那一句。
// 值与作者默认按可选项的标签显示（动态可选项一并取来，不在可选项里的按来源另给的名字）；没有值时写可选项接口标了默认的那一项，
// 没有就写声明给的「没设时」。可选项依赖另一项的，那一项眼下给不出可选项时不能改、写明不能调，生效值不在可选项里时
// 写明按默认的哪一项。没有值时编辑从此刻的状态开始：选择框里有「不设」的那一项，停在它上面；别的控件（开关、勾选框、
// 输入框）从此刻实际在用的值开始

interface SettingRowProps {
  field: Field;
  layerLabel?: string;
  /** 还没取到写入层的这一行时不能改。 */
  disabled?: boolean;
  /** 生效值；哪里都没设时是字段的默认值，没有默认值时为 undefined */
  value: unknown;
  /** 名称旁的徽标：来源（配置文件、默认）或作者默认的「默认」 */
  source?: string;
  /** 值下面的一句：来源（「来自：工作区「论文」（场所）」）、被下层盖住的提示等 */
  note?: string;
  /**
   * 作者默认的那一句（「默认：30」，见 field.ts 的 authorDefault），交给它这一行的可选项，作者默认与值的称呼出自同一份；
   * 只占一行，悬停看全文
   */
  defaultNote?(options: readonly Option[]): string | undefined;
  /** 什么时候生效，例如要重启的写「重启后生效」 */
  timing?: string;
  /** 声明这一项的插件的名字，写在名称旁 */
  plugin?: string;
  /** 这一处写了值时行尾的恢复按钮上的字（恢复继承、恢复默认），点了写 null */
  reset?: string;
  /** 可选项依赖的另一项（设置项的 dependsOn） */
  dependency?: Dependency;
  /** 没有生效值时这一项的含义（声明给的，或此刻实际在用的值） */
  unset?: string;
  /** 没有生效值时此刻实际在用的值（声明字段的插件给的） */
  actual?: unknown;
  /** 写进这一处：给值即写入，null 回到下一层；写不进去时抛错，写进去了、只是没落盘时交回那一句（文字） */
  save(value: unknown): Promise<unknown>;
}

export function SettingRow({
  field,
  layerLabel,
  disabled,
  value,
  source,
  note: extra,
  defaultNote,
  timing,
  plugin,
  reset,
  dependency,
  unset,
  actual,
  save,
}: SettingRowProps) {
  const toast = useToast();
  const begin = useLatestRequest();
  const choices = useFieldOptions(field, dependency?.value);
  const { options, known, loaded } = choices;
  const labelId = useId();
  const leave = useRef<() => void>(null);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [unsaved, setUnsaved] = useState<string>();

  // 收起编辑控件、写出与撤走下面的原因都会挪动下面的几行：正按着其中一个的先让那一下点完
  const collapse = () => afterPress(() => setEditing(false));

  /** 写进去；keepOpen 时写完编辑控件留着（多选一项一项地勾） */
  const commit = (next: unknown, keepOpen = false) => {
    afterPress(() => {
      setError(undefined);
      setUnsaved(undefined);
    });
    setBusy(true);
    const current = begin();
    save(next).then(
      written => {
        const problem = typeof written === 'string' ? written : undefined;
        if (current()) {
          setBusy(false);
          afterPress(() => setUnsaved(problem));
          if (!keepOpen) collapse();
        } else if (problem !== undefined && layerLabel) {
          toast({
            kind: 'danger',
            text: tr('layerUnsaved', { layer: layerLabel, label: field.label, error: problem }),
          });
        }
      },
      (err: Error) => {
        if (current()) {
          setBusy(false);
          afterPress(() => setError(err.message));
        } else {
          const label = layerLabel ? tr('qualifiedName', { name: field.label, qualifier: layerLabel }) : field.label;
          toast({ kind: 'danger', text: tr('settingNotChanged', { label, error: err.message }) });
        }
      },
    );
  };

  /** 选择框里有「不设」那一项（不是必填的选择与模型）：没有值时停在它上面；别的控件没有值时从此刻实际在用的值开始 */
  const unsetChoice = (isModelField(field) || field.type === 'select') && !field.required;
  const current = value === undefined && !unsetChoice ? actual : value;
  const fallback = options.find(option => option.isDefault);
  const shown =
    value === undefined ? (fallback ? optionLabel(field, fallback) : unset) : formatValue(field, value, known);
  const fixed = dependency !== undefined && loaded && options.length === 0;
  const note =
    dependency === undefined || !loaded
      ? extra
      : fixed
        ? tr('dependencyFixed', { dependency: dependency.label })
        : value !== undefined && !findOption(field, options, value)
          ? fallback
            ? tr('dependencyNoLevelFallback', { dependency: dependency.label, fallback: fallback.label })
            : tr('dependencyNoLevel', { dependency: dependency.label })
          : extra;
  const lacks = lackingNote(field, options, value);
  const defaultText = defaultNote?.(known);
  const defaultLine = defaultText && (
    <span className="setting-row-note field-default" title={defaultText}>
      {defaultText}
    </span>
  );
  const head = (
    <>
      <span id={labelId} className="setting-row-label">
        {field.label}
      </span>
      {source && <Badge>{source}</Badge>}
      {timing && <span className="setting-row-timing">{timing}</span>}
      {plugin && <span className="setting-row-plugin">{plugin}</span>}
    </>
  );

  return (
    <fieldset
      className="setting-row"
      aria-label={field.label}
      aria-busy={busy || undefined}
      onBlur={event => {
        if (!event.currentTarget.contains(event.relatedTarget)) leave.current?.();
      }}
      onKeyDown={event => {
        // Esc 放弃编辑，焦点在同一行的恢复按钮上也算；不再交给外面，外面的 Esc 是停止生成。选择器的弹层已经处理过的不算（先关弹层）
        if (!leave.current || event.key !== 'Escape' || event.defaultPrevented || composing(event.nativeEvent)) return;
        event.preventDefault();
        setEditing(false);
      }}
    >
      <div className="setting-row-grid">
        {field.type === 'boolean' ? (
          <div className="setting-row-main">
            {head}
            <Toggle
              label={field.label}
              checked={current === true}
              disabled={disabled || busy}
              onChange={checked => commit(checked)}
            />
            {value === undefined && unset && <span className="setting-row-note">{unset}</span>}
            {extra && <span className="setting-row-note">{extra}</span>}
            {defaultLine}
          </div>
        ) : editing && !disabled ? (
          <div className="setting-row-edit">
            <div className="setting-row-main">{head}</div>
            <Editor
              ref={leave}
              field={field}
              value={current}
              options={choices}
              labelId={labelId}
              busy={busy}
              onCommit={commit}
              onClose={collapse}
            />
            {field.description && <p className="setting-row-description">{field.description}</p>}
          </div>
        ) : (
          <button
            type="button"
            className="setting-row-main"
            disabled={disabled || fixed || (!isModelField(field) && !isBuiltinFieldType(field.type))}
            onClick={() => {
              setError(undefined);
              setEditing(true);
            }}
          >
            {head}
            {shown !== undefined && <span className="setting-row-value">{shown}</span>}
            {note && <span className="setting-row-note">{note}</span>}
            {lacks && <span className="setting-row-note field-lacks">{lacks}</span>}
            {defaultLine}
          </button>
        )}
        {reset && (
          <Button
            variant="text"
            disabled={disabled || busy}
            onMouseDown={event => event.preventDefault()}
            onClick={() => commit(null)}
          >
            {reset}
          </Button>
        )}
        {error && (
          <p className="setting-row-error" role="alert">
            {error}
          </p>
        )}
        {unsaved && (
          <p className="setting-row-error" role="status">
            {unsaved}
          </p>
        )}
      </div>
    </fieldset>
  );
}

interface EditorProps {
  ref: Ref<() => void>;
  field: Field;
  value: unknown;
  options: FieldOptions;
  labelId: string;
  busy: boolean;
  onCommit(value: unknown, keepOpen?: boolean): void;
  onClose(): void;
}

/** 编辑控件：打开时焦点落在控件上 */
function Editor({ ref: leave, field, value, options, labelId, busy, onCommit, onClose }: EditorProps) {
  const ref = useRef<HTMLFieldSetElement>(null);
  const id = useId();
  const initial = useRef(value);
  const [draft, setDraft] = useState(value);
  /** 选择弹层失焦之后等一拍：焦点落回这一组（含选择器挂在 body 上的弹层，它的焦点事件经 React 的组件树传到这里）就不算离开 */
  const leaving = useRef<ReturnType<typeof setTimeout>>(undefined);
  const instant = field.type === 'select' || field.type === 'multiselect' || isModelField(field);

  useEffect(() => {
    ref.current?.querySelector<HTMLElement>('input, textarea, [role="combobox"], fieldset')?.focus();
    return () => clearTimeout(leaving.current);
  }, []);

  /** 打字的控件：写法读不出的不存（原因写在控件下面），没改的直接收起，数字清空（undefined）写 null */
  const submit = () => {
    if (busy || draft === UNREADABLE) return;
    if (sameValue(draft, initial.current) || sameValue(draft, value)) onClose();
    else onCommit(draft ?? null);
  };

  // 恢复按钮也在这一行内。文字编辑在焦点离开整行时同步提交，下一次点击就能读到本次编辑。
  useImperativeHandle(leave, () => () => {
    if (!instant) submit();
  });

  const onKeyDown = (event: KeyboardEvent<HTMLFieldSetElement>) => {
    // 选择器的弹层已经处理过的键（Esc 先关弹层）
    if (event.defaultPrevented || composing(event.nativeEvent)) return;
    if (instant || event.key !== 'Enter') return;
    const multiline = event.target instanceof HTMLTextAreaElement;
    if (multiline ? !(event.metaKey || event.ctrlKey) : !(event.target instanceof HTMLInputElement)) return;
    event.preventDefault();
    submit();
  };

  // 一组编辑控件（模型旁的刷新、多选的「完成」与控件一起）：焦点离开这一组才算离开。有的浏览器点按钮不把焦点给它，
  // 按下时就先失焦，所以组里的按钮按下时不动焦点。存的时候整组不可用，控件失焦不算离开
  return (
    <fieldset
      ref={ref}
      className="setting-row-control"
      disabled={busy}
      onKeyDown={onKeyDown}
      onMouseDown={event => {
        if (event.target instanceof Element && event.target.closest('button')) event.preventDefault();
      }}
      onFocus={() => clearTimeout(leaving.current)}
      onBlur={() => {
        if (instant && !busy) leaving.current = setTimeout(onClose);
      }}
    >
      <FieldInput
        field={field}
        value={instant ? value : draft}
        onChange={next => (instant ? onCommit(next ?? null, field.type === 'multiselect') : setDraft(next))}
        common={{ id, 'aria-labelledby': labelId }}
        options={options}
        emptyChoice={field.session?.unset}
      />
      {field.type === 'multiselect' && (
        <Button variant="text" onClick={onClose}>
          {tr('done')}
        </Button>
      )}
    </fieldset>
  );
}
