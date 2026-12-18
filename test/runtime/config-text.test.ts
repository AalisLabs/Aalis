import { describe, expect, it } from 'vitest';
import { parse, stringify } from 'yaml';
import type { ConfigNotes, KeyNote } from '../../packages/core/src/config-store.js';
import { renderConfigText } from '../../packages/runtime/src/config-text.js';
import { mulberry32 } from '../helpers/interleave.js';

// ════════════════════════════════════════════════════════════
// @aalis/runtime — 主配置文件的文本
//
// 值以交来的文档为准；键上方的整行注释按说明生成；上一份文本里只留用户的两样：各映射里键的次序、写在值后面的行尾注释。
// 同一份输入写两遍，文本一字不差。
// ════════════════════════════════════════════════════════════

const NOTES: ConfigNotes = {
  header: ['本文件由宿主维护：键上方的整行注释按各项的说明生成。', '要留话请写在值的后面。'],
  keys: [
    { key: 'logLevel', lines: ['日志等级：输出等级'], commentWhenAbsent: true },
    { key: 'stopTimeoutSeconds', lines: ['停机等待上限（秒）（留空用默认值 60）'], commentWhenAbsent: true },
    {
      key: 'plugins',
      lines: ['插件配置'],
      sections: true,
      children: [
        {
          key: '@x/a',
          lines: [],
          children: [
            { key: 'model', lines: ['模型：用哪个模型'], commentWhenAbsent: true },
            { key: 'port', lines: ['端口：监听端口（必填）'], commentWhenAbsent: true },
            { key: 'tags', lines: ['标签'], commentWhenAbsent: true },
            {
              key: 'vision',
              lines: ['识图'],
              commentWhenAbsent: true,
              children: [{ key: 'mode', lines: ['方式'], commentWhenAbsent: true }],
            },
            { key: 'note', lines: ['备注', '第二行'], commentWhenAbsent: true },
          ],
        },
        {
          key: '@x/b',
          lines: [],
          children: [{ key: 'threshold', lines: ['开口阈值：留空用模型给的'], commentWhenAbsent: true }],
        },
      ],
    },
    { key: 'disabledPlugins', lines: ['停用的插件'] },
    { key: 'owners', lines: ['Owner'] },
  ],
};

const NO_NOTES: ConfigNotes = { header: [], keys: [] };

describe('键上方的说明与版式', () => {
  it('文件头在最前、与第一个键之间空一行；有说明的键上方写说明；顶层键之间、插件段之间各空一行，别处不空', () => {
    const text = renderConfigText(
      {
        logLevel: 'info',
        stopTimeoutSeconds: 30,
        plugins: {
          '@x/a': { model: 'm1', port: 1, tags: ['a', 'b'], vision: { mode: 'auto' }, note: 'n' },
          '@x/b': { threshold: 0.5 },
        },
        disabledPlugins: [],
        owners: [{ platform: 'webui', userId: '<owner-id>' }],
      },
      null,
      NOTES,
    );
    expect(text).toBe(
      [
        '# 本文件由宿主维护：键上方的整行注释按各项的说明生成。',
        '# 要留话请写在值的后面。',
        '',
        '# 日志等级：输出等级',
        'logLevel: info',
        '',
        '# 停机等待上限（秒）（留空用默认值 60）',
        'stopTimeoutSeconds: 30',
        '',
        '# 插件配置',
        'plugins:',
        '  "@x/a":',
        '    # 模型：用哪个模型',
        '    model: m1',
        '    # 端口：监听端口（必填）',
        '    port: 1',
        '    # 标签',
        '    tags:',
        '      - a',
        '      - b',
        '    # 识图',
        '    vision:',
        '      # 方式',
        '      mode: auto',
        '    # 备注',
        '    # 第二行',
        '    note: n',
        '',
        '  "@x/b":',
        '    # 开口阈值：留空用模型给的',
        '    threshold: 0.5',
        '',
        '# 停用的插件',
        'disabledPlugins: []',
        '',
        '# Owner',
        'owners:',
        '  - platform: webui',
        '    userId: <owner-id>',
        '',
      ].join('\n'),
    );
  });

  it('长的值不折行', () => {
    const long = Array.from({ length: 40 }, (_, i) => `word${i}`).join(' ');
    expect(renderConfigText({ k: long }, null, NO_NOTES)).toBe(`k: ${long}\n`);
  });

  it('没有文件头时第一个键顶格开始', () => {
    expect(renderConfigText({ logLevel: 'info', plugins: {} }, null, NO_NOTES)).toBe('logLevel: info\n\nplugins: {}\n');
  });
});

