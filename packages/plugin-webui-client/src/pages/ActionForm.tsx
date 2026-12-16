import type { ActionInputFields, PageRow } from '@aalis/api-webui';
import type { Localized } from '@aalis/schema-i18n';
import { type FormEvent, useState } from 'react';
import { isRecord, RestError } from '../rest';
import { FieldInput, FieldRow, linesExpressible, UNREADABLE } from '../settings/FieldInput';
import type { Field } from '../settings/field';

// 带输入的动作的表单（放在对话框里，提交按钮在对话框底部）：字段按类型给控件，单列排；行动作里与行字段同名的输入项用这一行的值预填，其余取字段的默认值。
// 写法读不出的拦下不送，空着的可选项不送，由服务端补默认值并校验；服务端逐项的问题写回对应的字段

/**
 * 打开表单时的取值：行里同名的值，多选取数组，列表取逐行写得出的数组（写不出的在列表控件里只读，表单里没处改），其余取符合控件类型的标量，
 * 没有或对不上时取默认值
 */
function initialValue(field: Field, rowValue: unknown): unknown {
  let fits: boolean;
  if (field.type === 'multiselect') fits = Array.isArray(rowValue);
  else if (field.type === 'list') fits = Array.isArray(rowValue) && linesExpressible(field, rowValue);
  else if (field.type === 'select') fits = typeof rowValue === 'string' || typeof rowValue === 'number';
  else if (field.type === 'textarea') fits = typeof rowValue === 'string';
  else fits = typeof rowValue === field.type;
  const value = fits ? rowValue : field.default;
  return field.type === 'boolean' ? value === true : value;
}

/** 单选的空串是有效选项。其他输入没有填写、只有空白或列表与映射为空时，交给服务端补默认值。 */
const blank = (field: Field, value: unknown) =>
  value === undefined ||
  (field.type !== 'select' && typeof value === 'string' && value.trim() === '') ||
  (Array.isArray(value) && value.length === 0) ||
  (isRecord(value) && Object.keys(value).length === 0);

interface ActionFormProps {
  /** 表单的 id：提交按钮在对话框底部，经它关联 */
  id: string;
  /** destructive 动作写在表单开头的警示 */
  warning?: string;
  fields: Localized<ActionInputFields>;
  busy: boolean;
  /** 行动作：这一行的值，给同名的输入项预填 */
  row?: Localized<PageRow>;
  /** 送出去，成功时由它关上表单；失败时抛错（输入没过校验时是带逐项问题的 RestError） */
  submit(input: Record<string, unknown>): Promise<void>;
}

export function ActionForm({ id, warning, fields, row, busy, submit }: ActionFormProps) {
  const [values, setValues] = useState<Record<string, unknown>>(() =>
    Object.fromEntries(Object.entries(fields).map(([key, field]) => [key, initialValue(field, row?.[key])])),
  );
  const [problems, setProblems] = useState<Record<string, string>>({});
  const [error, setError] = useState<string>();

  const onSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setProblems({});
    setError(undefined);
    if (Object.values(values).includes(UNREADABLE)) return;
    try {
      await submit(Object.fromEntries(Object.entries(values).filter(([key, value]) => !blank(fields[key], value))));
    } catch (err) {
      const issues = err instanceof RestError ? err.issues.filter(issue => Object.hasOwn(fields, issue.path)) : [];
      if (issues.length > 0) setProblems(Object.fromEntries(issues.map(issue => [issue.path, issue.message])));
      else setError((err as Error).message);
    }
  };

  return (
    <form id={id} noValidate onSubmit={onSubmit}>
      <fieldset className="page-form" disabled={busy}>
        {warning && <p>{warning}</p>}
        {Object.entries(fields).map(([key, field], index) => (
          <FieldRow key={key} field={field} problem={problems[key]} autofocus={index === 0}>
            {common => (
              <FieldInput
                field={field}
                value={values[key]}
                onChange={value => setValues(current => ({ ...current, [key]: value }))}
                common={common}
                masked={field.secret === true}
              />
            )}
          </FieldRow>
        ))}
        {error && (
          <p className="page-form-error" role="alert">
            {error}
          </p>
        )}
      </fieldset>
    </form>
  );
}
