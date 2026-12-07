// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FieldInput } from '../../packages/plugin-webui-client/src/settings/FieldInput.js';
import type { Field } from '../../packages/plugin-webui-client/src/settings/field.js';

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
const options = {
  options: [
    { key: '', value: '', label: '自动' },
    { key: 'asr', value: 'asr', label: '语音识别' },
  ],
  refetch: () => {},
};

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
