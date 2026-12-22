import { describe, expect, it } from 'vitest';
import {
  fixGfmTables,
  stripLeakedSpecialTokens,
  toWellFormedText,
  truncateChars,
} from '../../packages/util-text-normalize/src/index.js';

// 高代理 = "😀".charAt(0)（U+D83D），低代理 = "😀".charAt(1)（U+DE00）。
const HI = '😀'[0];

describe('truncateChars（代理安全截断）', () => {
  it('切到 emoji 中间时整体丢弃，绝不留孤代理', () => {
    const out = truncateChars('abc😀def', 4, '…'); // 索引4落在 😀 的低代理位
    expect(out).toBe('abc…');
    expect(toWellFormedText(out)).toBe(out); // 无孤代理
  });
  it('边界在 emoji 之后则完整保留', () => {
    expect(truncateChars('abc😀def', 5)).toBe('abc😀');
  });
  it('无需截断时原样返回', () => {
    expect(truncateChars('hi', 10)).toBe('hi');
  });
  it('截断边界落在孤高代理上时回退丢弃', () => {
    // "abc"+HI+"x" 长 5 > max 4，边界索引4的前一位(索引3)是孤高代理 → 回退丢弃
    expect(truncateChars(`abc${HI}x`, 4)).toBe('abc');
  });
});

describe('toWellFormedText（LLM 边界 UTF-16 规整）', () => {
  it('良构内容原样返回（含完整 emoji）', () => {
    const s = '正常文本😀中文';
    expect(toWellFormedText(s)).toBe(s);
  });
  it('孤高代理替换为 U+FFFD', () => {
    expect(toWellFormedText(`abc${HI}def`)).toBe('abc�def');
  });
  it('孤低代理也替换', () => {
    expect(toWellFormedText(`abc${'😀'[1]}def`)).toBe('abc�def');
  });
});