describe('文档里没有的键写成注释掉的键', () => {
  const value = {
    logLevel: 'info',
    plugins: { '@x/a': { model: 'm1', tags: [] }, '@x/b': {} },
    disabledPlugins: [],
  };
  const text = renderConfigText(value, null, NOTES);

  it('说明一行、键名一行，放在说明次序里下一个已有的键上方；后面没有已有的键就放在段末', () => {
    expect(text).toBe(
      [
        '# 本文件由宿主维护：键上方的整行注释按各项的说明生成。',
        '# 要留话请写在值的后面。',
        '',
        '# 日志等级：输出等级',
        'logLevel: info',
        '',
        '# 停机等待上限（秒）（留空用默认值 60）',
        '# stopTimeoutSeconds:',
        '',
        '# 插件配置',
        'plugins:',
        '  "@x/a":',
        '    # 模型：用哪个模型',
        '    model: m1',
        '    # 端口：监听端口（必填）',
        '    # port:',
        '    # 标签',
        '    tags: []',
        '    # 识图',
        '    # vision:',
        '    # 备注',
        '    # 第二行',
        '    # note:',
        '',
        '  "@x/b":',
        '    # 开口阈值：留空用模型给的',
        '    # threshold:',
        '',
        '# 停用的插件',
        'disabledPlugins: []',
        '',
      ].join('\n'),
    );
  });

  it('去掉键名那一行的 # 并填上值，读回来就多出这个键，别的不变', () => {
    const edited = text
      .replace('    # port:', '    port: 8080')
      .replace('# stopTimeoutSeconds:', 'stopTimeoutSeconds: 5');
    expect(parse(edited)).toEqual({
      logLevel: 'info',
      stopTimeoutSeconds: 5,
      plugins: { '@x/a': { model: 'm1', port: 8080, tags: [] }, '@x/b': null },
      disabledPlugins: [],
    });
  });

  it('空的插件段写成空值，注释掉的键缩进写在它下面：去掉 # 读回来是映射', () => {
    expect(parse(text).plugins['@x/b']).toBeNull();
    expect(parse(text.replace('    # threshold:', '    threshold: 0.5')).plugins['@x/b']).toEqual({ threshold: 0.5 });
  });

  it('空的插件段没有可写的注释掉的键时照写成 {}', () => {
    expect(renderConfigText({ plugins: { '@x/none': {} } }, null, NOTES)).toContain('  "@x/none": {}\n');
  });

  it('插件段以外的空映射照写成 {}，不在它下面写注释掉的子键', () => {
    const out = renderConfigText({ plugins: { '@x/a': { model: 'm1', vision: {} } } }, null, NOTES);
    expect(out).toContain('    # 识图\n    vision: {}\n');
    expect(out).not.toContain('# mode:');
  });

  it('没标「没有时写成注释」的键不在时什么都不写', () => {
    expect(renderConfigText({ logLevel: 'info', plugins: {} }, null, NOTES)).not.toContain('Owner');
  });

  it('键之间空一行的映射里，注释掉的键与下一个键之间也空一行，下一个键自己没有说明时也一样', () => {
    const notes: ConfigNotes = {
      header: [],
      keys: [
        { key: 'a', lines: ['甲'], commentWhenAbsent: true },
        { key: 'b', lines: [] },
      ],
    };
    expect(renderConfigText({ b: 1 }, null, notes)).toBe('# 甲\n# a:\n\nb: 1\n');
  });

  it('键名要引号的，注释掉的那一行也带引号', () => {
    const notes: ConfigNotes = { header: [], keys: [{ key: 'a: b', lines: ['说明'], commentWhenAbsent: true }] };
    const out = renderConfigText({ z: 1 }, null, notes);
    expect(out).toBe('z: 1\n\n# 说明\n# "a: b":\n');
    expect(parse(out.replace('# "a: b":', '"a: b": 2'))).toEqual({ 'a: b': 2, z: 1 });
  });
});

