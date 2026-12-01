/**
 * 交给合并转发展开器的存附件函数（expandForwards 的 store），给展开时不存转发里媒体的用例（没有媒体识别或进程服务）：
 * 被调到说明用例搭错了，抛错
 */
export async function noForwardMedia(): Promise<string> {
  throw new Error('这个用例不存转发里的媒体');
}