describe('fixGfmTables', () => {
  it('truncates separator row that has more columns than header', () => {
    const input = ['| A | B |', '|:--|:--|:--|', '| 1 | 2 |'].join('\n');
    const out = fixGfmTables(input);
    expect(out).toBe(['| A | B |', '|:--|:--|', '| 1 | 2 |'].join('\n'));
  });

  it('pads separator row that has fewer columns than header', () => {
    const input = ['| A | B | C |', '|---|---|', '| 1 | 2 | 3 |'].join('\n');
    const out = fixGfmTables(input);
    expect(out).toBe(['| A | B | C |', '|---|---|---|', '| 1 | 2 | 3 |'].join('\n'));
  });

  it('preserves alignment markers when truncating', () => {
    const input = ['| A | B |', '|:--|--:|:--:|', '| 1 | 2 |'].join('\n');
    const out = fixGfmTables(input);
    expect(out).toBe(['| A | B |', '|:--|--:|', '| 1 | 2 |'].join('\n'));
  });

  it('leaves a well-formed table untouched', () => {
    const input = ['| A | B |', '|:--|:--|', '| 1 | 2 |'].join('\n');
    expect(fixGfmTables(input)).toBe(input);
  });

  it('handles tables without leading/trailing pipes', () => {
    const input = ['A | B', ':-- | :-- | :--', '1 | 2'].join('\n');
    const out = fixGfmTables(input);
    expect(out).toBe(['A | B', ':--|:--', '1 | 2'].join('\n'));
  });

  it('skips content inside fenced code blocks', () => {
    const code = ['```md', '| A | B |', '|:--|:--|:--|', '```'].join('\n');
    expect(fixGfmTables(code)).toBe(code);
  });

  it('skips content inside inline code spans', () => {
    const input = 'see `| A | B |\\n|:--|:--|:--|` example';
    expect(fixGfmTables(input)).toBe(input);
  });

  it('fixes multiple tables independently in one document', () => {
    const input = [
      '| A | B |',
      '|:--|:--|:--|',
      '| 1 | 2 |',
      '',
      'paragraph',
      '',
      '| X | Y | Z |',
      '|---|---|',
      '| a | b | c |',
    ].join('\n');
    const out = fixGfmTables(input);
    expect(out).toBe(
      [
        '| A | B |',
        '|:--|:--|',
        '| 1 | 2 |',
        '',
        'paragraph',
        '',
        '| X | Y | Z |',
        '|---|---|---|',
        '| a | b | c |',
      ].join('\n'),
    );
  });

  it('does not treat a horizontal rule as a separator row', () => {
    const input = ['some text', '---', 'more text'].join('\n');
    // prev line has no `|`, so should be left alone
    expect(fixGfmTables(input)).toBe(input);
  });

  it('returns empty string unchanged', () => {
    expect(fixGfmTables('')).toBe('');
  });

  // 列数按渲染器的数法：只有转义的竖线不分格，行内代码里没转义的照样分格
  it.each([
    ['表头是行内代码', ['| `参数` | 说明 |', '|---|---|', '| a | b |']],
    ['表头中间一列是行内代码', ['| 命令 | `a` 的用法 | 备注 |', '|:--|:--|:--|', '| x | y | z |']],
    ['表头里有转义的竖线', ['| a \\| b | c |', '|---|---|', '| 1 | 2 |']],
    ['表头的行内代码里有转义的竖线', ['| `a \\| b` | c |', '|---|---|', '| 1 | 2 |']],
    ['第一格只有转义的竖线', ['\\| | b', '---|---', '1 | 2']],
    ['两个反斜杠之后的竖线照样分格', ['| a \\\\| b | c |', '|---|---|---|', '| 1 | 2 | 3 |']],
    ['行内代码里的竖线没转义，分隔行没把它算作列线', ['| `a|b` | c |', '|---|---|', '| 1 | 2 |']],
    ['$$ 公式里的竖线没转义，分隔行没把它算作列线', ['| $$P(A|B)$$ | c |', '|---|---|', '| 1 | 2 |']],
    ['$$ 公式里没转义的竖线照样分格', ['| $$P(A|B)$$ | c |', '|---|---|---|', '| 1 | 2 | 3 |']],
    ['行内代码里没转义的竖线照样分格', ['| `a|b` | c |', '|---|---|---|', '| 1 | 2 | 3 |']],
    ['表身里用 - 占位、少写一格的一行', ['| a | b | c |', '|---|---|---|', '| 1 | 2 | 3 |', '| - | - |', '| z |']],
    ['列表项里的表格，表头写在标记那一行', ['- | a | b |', '  ---|---', '  1 | 2']],
    ['表身后面紧跟分隔线', ['| a | b |', '|---|---|', '| 1 | 2 |', '---', '下文']],
    ['上一行没有竖线，或只有一根竖线的，不是表头', ['普通一段', '|---|---|', '', '|', '|---|']],
    ['带竖线的标题与它的下划线', ['安装 | 使用', '---', '正文']],
  ])('列数对的原样留着：%s', (_name, lines) => {
    const input = lines.join('\n');
    expect(fixGfmTables(input)).toBe(input);
  });

  it.each([
    ['表头带行内代码', ['| `参数` | 说明 |', '|---|---|---|'], ['| `参数` | 说明 |', '|---|---|']],
    ['表头的行内代码里有没转义的竖线', ['| `a|b` | c |', '|---|'], ['| `a|b` | c |', '|---|---|---|']],
    ['表头带转义的竖线', ['| a \\| b | c |', '|---|'], ['| a \\| b | c |', '|---|---|']],
    ['表头带 $$ 公式', ['| $$x$$ | $$y$$ |', '|---|'], ['| $$x$$ | $$y$$ |', '|---|---|']],
    [
      '紧跟在标题后面的第二张',
      ['| a |', '|---|', '## 二', '| a | b |', '|---|'],
      ['| a |', '|---|', '## 二', '| a | b |', '|---|---|'],
    ],
  ])('列数不对的照表头修：%s', (_name, input, output) => {
    expect(fixGfmTables(input.join('\n'))).toBe(output.join('\n'));
  });

  const BROKEN = ['| A | B |', '|---|---|---|'];
  const FIXED = ['| A | B |', '|---|---|'];
  it.each([
    ['四个反引号，里面有三个反引号的一行', ['````md', '```', ...BROKEN, '```', ...BROKEN, '````']],
    ['里面有带说明的三个反引号', ['```md', '```js', ...BROKEN, '```']],
    ['波浪线，里面有反引号围栏的一行', ['~~~', '```', ...BROKEN, '~~~~ ']],
    ['波浪线的说明里可以有反引号', ['~~~ `a`', ...BROKEN, '~~~']],
    ['缩进的', ['  ```md', ...BROKEN, '  ```']],
    ['列表项里，开头写在标记那一行', ['1. ```md', '   A | B', '   ---|---|---', '   ```']],
    ['引用里', ['> ```md', ...BROKEN.map(line => `> ${line}`), '> ```']],
  ])('围栏里的原样留着、围栏之后的照修：%s', (_name, lines) => {
    expect(fixGfmTables([...lines, '', ...BROKEN].join('\n'))).toBe([...lines, '', ...FIXED].join('\n'));
  });

  it('还没闭合的围栏到文末都是代码；行首的行内代码不是围栏', () => {
    const open = ['```md', ...BROKEN].join('\n');
    expect(fixGfmTables(open)).toBe(open);
    expect(fixGfmTables(['```a``` 见下', ...BROKEN].join('\n'))).toBe(['```a``` 见下', ...FIXED].join('\n'));
  });
});

