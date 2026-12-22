/**
 * @aalis/util-text-normalize
 *
 * 对话内容净化工具集：处理 LLM 输出的自然语言 Markdown 中常见错误，
 * 让下游渲染器（remark-gfm / KaTeX 等）能正确解析。
 *
 * 设计原则：
 * - 纯函数、无副作用；可在 agent 端、webui 端、其它前端复用
 * - 只修复**明确错误**的格式问题；不做风格改写
 * - 跳过围栏代码块以避免误改示例代码
 *
 * 谁用：fixGfmTables 给渲染端用（只改显示，存下的原文不动）；stripLeakedSpecialTokens 给拿到完整回复的一方用。
 *
 * 与 `@aalis/util-json-repair` 的边界：
 * - util-json-repair：处理"被 prompt 要求输出 JSON 的 LLM 响应"的解析问题
 *   （结构化数据通道，调用者主动调用）
 * - util-text-normalize：处理"自然语言对话 content"的渲染与协议残渣问题
 */

/**
 * 统计 GFM 表格行的列数（兼容有无首尾竖线两种写法），与渲染器同一个数法：转义的竖线不分格，行内代码里没转义的照样分格。
 *
 * 示例：
 * - `| a | b | c |`  → 3
 * - `a | b | c`      → 3
 * - `|:--|:--|`      → 2
 * - `| a \| b | c |` → 2
 */
function countGfmCols(line: string): number {
  // 转义的（`\|` 与 `\\`）换成一个普通字再数
  const t = line.replace(/\\[\\|]/g, 'x').trim();
  const parts = t.split('|');
  const start = parts[0].trim() === '' ? 1 : 0;
  const end = parts[parts.length - 1].trim() === '' ? parts.length - 1 : parts.length;
  return Math.max(0, end - start);
}

/**
 * 将分隔行的列数规范为 targetCols：多裁少补，保留原始对齐符号（`:--`、`--:`、`:--:`）。
 */
function normalizeSepRow(sepLine: string, targetCols: number): string {
  const t = sepLine.trim();
  const lead = t.startsWith('|') ? '|' : '';
  const trail = t.endsWith('|') ? '|' : '';
  const inner = t.slice(lead.length, trail ? t.length - 1 : undefined);
  // 只保留合法对齐符号；过滤掉空段（例如末尾多余的 `|` 造成的空 cell）
  const cells = inner
    .split('|')
    .map(c => c.trim())
    .filter(c => /^:?-+:?$/.test(c));
  while (cells.length < targetCols) cells.push('---');
  cells.length = targetCols;
  return lead + cells.join('|') + trail;
}

/**
 * 判断某行是否符合 GFM 表格的"分隔行"特征
 * （仅由 `|`, `-`, `:`, 空白 组成，且至少含一个 `-`；`|` 与 `:` 一个也没有的是分隔线或标题的下划线）。
 */
function isSeparatorRow(line: string): boolean {
  return /^(?=.*[|:])\|?[ \t]*:?-+:?[ \t]*(\|[ \t]*:?-+:?[ \t]*)*\|?\s*$/.test(line);
}

/** 去掉行首的缩进与列表标记：围栏的开头与表头可以写在列表标记那一行 */
const unlisted = (line: string) => line.replace(/^(?:[ \t]|[-*+][ \t]|\d+[.)][ \t])*/, '');

