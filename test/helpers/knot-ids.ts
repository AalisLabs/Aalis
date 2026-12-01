/** 互相等那条 warn 里方括号中的实例 id，排好序 */
export const knotIds = (line: string): string[] =>
  /^关闭先后：required 依赖互相等 \[([^\]]*)\]/.exec(line)![1].split(', ').sort();
