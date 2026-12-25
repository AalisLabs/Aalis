// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FieldInput } from '../../packages/plugin-webui-client/src/settings/FieldInput.js';
import {
  type Field,
  type Option,
  optionsOf,
  staticOptions,
} from '../../packages/plugin-webui-client/src/settings/field.js';

afterEach(() => {
  document.body.innerHTML = '';
});

const field = {
  type: 'select',
  label: '音频处理',
  options: [
    { value: '', label: '自动' },
    { value: 'asr', label: '语音识别' },
  ],
} as Field;
const choices = (options: Option[]) => ({ options, known: options, refetch: () => {} });
const options = choices(staticOptions(field));

describe('optional select with an empty-string option', () => {
  it('keeps unset distinct from the author’s legal empty value', () => {
    const onChange = vi.fn();
    render(
      <FieldInput field={field} value={undefined} onChange={onChange} common={{ id: 'audio' }} options={options} />,
    );
    fireEvent.click(screen.getByRole('combobox'));
    expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(['不选', '自动', '语音识别']);
    fireEvent.click(screen.getByRole('option', { name: '自动' }));
    expect(onChange).toHaveBeenCalledWith('');
  });

  it('uses the author default without an extra unset option in plugin config', () => {
    render(
      <FieldInput
        field={{ ...field, default: '' }}
        value=""
        onChange={() => {}}
        common={{ id: 'audio' }}
        options={options}
        emptyChoice={false}
      />,
    );
    expect(screen.getByRole('combobox').textContent).toContain('自动');
    fireEvent.click(screen.getByRole('combobox'));
    expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(['自动', '语音识别']);
  });

  it('labels the unset choice with session semantics', () => {
    render(
      <FieldInput
        field={field}
        value={undefined}
        onChange={() => {}}
        common={{ id: 'audio' }}
        options={options}
        emptyChoice="继承当前层"
      />,
    );
    fireEvent.click(screen.getByRole('combobox'));
    expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(['继承当前层', '自动', '语音识别']);
  });
});

it.each([
  [
    '按会话设的严格字段写明不合法、按最严的算',
    { onInvalid: 'error', session: { prominence: 'common' } },
    '"zz-gone"（不合法，按最严的算）',
  ],
  ['按会话设的别的字段只写值', { session: { prominence: 'common' } }, 'zz-gone'],
  ['不能按会话设的严格字段只写值', { onInvalid: 'error' }, 'zz-gone'],
])('单选的当前值不在选项里时也列出来，%s', (_name, extra, label) => {
  render(
    <FieldInput
      field={{ ...field, ...extra } as Field}
      value="zz-gone"
      onChange={() => {}}
      common={{ id: 'audio' }}
      options={options}
    />,
  );
  fireEvent.click(screen.getByRole('combobox'));
  expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(['不选', label, '自动', '语音识别']);
});

it('有序多选按已选键排序，同键选项沿用首次出现的名称', () => {
  const first = { key: 'one', value: 'one', label: '第一项' };
  render(
    <FieldInput
      field={{ type: 'multiselect', ordered: true, label: '顺序' }}
      value={['one']}
      onChange={() => {}}
      common={{ id: 'ordered' }}
      options={choices([first, { ...first, label: '同键项' }])}
    />,
  );
  expect(screen.getByRole('checkbox', { name: '第一项' })).toBeTruthy();
  expect(screen.queryByText('同键项')).toBeNull();
});

it('模型选项只为重名的模型加上提供者，键按实例和模型区分', () => {
  const { options } = optionsOf({
    providers: [
      { contextId: 'a', provider: '甲', model: 'shared', capabilities: [] },
      { contextId: 'a', provider: '甲', model: 'single', capabilities: [] },
      { contextId: 'b', provider: '乙', model: 'shared', capabilities: [] },
    ],
  });
  expect(options.map(({ key, label }) => [key, label])).toEqual([
    ['a\nshared', 'shared（甲）'],
    ['a\nsingle', 'single'],
    ['b\nshared', 'shared（乙）'],
  ]);
});