/** 围栏的开头；反引号围栏的那一行后面不能再有反引号，否则是行内代码 */
const FENCE_OPEN = /^(`{3,}(?=[^`]*$)|~{3,})/;
const FENCE_CLOSE = /^[ \t]*(`{3,}|~{3,})\s*$/;

/**
 * 修复 GFM 表格分隔行与表头列数不一致的问题。
 *
 * 背景：`micromark-extension-gfm-table` v2 严格要求表头列数 === 分隔行列数，
 * 否则整个表格退化为纯文本（用户在 UI 上看到的就是裸露的 `|...|...|` 字符串）。
 *
 * 典型 LLM 错误：
 * ```
 * | A | B |          ← 2 列
 * |:--|:--|:--|      ← 3 列（多打了一个 |）
 * | x | y |
 * ```
 *
 * 修复后：
 * ```
 * | A | B |
 * |:--|:--|
 * | x | y |
 * ```
 *
 * 实现要点：
 * - 跳过围栏代码块：收尾要与开头同种字符、不短于它，还没闭合的到文末
 * - 仅当上一行包含 `|` 时才认为是表头；表身里长得像分隔行的一行（用 `-` 占位的）不是分隔行，表身到没有 `|` 的一行为止
 * - 列数双向修复：分隔行多 → 截断；少 → 补 `---`；行内代码与 `$$` 公式里没转义的竖线算不算列线，两种数法有一种对得上就不动
 */
export function fixGfmTables(content: string): string {
  const lines = content.split('\n');
  /** 所在围栏的开头那一串字符，不在围栏里时为空 */
  let fence = '';
  let inTable = false;
  return lines
    .map((line, i) => {
      if (fence) {
        if (FENCE_CLOSE.exec(line)?.[1].startsWith(fence)) fence = '';
        return line;
      }
      fence = FENCE_OPEN.exec(unlisted(line))?.[1] ?? '';
      if (!inTable && isSeparatorRow(line) && lines[i - 1]?.includes('|')) {
        inTable = true;
        const header = unlisted(lines[i - 1]);
        const cols = countGfmCols(header);
        // 不把行内代码与 $$ 公式里的竖线算作列线时对得上的也不动：错在那根竖线没转义，照渲染器的数法补列会让表身错位
        const fits = [cols, countGfmCols(header.replace(/`[^`]*`|\$\$.+?\$\$/g, 'x'))].includes(countGfmCols(line));
        return cols === 0 || fits ? line : normalizeSepRow(line, cols);
      }
      inTable &&= line.includes('|');
      return line;
    })
    .join('\n');
}

/**
 * 剥离 LLM 输出 `content` 字段中泄漏的"特殊 token 标记"残渣。
 *
 * 适用范围（通用）：任何使用 `<...特殊字符...keyword...特殊字符...>` 形式
 * special token 表达内部协议、且服务端解析器偶发匹配失败导致裸标记落到
 * content 的场景。当前已知典型 case 是 DeepSeek 的 DSML：
 *
 * ## DSML 背景
 * DeepSeek V3.2/V4 系列使用内部 DSML (DeepSeek Markup Language) 协议表达
 * tool_calls，标记形如：
 * ```
 * <｜DSML｜tool_calls><｜DSML｜invoke name="X">
 *   <｜DSML｜parameter name="Y" string="true">VALUE</｜DSML｜parameter>
 * </｜DSML｜invoke></｜DSML｜tool_calls>
 * ```
 * （`｜` 为 U+FF5C 全角竖线）
 *
 * 已知 bug：模型会输出**畸形变体**（多一对竖线，如 `<｜｜DSML｜｜...>`），
 * 服务端按 `｜DSML｜` 严格匹配的 tool_call_parser 失败，整段以裸文本形式
 * 留在 `content` 里。参见：
 * - https://huggingface.co/deepseek-ai/DeepSeek-V3.2/discussions/29
 * - https://forums.developer.nvidia.com/t/367901
 *
 * ## 本函数策略
 * 作为最后一道防线：
 * - 优先剥离整段 `<...DSML...>...</...DSML...>`
 * - 兜底剥离零散残留的 `<...DSML...>` 单 token（跨 chunk 边界泄漏的碎片）
 * - 不尝试反解为 tool_calls（避免触发未授权副作用，且畸形变体解析风险大）
 *
 * 命名上不带厂商前缀（"Leaked Special Tokens"），意图是当未来其他模型出现
 * 同类问题时（例如 Qwen 漏 `<|im_xxx|>`、Llama 漏 `<|python_tag|>`），可以
 * 直接扩展本函数的 regex，而非新开 `stripQwenTokens` / `stripLlamaTokens`
 * 等并列函数造成上游调用方的认知碎片化。
 *
 * @returns 净化后的内容 + 是否发生过泄漏（供调用方告警/遥测）
 */
