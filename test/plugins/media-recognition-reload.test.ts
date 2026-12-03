import { describe, expect, it, vi } from 'vitest';
import type { MediaProcessor } from '../../packages/api-media/src/index.js';
import type { LifecycleCap, Logger } from '../../packages/core/src/index.js';
import type { MediaConfigResolved } from '../../packages/plugin-media/src/service.js';
import { MediaServiceImpl } from '../../packages/plugin-media/src/service.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { emptyMediaCaps, fixedRef } from '../fixtures/service-ref.js';

// ════════════════════════════════════════════════════════════
// 一条消息的识别按服务实例记：改配置或重载换了实例时，旧实例停用中止了的在途识别不算这条消息的结果，新实例拿同一条消息再处理时
// 重新识别、把描述写回。同一个实例里，原对象与它的展开拷贝照旧共用一次识别。
// ════════════════════════════════════════════════════════════

const silent = { info: () => {}, debug: () => {}, warn: () => {}, error: () => {} } as unknown as Logger;

const cfg = {
  recognitionTimeoutMs: 60_000,
  vision: { recognizeOnArrival: true, delivery: 'auto', maxTokens: 300, think: false, prompt: '' },
  audio: { mode: 'disabled', prefer: '', language: '' },
  video: { mode: 'disabled' },
  animatedImage: { maxFrames: 4 },
  contextHistory: { enabled: false, maxMessages: 0 },
  senderContext: { enabled: false, profileMaxChars: 0 },
} as unknown as MediaConfigResolved;

/** 一个服务实例：stop 是它的停用信号；describe 是它的识图替身 */
function instance(describe: NonNullable<MediaProcessor['describe']>) {
  const stop = new AbortController();
  const svc = new MediaServiceImpl(
    { ...emptyMediaCaps(silent), lifecycle: fixedRef({ signal: stop.signal } as LifecycleCap) },
    cfg,
  );
  svc.registerProcessor({ name: 'fake-vision', capabilities: ['vision'], describe } as MediaProcessor);
  return { svc, stop };
}

/** 带一张图的一句话。各用例用不同的图：识别出的描述按图缓存，同一张图第二次不再调识别模型 */
const say = (name: string): IncomingMessage => {
  const ref = `data:/images/webui-local-1/${name}.jpg`;
  return {
    sessionId: 'webui:local-1',
    platform: 'webui',
    userId: 'owner',
    content: `看看 [图片 | ref:${ref}]`,
    attachments: [{ kind: 'image', data: ref }],
  };
};

describe('识别按服务实例记', () => {
  it('旧实例停用中止了在途识别：新实例处理同一条消息时重新识别，描述写回', async () => {
    const msg = say('reload');
    let oldCalls = 0;
    // 识别模型照常理会中止信号：停用时随之停下
    const old = instance(
      input =>
        new Promise((_, reject) => {
          oldCalls++;
          input.signal?.addEventListener('abort', () => reject(input.signal?.reason));
        }),
    );
    const first = old.svc.processMessage(msg);
    await vi.waitFor(() => expect(oldCalls).toBe(1));
    old.stop.abort();
    await first.catch(() => {});

    let newCalls = 0;
    const next = instance(async () => {
      newCalls++;
      return { descriptions: ['一只橘猫'] };
    });
    await next.svc.processMessage(msg);
    expect(newCalls).toBe(1);
    expect(msg._attachmentDescriptions?.[0]).toContain('一只橘猫');
  });

  it('同一个实例里，原对象与展开拷贝共用一次识别', async () => {
    const msg = say('copy');
    let calls = 0;
    const { svc } = instance(async () => {
      calls++;
      return { descriptions: ['一只橘猫'] };
    });
    await svc.processMessage(msg);
    const copy = { ...msg, _attachmentDescriptions: undefined };
    await svc.processMessage(copy);
    expect(calls).toBe(1);
    expect(copy._attachmentDescriptions?.[0]).toContain('一只橘猫');
  });
});