describe('上一份文本里用户的行尾注释', () => {
  const previous = [
    '# 用户写在开头的话',
    'logLevel: info    # 行尾A',
    '# 用户写在键上方的话',
    'plugins:   # 行尾B',
    '  "@x/a":  # 行尾C',
    '    # 旧的说明',
    '    model: m1  # 行尾D',
    '    tags:',
    '      - a  # 行尾E',
    '      - b',
    '    flow: [1, 2]  # 行尾F',
    '    text: |  # 行尾G',
    '      l1',
    '      l2',
    '    quoted: "a # b"',
    '    empty:  # 行尾I',
    '    # 用户写在段末的话',
    '  "@x/none": {}  #行尾J',
    'disabledPlugins: []  # 行尾K',
    'owners:',
    '  - platform: webui  # 行尾L',
    '    userId: "1"',
    '',
  ].join('\n');
  const value = parse(previous);
  const text = renderConfigText(value, previous, NOTES);

  it('留在原来的键上：标量后面、键行行尾、序列项、流式集合、块标量头上、空值与空集合后面的都算；# 前的多个空格写成一个', () => {
    expect(text).toContain('logLevel: info # 行尾A\n');
    expect(text).toContain('plugins: # 行尾B\n');
    expect(text).toContain('  "@x/a": # 行尾C\n');
    expect(text).toContain('    model: m1 # 行尾D\n');
    expect(text).toContain('      - a # 行尾E\n');
    // 流式序列按块序列重写，注释跟着键
    expect(text).toContain('    flow: # 行尾F\n      - 1\n      - 2\n');
    expect(text).toContain('    text: | # 行尾G\n      l1\n      l2\n');
    expect(text).toContain('    empty: # 行尾I\n');
    expect(text).toContain('  "@x/none": {} #行尾J\n');
    expect(text).toContain('disabledPlugins: [] # 行尾K\n');
    expect(text).toContain('  - platform: webui # 行尾L\n');
  });

  it('键那一行与值那一行都有行尾注释时留键那一行的', () => {
    const prev = 'k:  # 甲\n  v  # 乙\n';
    expect(renderConfigText({ k: 'v' }, prev, NO_NOTES)).toBe('k: v # 甲\n');
  });

  it('空的插件段只有一行注释掉的键、段名后面又有行尾注释：各在各的行上', () => {
    const notes: ConfigNotes = {
      header: [],
      keys: [
        {
          key: 'plugins',
          lines: [],
          sections: true,
          children: [{ key: '@x/s', lines: [], children: [{ key: 'k', lines: [], commentWhenAbsent: true }] }],
        },
      ],
    };
    const prev = 'plugins:\n  "@x/s":  # 甲\n';
    const out = renderConfigText({ plugins: { '@x/s': {} } }, prev, notes);
    expect(out).toBe('plugins:\n  "@x/s": # 甲\n    # k:\n');
    expect(renderConfigText({ plugins: { '@x/s': {} } }, out, notes)).toBe(out);
  });

  it('看着像数字的键照字面认：不加引号写的键，次序与行尾注释都留着', () => {
    const prev = 'prices:\n  4.10: 1 # 甲\n  007: 2 # 乙\n  ~: 3 # 丙\n';
    expect(renderConfigText({ prices: { '~': 3, '007': 2, '4.10': 1 } }, prev, NO_NOTES)).toBe(
      'prices:\n  "4.10": 1 # 甲\n  "007": 2 # 乙\n  "~": 3 # 丙\n',
    );
  });

  it('引号里的 # 不当注释', () => {
    expect(text).toContain('    quoted: "a # b"\n');
  });

  it('两行配置之间的整行注释不留：文件开头、键上方、段末用户写的，与旧的说明，都换成现在的说明', () => {
    for (const gone of ['用户写在开头的话', '用户写在键上方的话', '旧的说明', '用户写在段末的话']) {
      expect(text).not.toContain(gone);
    }
    expect(text).toContain('    # 模型：用哪个模型\n    model: m1 # 行尾D\n');
  });

  it('值不变：读回来与交来的文档相同', () => {
    expect(parse(text)).toEqual(value);
  });

  it('没有说明的键与段：值与行尾注释保留，上方不写说明', () => {
    const prev = ['unknownTop: 1  # 甲', 'plugins:', '  "@gone/x":  # 乙', '    # 旧说明', '    k: v  # 丙', ''].join(
      '\n',
    );
    expect(renderConfigText(parse(prev), prev, NOTES)).toBe(
      [
        '# 本文件由宿主维护：键上方的整行注释按各项的说明生成。',
        '# 要留话请写在值的后面。',
        '',
        'unknownTop: 1 # 甲',
        '',
        '# 日志等级：输出等级',
        '# logLevel:',
        '',
        '# 停机等待上限（秒）（留空用默认值 60）',
        '# stopTimeoutSeconds:',
        '',
        '# 插件配置',
        'plugins:',
        '  "@gone/x": # 乙',
        '    k: v # 丙',
        '',
      ].join('\n'),
    );
  });
});