export function stripLeakedSpecialTokens(content: string): {
  sanitized: string;
  hadLeak: boolean;
} {
  if (!content) return { sanitized: content, hadLeak: false };
  // 廉价早出：三条规则都要求出现字面量 "DSML"——没有它不可能泄漏。这同时把「无 DSML 的
  // 病理输入(如海量竖线)」挡在正则外，杜绝灾难性回溯(ReDoS：没有早出时 5000 竖线即冻进程)。
  if (!content.includes('DSML')) return { sanitized: content, hadLeak: false };
  let sanitized = content;
  let hadLeak = false;
  // 线性正则：每个标签内仅**一个** `[^<>]*`，DSML 用零宽 lookahead 断言——**严禁**
  // `[^<>]*?[｜|]+[^<>]*` 这类同类字符多量词重叠，那会回溯爆炸。
  // 1) 整段成对 block：<...DSML...>...</...DSML...>（lazy 到最近闭合）
  const blockRe = /<(?=[^<>]*DSML)[｜|][^<>]*>[\s\S]*?<\/(?=[^<>]*DSML)[｜|][^<>]*>/g;
  if (blockRe.test(sanitized)) {
    hadLeak = true;
    sanitized = sanitized.replace(blockRe, '');
  }
  // 2) 残留单 token：开/闭标签碎片
  const tokenRe = /<\/?(?=[^<>]*DSML)[｜|][^<>]*>/g;
  if (tokenRe.test(sanitized)) {
    hadLeak = true;
    sanitized = sanitized.replace(tokenRe, '');
  }
  // 3) 极端兜底：未闭合的 DSML 起始片段（例如 `<｜｜DSML｜｜tool_calls`，缺末尾 `>`）
  const partialRe = /<\/?(?=[^<>]*DSML)[｜|][^<>]*/g;
  if (partialRe.test(sanitized)) {
    hadLeak = true;
    sanitized = sanitized.replace(partialRe, '');
  }
  return { sanitized: hadLeak ? sanitized.trim() : sanitized, hadLeak };
}

/**
 * 代理安全地按字符数截断字符串（可选追加 suffix）。
 *
 * 与 `str.slice(0, max)` 语义一致（max 为 UTF-16 码元数），唯一区别：若截断边界正好落在一个
 * 代理对（emoji / 生僻字，占两个码元）中间，回退一位、整字符丢弃 —— 保证结果绝不以孤代理结尾。
 *
 * 为什么要这个：孤代理经 `JSON.stringify` 会编成 `\ud83d`（半个代理对），被严格的 JSON 解析器
 * （如 DeepSeek 服务端）拒收，报 "unexpected end of hex escape"，导致整条 LLM 请求 400。任何会
 * 进入 LLM 上下文或落库后被再注入的内容截断，都应改用本函数而非裸 `.slice(0, N)`。
 *
 * 第三方无需强制使用：LLM 边界（prepareLLMMessages）另有 toWellFormed 兜底；本函数是"从源头不产生
 * 孤代理、且保留 emoji 完整"的便利选项。
 */
export function truncateChars(str: string, max: number, suffix = ''): string {
  if (max < 0 || str.length <= max) return str;
  let end = max;
  const lastKept = str.charCodeAt(end - 1);
  // 高代理 0xD800-0xDBFF：它是某个代理对的前半（或本身已是孤代理）——回退一位整体丢弃。
  if (lastKept >= 0xd800 && lastKept <= 0xdbff) end -= 1;
  return str.slice(0, end) + suffix;
}

// 匹配孤代理：高代理后不跟低代理，或低代理前不接高代理。
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/**
 * 把字符串规整为"良构 UTF-16"：任何孤代理替换为 U+FFFD（`�`）。等价于 ES2024 的
 * `String.prototype.toWellFormed()`，但不依赖 ES2024 lib（项目 target 为 ES2022）。
 *
 * 用途：LLM 请求边界的硬保证。孤代理经 `JSON.stringify` 会成 `\ud83d`（半个代理对），被严格 JSON
 * 解析器（如 DeepSeek 服务端）拒收致整条请求 400。对良构内容为 no-op（原样返回，不新建字符串），
 * 故不改变现有行为。
 */
export function toWellFormedText(str: string): string {
  // test 前重置 lastIndex（全局正则的 test 有状态）。
  LONE_SURROGATE.lastIndex = 0;
  return LONE_SURROGATE.test(str) ? str.replace(LONE_SURROGATE, '�') : str;
}
