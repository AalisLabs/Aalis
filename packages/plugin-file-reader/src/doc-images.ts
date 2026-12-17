// ============================================================
// doc-images.ts — 文档内嵌图片识别的纯编排逻辑
//
// 调用方在提取图片时限制张数，这里只负责识别和汇总。
// 识别函数（describe）由调用方注入，一般是 media 服务的 describeImage。
// ============================================================

interface RecognizeOptions {
  /** 整体时间预算（毫秒），不给时 30 秒；到时在飞的识别随之中止，返回已得到的描述 */
  timeoutMs?: number;
  /** 调用方的中止信号（可选）：断开时在飞的识别随之中止，返回已得到的描述 */
  signal?: AbortSignal;
}

/**
 * 最多同时识别三张图片，支持整体超时与调用方的中止信号。
 * 保持原顺序、丢弃空描述、单张失败不影响整体（best-effort，绝不抛错）。
 * 时限与调用方的信号合成一个交给每次识别：断开后在飞的识别随之中止（按单张失败跳过），也不再开始新的识别。
 * @param targets data URI 或图片 URL 列表
 * @param describe 注入的识别函数（失败可抛错或返回空串；收到的信号断开时应中止并抛错）
 */
export async function recognizeImages(
  targets: string[],
  describe: (uri: string, signal: AbortSignal) => Promise<string>,
  { timeoutMs = 30_000, signal: caller }: RecognizeOptions = {},
): Promise<string[]> {
  // 按原始下标写入，最终 filter 掉空位以保序
  const slots: Array<string | undefined> = new Array(targets.length);
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = caller ? AbortSignal.any([deadline, caller]) : deadline;

  let next = 0;
  const worker = async (): Promise<void> => {
    while (!signal.aborted) {
      const i = next++;
      if (i >= targets.length) return;
      try {
        slots[i] = (await describe(targets[i], signal)).trim();
      } catch {
        // 单张识别失败：跳过，不影响其余
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(3, targets.length) }, () => worker()));
  return slots.filter((d): d is string => !!d);
}

/** 把图片描述格式化为追加到正文末尾的小节；无描述返回空串。 */
export function formatImageSection(descriptions: string[]): string {
  if (descriptions.length === 0) return '';
  const lines = descriptions.map((d, i) => `[图片${i + 1}: ${d}]`).join('\n');
  return `\n\n--- 文档内图片 (${descriptions.length}) ---\n${lines}`;
}