describe('键的次序', () => {
  const notes: ConfigNotes = {
    header: [],
    keys: ['a', 'b', 'c', 'd'].map((key): KeyNote => ({ key, lines: [] })),
  };

  it('文件里已有的键保持文件里的次序', () => {
    const prev = 'd: 1\nx: 1\na: 1\n';
    expect(Object.keys(parse(renderConfigText({ a: 1, x: 1, d: 1 }, prev, notes)))).toEqual(['d', 'x', 'a']);
  });

  it('文件里没有的键插在说明次序里它前面最近的那个已有键之后；前面没有已有的键就放最前；没有说明的新键放最后', () => {
    const prev = 'c: 1\nx: 1\nb: 1\n';
    const out = renderConfigText({ y: 1, d: 1, c: 1, b: 1, a: 1, x: 1 }, prev, notes);
    expect(Object.keys(parse(out))).toEqual(['a', 'c', 'd', 'x', 'b', 'y']);
  });

  it('没有上一份时按说明的次序，没有说明的键按文档里的次序排在后面', () => {
    const out = renderConfigText({ y: 1, d: 1, x: 1, a: 1 }, null, notes);
    expect(Object.keys(parse(out))).toEqual(['a', 'd', 'y', 'x']);
  });

  it('键是空串：照样留在原位，行尾注释留着', () => {
    const prev = 'm:\n  "": a  # 甲\n  z: 0\n';
    expect(renderConfigText({ m: { '': 'a', z: 0 } }, prev, NO_NOTES)).toBe('m:\n  "": a # 甲\n  z: 0\n');
  });

  it('文件里写成数字的键认得出，照样留在原位', () => {
    const prev = 'm:\n  20: b  # 乙\n  3: a\n';
    const out = renderConfigText({ m: { '3': 'a', '20': 'b' } }, prev, NO_NOTES);
    expect(out).toBe('m:\n  "20": b # 乙\n  "3": a\n');
  });
});

describe('序列元素的行尾注释按元素的值认', () => {
  const prev = [
    'owners:',
    '  - a  # 甲',
    '  - b  # 乙',
    '  - b  # 丙',
    '  - platform: p  # 丁',
    '    userId: u',
    '',
  ].join('\n');

  it('删掉前面的元素后，后面元素的行尾注释还在原元素上', () => {
    expect(renderConfigText({ owners: ['b', 'b', { platform: 'p', userId: 'u' }] }, prev, NO_NOTES)).toBe(
      ['owners:', '  - b # 乙', '  - b # 丙', '  - platform: p # 丁', '    userId: u', ''].join('\n'),
    );
  });

  it('映射元素按内容认，键的先后不同也算同一个', () => {
    expect(renderConfigText({ owners: [{ userId: 'u', platform: 'p' }] }, prev, NO_NOTES)).toBe(
      ['owners:', '  - platform: p # 丁', '    userId: u', ''].join('\n'),
    );
  });

  it('元素的值变了，它里面的行尾注释不留', () => {
    expect(renderConfigText({ owners: ['c', { platform: 'p', userId: 'other' }] }, prev, NO_NOTES)).toBe(
      ['owners:', '  - c', '  - platform: p', '    userId: other', ''].join('\n'),
    );
  });

  it('两个序列里有同值的元素：各自的行尾注释留在各自的序列里', () => {
    const two = ['admins:', '  - a  # 管理', 'owners:', '  - a  # 主人', ''].join('\n');
    expect(renderConfigText({ admins: ['a'], owners: ['a'] }, two, NO_NOTES)).toBe(
      ['admins:', '  - a # 管理', '', 'owners:', '  - a # 主人', ''].join('\n'),
    );
  });
});

// ---- 随机比对 ----
//
// 两条性质，各自对着随机的文档、说明与上一份文本：
// 1. 值不变：读回来的值与原先的写法（整份 stringify）读回来的相同，只有两处约定的不同：键的次序；空的插件段可能读成空值
//    （宿主读入时空值与空映射同义）。
// 2. 写两遍不变：拿这次写出的文本当上一份再写，文本一字不差。

type Rng = () => number;
const pick = <T>(rng: Rng, items: readonly T[]): T => items[Math.floor(rng() * items.length)];

const KEYS = ['a', 'b', 'c', 'model', 'key with space', '@x/y', '10', '2', 'true', 'null', '', 'a: b', '#h', '中文'];
const STRINGS = [
  '',
  'x',
  'a # b',
  '#lead',
  'multi\nline',
  'tail\n',
  ' padded ',
  'true',
  '12',
  '~',
  'a: b',
  '"q"',
  "it's",
  '中文 值',
  '- dash',
];