describe('stripLeakedSpecialTokens', () => {
  // 全角竖线 U+FF5C
  const FW = '｜';

  it('strips standard single-pipe DSML block', () => {
    const input = `${''}回答前缀<${FW}DSML${FW}tool_calls><${FW}DSML${FW}invoke name="web_search"><${FW}DSML${FW}parameter name="query" string="true">x</${FW}DSML${FW}parameter></${FW}DSML${FW}invoke></${FW}DSML${FW}tool_calls>`;
    const { sanitized, hadLeak } = stripLeakedSpecialTokens(input);
    expect(hadLeak).toBe(true);
    expect(sanitized).toBe('回答前缀');
  });

  it('strips double-pipe malformed DSML block (observed leak variant)', () => {
    const input = `<${FW}${FW}DSML${FW}${FW}tool_calls><${FW}${FW}DSML${FW}${FW}invoke name="web_search"><${FW}${FW}DSML${FW}${FW}parameter name="query" string="true">狗屁通 梗</${FW}${FW}DSML${FW}${FW}parameter></${FW}${FW}DSML${FW}${FW}invoke></${FW}${FW}DSML${FW}${FW}tool_calls>`;
    const { sanitized, hadLeak } = stripLeakedSpecialTokens(input);
    expect(hadLeak).toBe(true);
    expect(sanitized).toBe('');
  });

  it('strips half-width pipe variant', () => {
    const input = `prefix<|DSML|tool_calls>blah</|DSML|tool_calls>suffix`;
    const { sanitized, hadLeak } = stripLeakedSpecialTokens(input);
    expect(hadLeak).toBe(true);
    expect(sanitized).toBe('prefixsuffix');
  });

  it('strips dangling closing token only (cross-chunk fragment)', () => {
    const input = `已经发出的正文</${FW}${FW}DSML${FW}${FW}tool_calls>`;
    const { sanitized, hadLeak } = stripLeakedSpecialTokens(input);
    expect(hadLeak).toBe(true);
    expect(sanitized).toBe('已经发出的正文');
  });

  it('strips partial unclosed DSML opening (truncated stream)', () => {
    const input = `text<${FW}${FW}DSML${FW}${FW}tool_calls`;
    const { sanitized, hadLeak } = stripLeakedSpecialTokens(input);
    expect(hadLeak).toBe(true);
    expect(sanitized).toBe('text');
  });

  it('returns content unchanged when no DSML present', () => {
    const input = '普通回答，含 < 和 > 符号，以及 | 表格 |';
    const { sanitized, hadLeak } = stripLeakedSpecialTokens(input);
    expect(hadLeak).toBe(false);
    expect(sanitized).toBe(input);
  });

  it('handles empty input', () => {
    const { sanitized, hadLeak } = stripLeakedSpecialTokens('');
    expect(hadLeak).toBe(false);
    expect(sanitized).toBe('');
  });

  it('海量竖线（无 DSML）不卡死：廉价早出 → 线性，原实现此输入需数十秒', () => {
    const evil = `<${'｜'.repeat(50000)}`; // 5万全角竖线、无 DSML、无闭合
    const t0 = performance.now();
    const { sanitized, hadLeak } = stripLeakedSpecialTokens(evil);
    const ms = performance.now() - t0;
    expect(hadLeak).toBe(false);
    expect(sanitized).toBe(evil); // 行为不变：无 DSML 原样返回
    expect(ms).toBeLessThan(100);
  });

  it('海量竖线 + DSML 也不回溯爆炸（线性化正则，有界多项式）', () => {
    const evil = `<${'｜'.repeat(5000)}DSML${'｜'.repeat(5000)}`; // 含 DSML 的未闭合病理片段
    const t0 = performance.now();
    const { hadLeak } = stripLeakedSpecialTokens(evil);
    expect(performance.now() - t0).toBeLessThan(500);
    expect(hadLeak).toBe(true); // partial 兜底命中
  });
});
