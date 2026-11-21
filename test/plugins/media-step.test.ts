import type { Logger } from '@aalis/core';
import { describe, expect, it } from 'vitest';
import type { Events } from '../../packages/api-events/src/index.js';
import type { MediaProcessor } from '../../packages/api-media/src/index.js';
import { setMediaRuntime } from '../../packages/plugin-media/src/runtime.js';
import { type MediaConfigResolved, MediaServiceImpl } from '../../packages/plugin-media/src/service.js';
import type { TextRef } from '../../packages/schema-i18n/src/index.js';
import type { IncomingMessage, SessionStepMessage } from '../../packages/schema-message/src/index.js';
import { emptyMediaCaps, fixedRef } from '../fixtures/service-ref.js';
import { deferred } from '../helpers/deferred.js';

// 识别的进度（session:step）：真的要等识别模型时报开始，处理完报结束；不用等的不报

const logger = { info: () => {}, debug: () => {}, warn: () => {} } as unknown as Logger;

interface Options {
  recognizeOnArrival?: boolean;
  audio?: string;
  /** 识别模型在它落定前不返回 */
  gate?: Promise<void>;
  /** 识别模型抛错 */
  broken?: boolean;
  /** 语音没转写出字 */
  mute?: boolean;
  /** 没有能听语音的模型（不登记音频处理器） */
  deaf?: boolean;
  /** 没有能看图的模型（不登记看图处理器） */
  blind?: boolean;
  video?: string;
  /** 订阅方处理开始那次上报时，在它落定前不返回 */
  startGate?: Promise<void>;
  signal?: AbortSignal;
}

function makeSvc(over: Options = {}) {
  /** 上报的状态与识别调用，按发生的先后 */
  const log: string[] = [];
  const steps: SessionStepMessage[] = [];
  const bus = {
    emit: async (name: string, step: SessionStepMessage) => {
      if (name !== 'session:step') return;
      if (over.startGate && step.status === 'start') await over.startGate;
      steps.push(step);
      log.push(step.status);
    },
  } as unknown as Events;
  const cfg = {
    vision: {
      recognizeOnArrival: over.recognizeOnArrival ?? true,
      delivery: 'describe',
      maxTokens: 300,
      think: false,
      prompt: '',
    },
    audio: { mode: over.audio ?? 'enabled' },
    video: { mode: over.video ?? 'disabled' },
    animatedImage: { maxFrames: 4 },
    contextHistory: { enabled: false, maxMessages: 0 },
    senderContext: { enabled: false, profileMaxChars: 0 },
  } as unknown as MediaConfigResolved;
  const svc = new MediaServiceImpl(
    {
      ...emptyMediaCaps(logger),
      events: fixedRef(bus),
      ...(over.signal ? { lifecycle: fixedRef({ signal: over.signal } as never) } : {}),
    },
    cfg,
  );
  if (!over.blind)
    svc.registerProcessor({
      name: 'fake-vision',
      capabilities: ['vision'],
      describe: async () => {
        log.push('describe');
        await over.gate;
        if (over.broken) throw new Error('模型不在');
        return { descriptions: ['一只橘猫'] };
      },
    } as MediaProcessor);
  if (!over.deaf)
    svc.registerProcessor({
      name: 'fake-audio',
      capabilities: ['audio'],
      transcribe: async () => {
        log.push('transcribe');
        return { text: over.mute ? '' : '你好' };
      },
    } as MediaProcessor);
  return { svc, steps, log };
}

const SESSION = 'onebot:10000:group:20001';
const message = (attachments: IncomingMessage['attachments']) =>
  ({ content: '', sessionId: SESSION, platform: 'onebot', attachments }) as IncomingMessage;
const image = (name: string) => ({
  kind: 'image' as const,
  data: `data:/images/onebot_10000_group_20001/onebot/${name}.jpg`,
});
const voice = (name: string) => ({ kind: 'audio' as const, data: `https://example.invalid/voice/${name}.amr` });
const said = (step: SessionStepMessage) => (step.text as TextRef).source;

