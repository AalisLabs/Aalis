// 通用 LLM JSON 输出的容错解析与提取，做三样修复：
// - 去掉代码围栏和前后文字：模型常把 JSON 包进 ```json 围栏，或在前后写推理与解释；
// - 转义字符串里的裸引号：模型会在字符串里直接写英文引号，严格 JSON 要转义；
// - 去掉尾逗号：模型照 JS 习惯在最后一项后面留逗号，严格 JSON 不收。
// 被输出上限截断的 JSON 不补结尾、照样解析失败：截断由模型插件报的结束原因（api-llm 的 finishReason）认。

/** 修复策略，依次尝试。每个策略接收当前文本，返回修复后的文本（不变可返回原值）。 */
type RepairStep = { name: string; apply: (s: string) => string };

const repairSteps: RepairStep[] = [
  {
    // 模型有时会在 JSON 字符串里直接写英文引号，例如：
    // "message": "他说"你好"然后走了"
    // 严格 JSON 需要把内部引号转义。这里用状态机判断：字符串中的引号只有在
    // 后续字符像 JSON 分隔符（: , } ] 或结尾）时才视为闭合，否则转义。
    name: '字符串内部裸引号转义',
    apply: escapeBareQuotesInStrings,
  },
  {
    // 模型照 JS 习惯在最后一项后面留逗号，严格 JSON 不收
    name: '移除尾部多余逗号',
    apply: stripTrailingCommasOutsideStrings,
  },
];

function nextNonWhitespace(s: string, start: number): string {
  for (let i = start; i < s.length; i++) {
    if (!/\s/.test(s[i])) return s[i];
  }
  return '';
}

function isJsonValueStart(c: string): boolean {
  return c === '"' || c === '{' || c === '[' || c === '-' || /[0-9tfn]/.test(c);
}

function isLikelyClosingQuote(s: string, quoteIndex: number): boolean {
  const next = nextNonWhitespace(s, quoteIndex + 1);
  if (next === '' || next === ':' || next === '}' || next === ']') return true;
  if (next !== ',') return false;

  const commaIndex = s.indexOf(',', quoteIndex + 1);
  if (commaIndex < 0) return false;
  const afterComma = nextNonWhitespace(s, commaIndex + 1);
  return isJsonValueStart(afterComma) || afterComma === '}' || afterComma === ']';
}

/**
 * 移除对象/数组尾部多余逗号（`,]` / `,}`），只在字符串外生效。
 * 无状态的全局 replace 会把字符串**内容**里的 `,]` / `,}` 一并删除，
 * 静默改写模型写的正文（落库后无人复核），故与其它两步同款走 inString 状态机。
 */
function stripTrailingCommasOutsideStrings(s: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  let changed = false;

  for (let i = 0; i < s.length; i++) {
    const c = s[i];

    if (escaped) {
      out += c;
      escaped = false;
      continue;
    }
    if (c === '\\') {
      out += c;
      if (inString) escaped = true;
      continue;
    }
    if (c === '"') {
      inString = !inString;
      out += c;
      continue;
    }
    if (!inString && c === ',') {
      const next = nextNonWhitespace(s, i + 1);
      if (next === ']' || next === '}') {
        changed = true;
        continue; // 丢掉这个逗号，其后空白原样保留
      }
    }

    out += c;
  }

  return changed ? out : s;
}

function escapeBareQuotesInStrings(s: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  let changed = false;

  for (let i = 0; i < s.length; i++) {
    const c = s[i];

    if (escaped) {
      out += c;
      escaped = false;
      continue;
    }

    if (c === '\\') {
      out += c;
      if (inString) escaped = true;
      continue;
    }

    if (c === '"') {
      if (!inString) {
        inString = true;
        out += c;
        continue;
      }

      if (isLikelyClosingQuote(s, i)) {
        inString = false;
        out += c;
      } else {
        out += '\\"';
        changed = true;
      }
      continue;
    }

    out += c;
  }

  return changed ? out : s;
}

/** 找到第一个顶层 JSON 对象的结束位置；忽略字符串里的括号与转义。 */
function findBalancedJsonObjectEnd(s: string, start: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < s.length; i++) {
    const c = s[i];

    if (escaped) {
      escaped = false;
      continue;
    }
    if (c === '\\') {
      if (inString) escaped = true;
      continue;
    }
    if (c === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;

    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }

  return -1;
}

