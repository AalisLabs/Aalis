import { describe, expect, it, vi } from 'vitest';
import { MAX_YAML_CHARS, parseYaml, splitFrontmatter } from '../../packages/util-yaml/src/index.js';

// 解析别人写的 YAML：会把进程占住的写法拦在解析之前，写坏的写明在哪；拆 Markdown 的文件头。

describe('splitFrontmatter', () => {
  it('第一行是 --- 且往下另有一行 --- 才拆，正文去掉开头的空行', () => {
    expect(splitFrontmatter('---\nname: a\n---\n\n正文\n')).toEqual({
      head: 'name: a\n',
      header: '---\nname: a\n---',
      body: '正文\n',
    });
    expect(splitFrontmatter('正文\n---\nname: a\n---\n')).toBeUndefined();
    expect(splitFrontmatter('---\nname: a\n')).toBeUndefined();
  });

  it('文件头超过上限的当成没有', () => {
    const text = (size: number) => `---\n${'x'.repeat(size - 1)}\n---\n正文\n`;
    expect(splitFrontmatter(text(MAX_YAML_CHARS))?.body).toBe('正文\n');
    expect(splitFrontmatter(text(MAX_YAML_CHARS + 1))).toBeUndefined();
  });
});

describe('parseYaml', () => {
  it('写坏的抛错；键是空的、数字的照收', () => {
    expect(parseYaml('a: [1, {b: x}] # 注释\n2: 二\n: 空\n')).toEqual({ a: [1, { b: 'x' }], 2: '二', '': '空' });
    expect(parseYaml('')).toBeNull();
    expect(() => parseYaml('a: b: c')).toThrow('Nested mappings');
  });

  it.each([
    ['出错的那一行', 'a: 1\nb: x: y\r\nc: 3\n', ' at line 2, column 4: b: x: y'],
    ['没收尾的指到最后一行有字的', 'a: 1\nb: "x\n\n', ' at line 2, column 6: b: "x'],
    [
      '长的一行只写出错处前后各 40 个字符',
      `a: "${'甲'.repeat(100)}" ${'乙'.repeat(100)}\n`,
      ` at line 1, column 107: ${'甲'.repeat(38)}" ${'乙'.repeat(40)}`,
    ],
  ])('写坏的写明第几行第几列与那一行的原文：%s', (_what, text, where) => {
    let message = '';
    try {
      parseYaml(text);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message.slice(message.indexOf(' at line'))).toBe(where);
  });

  it('一行里错误多、单独的回车又多的，拒得一样快', () => {
    const from = performance.now();
    expect(() => parseYaml(`a: [${','.repeat(600)}] #${'\r'.repeat(3000)}x\n`)).toThrow(' at line 1, column 6: a: [,,');
    expect(performance.now() - from).toBeLessThan(1000);
  });

  it('拿映射当键的照收（没加引号的 {{占位符}} 就是这样）', () => {
    const warned = vi.spyOn(process, 'emitWarning').mockReturnValue();
    expect(parseYaml('a: {{title}}')).toEqual({ a: { '{ title }': null } });
    expect(warned).not.toHaveBeenCalled();
  });

  // 引用一层套一层、空列表的引用叠着引用、合并键、连写的标签：几百个字符就能让解析库算几秒到几分钟
  it.each([
    ['锚点', 'a: &a 1'],
    ['引用', 'a: *a'],
    ['标签', '!a !a !a'],
    ['指令', '%YAML 1.1\n--- #\n<<: {a: 1}'],
    ['以 % 开头的值', 'a: %5'],
  ])('%s不收', (_what, text) => {
    expect(() => parseYaml(text)).toThrow('不收锚点、引用、标签与 % 指令');
  });

  it('文字里的 & * ! % 不算：引号里的、块文字里的、不在开头的', () => {
    const text = `a: "*粗*"\nb: |\n  *列* &\n  !x\n  %y\nc: 1 & 2 * 3!\nd:\n  - '&z'\n`;
    expect(parseYaml(text)).toEqual({ a: '*粗*', b: '*列* &\n!x\n%y\n', c: '1 & 2 * 3!', d: ['&z'] });
  });

  it.each([
    ['方括号', (n: number) => '['.repeat(n) + ']'.repeat(n)],
    ['减号连写', (n: number) => '- '.repeat(n)],
    ['问号连写', (n: number) => '? '.repeat(n)],
    ['缩进', (n: number) => Array.from({ length: n }, (_, i) => `${' '.repeat(i)}a:`).join('\n')],
  ])('嵌套至多 32 层：%s', (_what, nested) => {
    expect(() => parseYaml(nested(32))).not.toThrow();
    expect(() => parseYaml(nested(33))).toThrow('嵌套超过 32 层');
  });

  it.each(['- ', '? ', ':  '])('行内的里面连写的「%s」也至多 32 个，分开写的不限', mark => {
    expect(() => parseYaml(`[${mark.repeat(32)}`)).not.toThrow('嵌套');
    expect(() => parseYaml(`[${mark.repeat(33)}`)).toThrow('嵌套超过 32 层');
    expect(parseYaml('- a: 1\n'.repeat(40))).toHaveLength(40);
  });
});