describe('识别的进度', () => {
  it('只有图、要等识别模型：识别之前报开始「正在识图」，处理完报结束「识图完成」，两次是同一步', async () => {
    const gate = deferred<void>();
    const { svc, steps, log } = makeSvc({ gate: gate.promise });
    const done = svc.processMessage(message([image('step-1')]));
    await expect.poll(() => log).toEqual(['start', 'describe']);
    expect(steps[0]).toMatchObject({ sessionId: SESSION, kind: 'media', status: 'start' });
    expect(said(steps[0])).toBe('正在识图');
    gate.resolve();
    await done;
    expect(log).toEqual(['start', 'describe', 'done']);
    expect(said(steps[1])).toBe('识图完成');
    expect(steps[1].stepId).toBe(steps[0].stepId);
  });

  it('一条消息里图和语音都要识别：只报一次开始、一次结束，写「正在识别附件」「附件识别完成」', async () => {
    const { svc, steps, log } = makeSvc();
    await svc.processMessage(message([image('step-2a'), image('step-2b'), voice('step-2')]));
    expect(log).toEqual(['start', 'describe', 'describe', 'transcribe', 'done']);
    expect(steps.map(said)).toEqual(['正在识别附件', '附件识别完成']);
  });

  it('不用等的不报：描述现成的、只留指针的、音频直通的、没有附件的、只有文件的', async () => {
    const { svc, log } = makeSvc();
    await svc.processMessage(message([image('step-3')]));
    log.length = 0;
    // 同一张图再来一次：描述现成
    await svc.processMessage(message([image('step-3')]));
    expect(log).toEqual([]);

    const pointer = makeSvc({ recognizeOnArrival: false });
    await pointer.svc.processMessage(message([image('step-4')]));
    expect(pointer.log).toEqual([]);

    const passthrough = makeSvc({ audio: 'passthrough' });
    await passthrough.svc.processMessage(message([voice('step-5')]));
    expect(passthrough.log).toEqual([]);

    await svc.processMessage(message([]));
    await svc.processMessage(message([{ kind: 'file', data: 'https://example.invalid/a.txt' }]));
    expect(log).toEqual([]);
  });

  it('没有能听语音的模型：语音不用等识别，不报；与要识别的图一起时按要等的写「正在识图」，结束不算没识别出来', async () => {
    const { svc, steps, log } = makeSvc({ deaf: true });
    await svc.processMessage(message([voice('step-12')]));
    expect(log).toEqual([]);
    await svc.processMessage(message([image('step-13'), voice('step-13')]));
    expect(log).toEqual(['start', 'describe', 'done']);
    expect(steps.map(said)).toEqual(['正在识图', '识图完成']);
  });

  it('只有一张要等、另一张描述现成：按要等的那些写（只有图就写「正在识图」）', async () => {
    const { svc, steps, log } = makeSvc();
    await svc.processMessage(message([image('step-6-known')]));
    log.length = 0;
    steps.length = 0;
    await svc.processMessage(message([image('step-6-known'), image('step-6-new')]));
    expect(log).toEqual(['start', 'describe', 'done']);
    expect(steps.map(said)).toEqual(['正在识图', '识图完成']);
  });

  it('同一条消息先后调两次（触发判定先调、输入阶段再调）：只报一次', async () => {
    const { svc, log } = makeSvc();
    const msg = message([image('step-7')]);
    await Promise.all([svc.processMessage(msg), svc.processMessage(msg)]);
    await svc.processMessage(msg);
    expect(log).toEqual(['start', 'describe', 'done']);
  });

  it.each([
    ['识别模型出错', { broken: true }, [image('step-8')]],
    ['语音没转写出字', { mute: true }, [voice('step-9')]],
    ['几个附件里有一个没识别出来', { mute: true }, [image('step-10'), voice('step-10')]],
  ] as const)('%s：结束报成出错，写「有附件没识别出来」', async (_name, over, attachments) => {
    const { svc, steps, log } = makeSvc(over);
    await svc.processMessage(message([...attachments]));
    expect(log.at(0)).toBe('start');
    expect(log.at(-1)).toBe('error');
    expect(said(steps.at(-1) as SessionStepMessage)).toBe('有附件没识别出来');
  });

  it('不用等的附件出错不算没识别出来：只留指针的图落盘失败、语音照常转写，结束报「附件识别完成」', async () => {
    setMediaRuntime({
      proc: {} as never,
      storage: {
        writeFile: async () => {
          throw new Error('磁盘满了');
        },
      } as never,
    });
    const { svc, steps, log } = makeSvc({ recognizeOnArrival: false });
    await svc.processMessage(
      message([{ kind: 'image', data: 'data:image/png;base64,iVBORw0KGgo=' }, voice('step-14')]),
    );
    expect(log).toEqual(['start', 'transcribe', 'done']);
    expect(steps.map(said)).toEqual(['正在识别附件', '附件识别完成']);
  });

  it('开始那次派发完才往下：订阅方处理开始慢时识别等它，结束在开始之后', async () => {
    const startGate = deferred<void>();
    const { svc, log } = makeSvc({ startGate: startGate.promise });
    const done = svc.processMessage(message([image('step-17')]));
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(log).toEqual([]);
    startGate.resolve();
    await done;
    expect(log).toEqual(['start', 'describe', 'done']);
  });

  it('语音开了这一步，视频不用等（看帧与听音轨的模型都没有）而没读出来：不算没识别出来', async () => {
    setMediaRuntime({ proc: {} as never, storage: { resolveLocalPath: async () => undefined } as never });
    const { svc, steps, log } = makeSvc({ blind: true, video: 'frames' });
    await svc.processMessage(message([voice('step-16'), { kind: 'video', data: 'data:/videos/step-16.mp4' }]));
    expect(log).toEqual(['start', 'transcribe', 'done']);
    expect(steps.map(said)).toEqual(['正在识别附件', '附件识别完成']);
  });

  it('识别途中被停用、要等的都识别完了，后面只剩不用等模型的附件：结束报完成', async () => {
    const gate = deferred<void>();
    const activation = new AbortController();
    const { svc, log } = makeSvc({ gate: gate.promise, signal: activation.signal });
    const done = svc.processMessage(
      message([image('step-15'), { kind: 'file', data: 'https://example.invalid/a.txt' }]),
    );
    await expect.poll(() => log).toEqual(['start', 'describe']);
    activation.abort();
    gate.resolve();
    await done;
    expect(log).toEqual(['start', 'describe', 'done']);
  });

  it('识别途中这个插件被停用：还没开始的附件不再识别，这一步照样报结束（出错）', async () => {
    const gate = deferred<void>();
    const activation = new AbortController();
    const { svc, log } = makeSvc({ gate: gate.promise, signal: activation.signal });
    const done = svc.processMessage(message([image('step-11a'), image('step-11b')]));
    await expect.poll(() => log).toEqual(['start', 'describe']);
    activation.abort();
    gate.resolve();
    await done;
    expect(log).toEqual(['start', 'describe', 'error']);
  });
});
