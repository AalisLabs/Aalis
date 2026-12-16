import { describe, expect, it } from 'vitest';
import type { MemoryService } from '../../packages/api-memory/src/index.js';
import type { Logger } from '../../packages/core/src/index.js';
import { buildIncomingImageContext } from '../../packages/plugin-media/src/context.js';
import type { IncomingMessage, Message } from '../../packages/schema-message/src/index.js';

// 识图带的「最近前文」：这一条一到就记进了聊天记录，识别时它与之后到的话已在历史里，前文截到它之前

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => silent };

const said = (content: Message['content'], timestamp: number, role: Message['role'] = 'user'): Message => ({
  role,
  content,
  timestamp,
});

/** 读最近 limit 条，按时间升序（与真实后端一致） */
function memoryOf(history: Message[]) {
  const recent = async (_sessionId: string, limit = Infinity) => history.slice(-limit);
  return { getHistory: recent, getFullHistory: recent } as unknown as MemoryService;
}

describe('识图的最近前文', () => {
  it('最近前文只取当前消息之前的对话，合并空白并保留正文为空的消息', async () => {
    const memory = memoryOf([
      said('<一>', 1000),
      said('  二\n  正文  ', 2000, 'assistant'),
      said('[notice/poke] 丙 戳了戳 Aalis', 3000, 'notice'),
      said(null, 4000),
      said('<四>', 5000),
      said('<这一条>', 6000),
      said('<之后一>', 7000),
      said('<之后二>', 8000),
    ]);
    const message: IncomingMessage = {
      sessionId: 'onebot:10000:group:1',
      platform: 'onebot',
      content: '<这一条>',
      recordedAt: 6000,
    };
    const text = await buildIncomingImageContext(
      { memory: { present: true, use: memory } as never, logger: silent },
      message,
      4,
    );
    const context = text.slice(text.indexOf('最近前文:\n') + '最近前文:\n'.length).split('\n');
    expect(context).toEqual(['user: <一>', 'assistant: 二 正文', 'user: ', 'user: <四>']);
  });

  it('太长的消息截断时不把一个表情切成半个', async () => {
    const text = await buildIncomingImageContext(
      { memory: { present: false } as never, logger: silent },
      { sessionId: 's', platform: 'p', content: `${'字'.repeat(499)}😀尾` },
      0,
    );
    expect(text).toBe(`当前消息: ${'字'.repeat(499)}...`);
  });
});
