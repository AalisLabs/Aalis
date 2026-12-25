// ============================================================
// @aalis/util-yaml — 解析别人写的 YAML
//
// 技能的 SKILL.md、用户工具的 tool.yaml、子代理类型的文件头可能是别人写的：先按长短拦，再只收普通的键值，写坏的写明在哪。
// ============================================================

import { CST, Lexer, Parser, parseDocument } from 'yaml';

/**
 * 文件里交给 YAML 解析的一段至多多少个字符。解析的耗时随键数平方涨，又占着整个进程：200 KB 的要几十秒，这么长的至多零点几秒，一个目录
 * 里放了很多份时，每份之间让得出事件循环。项目里的文件可能是别人写的，解析之前先拦
 */
export const MAX_YAML_CHARS = 8192;
/** YAML 里一层套一层至多这么深：耗时随层数乘着涨 */
const MAX_DEPTH = 32;

/**
 * 解析别人写的 YAML（长短由调用方先按 {@link MAX_YAML_CHARS} 拦）；写坏的抛错。只收映射、列表与单个值，嵌套至多 {@link MAX_DEPTH} 层：
 * 引用叠着引用的，几百个字符展开就是几分钟。边分词边看，碰到不收的就停，不等整份读完
 */
export function parseYaml(text: string): unknown {
  const parser = new Parser();
  /** 隔着空格连写的 -、? 与 : 有几个。写在行内的列表与映射里时不算层，分词照样是一个套一个 */
  let row = 0;
  for (const token of new Lexer().lex(text)) {
    const type = CST.tokenType(token) ?? '';
    if (['anchor', 'alias', 'tag', 'directive-line'].includes(type))
      throw new Error('不收锚点、引用、标签与 % 指令：值以 &、*、!、% 开头的要用引号包起来');
    if (['seq-item-ind', 'explicit-key-ind', 'map-value-ind'].includes(type)) row++;
    else if (type !== 'space') row = 0;
    Array.from(parser.next(token));
    // 最外面的一层是文档本身
    if (row > MAX_DEPTH || parser.stack.length > MAX_DEPTH + 1) throw new Error(`嵌套超过 ${MAX_DEPTH} 层`);
  }
  // 拿映射当键的照收，不另发告警。报错的位置自己写，只写第一条的：yaml 写时（prettyErrors）把每一条所在的整行各整理一遍，一行里错误
  // 多、单独的回车也多时，8 千个字符要几十秒
  const doc = parseDocument(text, { logLevel: 'error', prettyErrors: false });
  const [error] = doc.errors;
  if (!error) return doc.toJS();
  // 引号、括号没收尾的报在全文末尾，算在最后一行有字的上
  const at = Math.min(error.pos[0], text.trimEnd().length);
  const before = text.slice(0, at).split('\n');
  const col = before[before.length - 1].length;
  const [line] = text.slice(at - Math.min(col, 40), at + 40).split('\n', 1);
  throw new Error(`${error.message} at line ${before.length}, column ${col + 1}: ${line.trimEnd()}`);
}

/**
 * 拆开带 frontmatter 的文本（如 SKILL.md）：第一行是 `---`、往下另有顶格一行 `---` 时，交回两行之间的原文、含分隔线的文件头与正文（去掉开头的
 * 空行）；没有 frontmatter、两行之间超过 {@link MAX_YAML_CHARS} 时为 undefined
 */
export function splitFrontmatter(text: string): { head: string; header: string; body: string } | undefined {
  const lines = text.split(/(?<=\n)/);
  if (lines[0].trim() !== '---') return undefined;
  const end = lines.findIndex((line, i) => i > 0 && line.trimEnd() === '---');
  if (end < 0) return undefined;
  const head = lines.slice(1, end).join('');
  if (head.length > MAX_YAML_CHARS) return undefined;
  return {
    head,
    header: lines[0] + head + lines[end].replace(/\n$/, ''),
    body: lines
      .slice(end + 1)
      .join('')
      .replace(/\r\n/g, '\n')
      .replace(/^\n+/, ''),
  };
}
