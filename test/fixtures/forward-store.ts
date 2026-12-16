import type { ForwardConfig } from '../../packages/plugin-adapter-onebot/src/forward-expand.js';

export const summaryConfig: ForwardConfig = {
  enabled: true,
  maxDepth: 3,
  maxNodesPerLevel: 30,
  imageRecognitionConcurrency: 1,
  recognitionMaxItems: 0,
  summarize: true,
  summaryMaxChars: 600,
  summaryInputLimit: 0,
};

export const textNode = (nickname: string, text: string) => ({
  type: 'node',
  data: { nickname, user_id: '1', content: [{ type: 'text', data: { text } }] },
});

/**
 * 交给合并转发展开器的存附件函数（expandForwards 的 store），给展开时不存转发里媒体的用例（没有可下载的媒体或缺少进程服务）：
 * 被调到说明用例搭错了，抛错
 */
export async function noForwardMedia(): Promise<string> {
  throw new Error('这个用例不存转发里的媒体');
}