/**
 * 各个顶层 '{' 起的一段，依次给出；套在里面的不算。
 *
 * 配不平的一段（字符串里只有一个裸引号，或对象被截断）取到末尾、不再往下找：其后所有内容都算在这个未闭合的对象内部。它若只是
 * 正文里的孤立 '{'（如推理中写了半截代码），其后真正的 JSON 会随之被放弃（这是取舍）：往里找会把配平的内层误当成一份，丢掉外层
 * 已输出的全部字段
 */
function topLevelObjects(s: string): Array<{ text: string; balanced: boolean }> {
  const found: Array<{ text: string; balanced: boolean }> = [];
  for (let start = s.indexOf('{'); start >= 0; ) {
    const end = findBalancedJsonObjectEnd(s, start);
    if (end < 0) {
      found.push({ text: s.slice(start), balanced: false });
      break;
    }
    found.push({ text: s.slice(start, end + 1), balanced: true });
    start = s.indexOf('{', end + 1);
  }
  return found;
}

/**
 * 从模型原始输出里提取 JSON 子串。
 * - 去掉 ```json / ``` 围栏
 * - 在顶层对象里取**最后一个**配平且包含 ':' 的
 *   （有 ':' 才是真正的 key:value JSON 对象，数学集合符号如 {1,2,3} 不含 ':' 会被跳过）
 * - 模型通常先输出推理/自由文本，最后才输出 JSON payload，因此优先取最后一个候选
 * - 若无合格候选则取第一个顶层对象那一段：字符串里只有一个裸引号时配平会失败，这一段要交给裸引号转义；被截断的照样解析失败
 */
export function extractJsonCandidate(raw: string): string {
  const text = raw
    .trim()
    .replace(/^```(?:json)?\s*\n?/i, '')
    .replace(/\n?```\s*$/i, '')
    .trim();
  const objects = topLevelObjects(text);
  return (objects.findLast(o => o.balanced && o.text.includes(':')) ?? objects[0])?.text ?? text;
}

/**
 * 模型写了不止一个顶层 JSON 对象：一行一个，或写进一个数组。{@link extractJsonCandidate} 只取最后一个，前面的内容不会报出来；
 * 各项要合在一起才完整的（如信息提取），先问这一句，拆开的按没做成处理。
 *
 * 只数写了键的（`{` 之后是带引号的键），配不平的也数；正文里的 {1,2,3}、{名字: 事实} 与空对象不数
 */
export function hasSeveralJsonObjects(raw: string): boolean {
  return topLevelObjects(raw).filter(o => /^\{\s*"/.test(o.text) && o.text.includes(':')).length > 1;
}

export interface RepairResult {
  /** 解析得到的对象；解析全部失败时为 null。 */
  parsed: Record<string, unknown> | null;
  /** 命中的修复步骤名称（按顺序累积）。直接解析成功则为空数组。 */
  repairsApplied: string[];
}

/**
 * 容错解析 JSON 对象：先按原文 parse，失败则依次叠加修复策略再试。
 * 仅返回对象类型；数组/原始值或所有修复都失败时 parsed 为 null。
 */
export function tryParseJsonObject(jsonStr: string): RepairResult {
  const tryParse = (s: string): Record<string, unknown> | null => {
    try {
      const obj = JSON.parse(s);
      return obj && typeof obj === 'object' && !Array.isArray(obj) ? (obj as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  };

  let parsed = tryParse(jsonStr);
  if (parsed) return { parsed, repairsApplied: [] };

  let current = jsonStr;
  const applied: string[] = [];
  for (const step of repairSteps) {
    const next = step.apply(current);
    if (next === current) continue;
    current = next;
    applied.push(step.name);
    parsed = tryParse(current);
    if (parsed) return { parsed, repairsApplied: applied };
  }
  return { parsed: null, repairsApplied: applied };
}

/**
 * 一站式：从 LLM 原始输出中提取 + 容错解析 JSON 对象。
 * 等价于 `tryParseJsonObject(extractJsonCandidate(raw))`，便于调用方一行解决。
 */
export function parseLLMJsonObject(raw: string): RepairResult {
  return tryParseJsonObject(extractJsonCandidate(raw));
}