function randomValue(rng: Rng, depth: number): unknown {
  const roll = rng();
  if (depth > 0 && roll < 0.3) return randomRecord(rng, depth - 1);
  if (depth > 0 && roll < 0.45) return Array.from({ length: Math.floor(rng() * 4) }, () => randomValue(rng, depth - 1));
  if (roll < 0.6) return pick(rng, STRINGS);
  if (roll < 0.75) return Math.floor(rng() * 200) - 100;
  if (roll < 0.8) return rng() * 10;
  if (roll < 0.88) return rng() < 0.5;
  if (roll < 0.95) return null;
  return undefined;
}

function randomRecord(rng: Rng, depth: number): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const count = Math.floor(rng() * 5);
  for (let i = 0; i < count; i++) out[pick(rng, KEYS)] = randomValue(rng, depth);
  return out;
}

/** 说明：文档里一部分键有说明，再混进几个文档里没有的键；映射随机标成分段 */
function randomNotes(rng: Rng, record: Record<string, unknown>, depth: number): KeyNote[] {
  const notes: KeyNote[] = [];
  for (const key of new Set([...Object.keys(record), ...KEYS.filter(() => rng() < 0.2)])) {
    if (rng() < 0.3) continue;
    const value = record[key];
    const nested = value !== null && typeof value === 'object' && !Array.isArray(value);
    notes.push({
      key,
      lines: Array.from({ length: Math.floor(rng() * 3) }, () => pick(rng, ['说明', 'label: text', '# 带井号', ''])),
      commentWhenAbsent: rng() < 0.6,
      sections: rng() < 0.3,
      children:
        depth > 0 && (nested || rng() < 0.2)
          ? randomNotes(rng, nested ? (value as Record<string, unknown>) : {}, depth - 1)
          : undefined,
    });
  }
  // 说明的次序与文档的次序无关
  return notes.sort(() => rng() - 0.5);
}

/** 上一份文本：另一份随机文档写出来的样子，每行行尾随机挂上用户的注释 */
function randomPrevious(rng: Rng, base: Record<string, unknown>): string | null {
  if (rng() < 0.15) return null;
  const mixed = { ...randomRecord(rng, 3), ...(rng() < 0.7 ? base : {}) };
  const ordered = Object.fromEntries(Object.entries(mixed).sort(() => rng() - 0.5));
  return stringify(ordered, { lineWidth: 0 })
    .split('\n')
    .map(line => {
      // 块标量的正文与续行不挂：挂上去就成了值的一部分
      if (line === '' || !/^\s*(- )*("[^"]*"|[^\s"'#|>-][^:"']*):( [^|>"'].*)?$|^\s*- [^|>"'][^:]*$/.test(line))
        return line;
      return rng() < 0.4
        ? `${line}${pick(rng, ['  ', ' ', '\t'])}#${pick(rng, [' 话', '话', ' a # b', ' "引号"', ' 尾空格 '])}`
        : line;
    })
    .join('\n');
}

/** 标成分段的映射里，值是空值的子键与空映射同义：两边都换成空映射再比。`sections` 说的是 value 这个映射自己 */
function sectionsAsMaps(value: unknown, notes: readonly KeyNote[] | undefined, sections: boolean): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(v => sectionsAsMaps(v, undefined, false));
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => {
      const note = notes?.find(n => n.key === k);
      return [k, v === null && sections ? {} : sectionsAsMaps(v, note?.children, note?.sections === true)];
    }),
  );
}

describe('随机比对', () => {
  it('值与原先整份写出的相同；拿写出的文本当上一份再写一遍，文本不变', () => {
    for (let seed = 1; seed <= 400; seed++) {
      const rng = mulberry32(seed);
      const value = randomRecord(rng, 4);
      const notes: ConfigNotes = {
        header: rng() < 0.5 ? ['头', '第二行'] : [],
        keys: randomNotes(rng, value, 3),
      };
      const previous = randomPrevious(rng, value);
      const text = renderConfigText(value, previous, notes);
      const label = `seed ${seed}`;
      expect(sectionsAsMaps(parse(text), notes.keys, false), label).toEqual(
        sectionsAsMaps(parse(stringify(value, { lineWidth: 0 })), notes.keys, false),
      );
      expect(renderConfigText(value, text, notes), label).toBe(text);
    }
  });
});
