/**
 * @aalis/util-text-normalize
 *
 * 对话内容净化工具集：剥掉漏进正文的协议标记，截断与规整文本时不留孤代理。纯函数、无副作用，可在 agent 端、webui 端、
 * 其它前端复用。
 *
 * 与 `@aalis/util-json-repair` 的边界：util-json-repair 处理被要求输出 JSON 的 LLM 响应的解析问题（结构化数据通道，调用者主动
 * 调用），这里处理自然语言对话的正文。
 */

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

/** str 的末尾至多 max 个字（UTF-16 码元）：开头正好落在一个代理对中间时整字符丢弃，同 {@link truncateChars} */
export function tailChars(str: string, max: number): string {
  if (str.length <= max) return str;
  const start = str.length - max;
  const code = str.charCodeAt(start);
  return str.slice(code >= 0xdc00 && code <= 0xdfff ? start + 1 : start);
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
