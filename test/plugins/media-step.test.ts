import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Events } from '../../packages/api-events/src/index.js';
import { buildInputMiddleware } from '../../packages/plugin-media/src/input-middleware.js';
import { setMediaRuntime } from '../../packages/plugin-media/src/runtime.js';
import { type MediaConfigResolved, MediaServiceImpl } from '../../packages/plugin-media/src/service.js';
import type { TextRef } from '../../packages/schema-i18n/src/index.js';
import type { IncomingMessage, SessionStepMessage } from '../../packages/schema-message/src/index.js';
import { fixedRef, pngMediaRuntime, recognitionCaps, videoFiles } from '../fixtures/service-ref.js';
import { deferred } from '../helpers/deferred.js';
import { within } from '../helpers/settling.js';
import { silentLogger } from '../helpers/silent-logger.js';

// 识别的进度（session:step）由等它的一轮要（processMessage 带 turn）：这一轮要等的识别还没处理完时，在调用方的异步上下文里报
// 开始，处理完报结束；一次识别在每个等它的回合里各报一次。语音视频与这一轮要描述的图各报一步（两部分同时跑）。描述现成的、
// 没有要识别的附件的、这一轮不等的、这之前已处理完的、不是一轮在等的调用不报

// 存储地址的图读得出字节，识图模型替身才取得到图
beforeEach(() => void pngMediaRuntime());

const logger = silentLogger();

interface Options {
  recognizeOnArrival?: boolean;
  audio?: string;
  /** 识别模型在它落定前不返回 */
  gate?: Promise<void>;
  /** 识别模型抛错 */
  broken?: boolean;
  /** 语音识别服务回空文字：没有人声 */
  mute?: boolean;
  /** 转写抛错 */
  misheard?: boolean;
  /** 没有能听语音的模型 */
  deaf?: boolean;
  /** 转写在它落定前不返回 */
  hearGate?: Promise<void>;
  /** 没有识图模型 */
  blind?: boolean;
  video?: MediaConfigResolved['video']['mode'];
  /** 订阅方处理开始那次上报时，在它落定前不返回 */
  startGate?: Promise<void>;
  signal?: AbortSignal;
  /** 报开始时记下这个异步上下文里的值 */
  scope?: AsyncLocalStorage<string>;
}

function makeSvc(over: Options = {}) {
  /** 上报的状态与识别调用，按发生的先后 */
  const log: string[] = [];
  const steps: SessionStepMessage[] = [];
  /** 各次开始上报时 scope 里的值 */
  const scopes: Array<string | undefined> = [];
  const bus = {
    emit: async (name: string, step: SessionStepMessage) => {
      if (name !== 'session:step') return;
      if (step.status === 'start') scopes.push(over.scope?.getStore());
      if (over.startGate && step.status === 'start') await over.startGate;
      steps.push(step);
      log.push(step.status);
    },
  } as unknown as Events;
  const cfg = {
    recognitionTimeoutMs: 60_000,
    vision: {
      recognizeOnArrival: over.recognizeOnArrival ?? true,
      background: true,
      maxTokens: 300,
      prompt: '',
    },
    audio: { mode: over.audio ?? 'enabled' },
    video: { mode: over.video ?? 'disabled' },
    animatedImage: { maxFrames: 4 },
    contextHistory: { enabled: false, maxMessages: 0 },
  } as unknown as MediaConfigResolved;
  const recognition = recognitionCaps(logger, {
    see: over.blind
      ? undefined
      : async () => {
          log.push('describe');
          await over.gate;
          if (over.broken) throw new Error('模型不在');
          return '一只橘猫';
        },
    hear: over.deaf
      ? undefined
      : () => {
          log.push('transcribe');
          if (over.misheard) throw new Error('语音服务不在');
          const text = over.mute ? '' : '你好';
          return over.hearGate ? over.hearGate.then(() => text) : text;
        },
  });
  const svc = new MediaServiceImpl(
    {
      ...recognition,
      events: fixedRef(bus),
      ...(over.signal ? { lifecycle: fixedRef({ signal: over.signal } as never) } : {}),
    },
    cfg,
  );
  return { svc, steps, log, scopes };
}

const SESSION = 'onebot:10000:group:20001';
const message = (attachments: IncomingMessage['attachments']) =>
  ({ content: '', sessionId: SESSION, platform: 'onebot', attachments }) as IncomingMessage;
const image = (name: string) => ({
  kind: 'image' as const,
  data: `attachments:/onebot_10000_group_20001/x.${createHash('sha256').update(name).digest('hex').slice(0, 16)}.jpg`,
});
const voice = (name: string) => ({ kind: 'audio' as const, data: `data:audio/amr;base64,${btoa(name)}` });
const said = (step: SessionStepMessage) => (step.text as TextRef).source;
/** 等它的一轮：回合 id 是 turn-1，主模型不能看图（看图方式自动：要识图模型的描述） */
const IN_TURN = { turn: { id: 'turn-1', acceptsImages: false } };

describe('识别的进度', () => {
  it('只有图、要等识别模型：识别之前报开始「正在识图」，处理完报结束「识图完成」，两次是同一步', async () => {
    const gate = deferred<void>();
    const { svc, steps, log } = makeSvc({ gate: gate.promise });
    const done = svc.processMessage(message([image('step-1')]), IN_TURN);
    await expect.poll(() => log).toEqual(['start', 'describe']);
    expect(steps[0]).toMatchObject({ sessionId: SESSION, kind: 'media', status: 'start' });
    expect(said(steps[0])).toBe('正在识图');
    gate.resolve();
    await done;
    expect(log).toEqual(['start', 'describe', 'done']);
    expect(said(steps[1])).toBe('识图完成');
    expect(steps[1].stepId).toBe(steps[0].stepId);
  });

  it('一条消息里图和语音都要识别：语音与图各报一步，写「正在识别附件」「附件识别完成」与「正在识图」「识图完成」', async () => {
    const { svc, steps, log } = makeSvc();
    await svc.processMessage(message([image('step-2a'), image('step-2b'), voice('step-2')]), IN_TURN);
    expect(log.filter(entry => entry === 'start')).toHaveLength(2);
    expect(log.filter(entry => entry === 'done')).toHaveLength(2);
    expect(log.filter(entry => entry === 'describe')).toHaveLength(2);
    const said2 = (status: string) =>
      steps
        .filter(step => step.status === status)
        .map(said)
        .sort();
    expect(said2('start')).toEqual(['正在识别附件', '正在识图'].sort());
    expect(said2('done')).toEqual(['附件识别完成', '识图完成'].sort());
  });

  it('不用等的不报：描述现成的、只留指针的、音频直通的、没有附件的、只有文件的', async () => {
    const { svc, log } = makeSvc();
    await svc.processMessage(message([image('step-3')]), IN_TURN);
    log.length = 0;
    // 同一张图再来一次：描述现成
    await svc.processMessage(message([image('step-3')]), IN_TURN);
    expect(log).toEqual([]);

    const pointer = makeSvc({ recognizeOnArrival: false });
    await pointer.svc.processMessage(message([image('step-4')]), IN_TURN);
    expect(pointer.log).toEqual([]);

    const passthrough = makeSvc({ audio: 'passthrough' });
    await passthrough.svc.processMessage(message([voice('step-5')]), IN_TURN);
    expect(passthrough.log).toEqual([]);

    await svc.processMessage(message([]), IN_TURN);
    await svc.processMessage(message([{ kind: 'file', data: 'https://example.invalid/a.txt' }]), IN_TURN);
    expect(log).toEqual([]);
  });

  it('没有能听语音的模型：语音不用等识别，不报；与要识别的图一起时只报识图那一步，结束不算没识别出来', async () => {
    const { svc, steps, log } = makeSvc({ deaf: true });
    await svc.processMessage(message([voice('step-12')]), IN_TURN);
    expect(log).toEqual([]);
    await svc.processMessage(message([image('step-13'), voice('step-13')]), IN_TURN);
    expect(log).toEqual(['start', 'describe', 'done']);
    expect(steps.map(said)).toEqual(['正在识图', '识图完成']);
  });

  it('只有一张要等、另一张描述现成：照报识图那一步', async () => {
    const { svc, steps, log } = makeSvc();
    await svc.processMessage(message([image('step-6-known')]), IN_TURN);
    log.length = 0;
    steps.length = 0;
    await svc.processMessage(message([image('step-6-known'), image('step-6-new')]), IN_TURN);
    expect(log).toEqual(['start', 'describe', 'done']);
    expect(steps.map(said)).toEqual(['正在识图', '识图完成']);
  });

  it('同一轮对同一条消息（原对象与展开拷贝）等几次：只报一次', async () => {
    const { svc, log } = makeSvc();
    const msg = message([image('step-7')]);
    await Promise.all([svc.processMessage(msg, IN_TURN), svc.processMessage({ ...msg }, IN_TURN)]);
    await svc.processMessage(msg, IN_TURN);
    expect(log).toEqual(['start', 'describe', 'done']);
  });

  it('两个回合先后等它（前一轮没等到就收尾，它进了下一轮）：各报一步，识别落定时各报结束', async () => {
    const gate = deferred<void>();
    const { svc, steps } = makeSvc({ gate: gate.promise });
    const msg = message([image('step-18')]);
    void svc.processMessage(msg, IN_TURN);
    await expect.poll(() => steps.length).toBe(1);
    const done = svc.processMessage(msg, { turn: { id: 'turn-2', acceptsImages: false } });
    await expect.poll(() => steps.length).toBe(2);
    gate.resolve();
    await done;
    const [first, second] = steps;
    expect(first.stepId).not.toBe(second.stepId);
    expect(
      steps
        .slice(2)
        .map(step => [step.stepId, step.status])
        .sort(),
    ).toEqual(
      [
        [first.stepId, 'done'],
        [second.stepId, 'done'],
      ].sort(),
    );
  });

  it('不是一轮在等的调用不报（一到就开始的、判定与归档时等的）；之后一轮来等、还在等模型时报，在那一轮的异步上下文里', async () => {
    const gate = deferred<void>();
    const scope = new AsyncLocalStorage<string>();
    const { svc, log, scopes } = makeSvc({ gate: gate.promise, scope });
    const msg = message([image('step-19')]);
    void svc.processMessage(msg);
    await expect.poll(() => log).toEqual(['describe']);
    const done = scope.run('这一轮', () => svc.processMessage({ ...msg }, IN_TURN));
    await expect.poll(() => log).toEqual(['describe', 'start']);
    gate.resolve();
    await done;
    expect(log).toEqual(['describe', 'start', 'done']);
    expect(scopes).toEqual(['这一轮']);
  });

  it('等它的一轮来之前已落定的不报', async () => {
    const { svc, log } = makeSvc();
    const msg = message([image('step-20')]);
    await svc.processMessage(msg);
    await svc.processMessage(msg, IN_TURN);
    expect(log).toEqual(['describe']);
  });

  it('这一轮不等的图不报：看图方式自动时，主模型能看图、还不知道能不能看的不等（图在后台识别）；不能看图的等', async () => {
    const seen = makeSvc();
    await seen.svc.processMessage(message([image('step-21')]), { turn: { id: 'turn-1', acceptsImages: true } });
    await seen.svc.processMessage(message([image('step-22')]), { turn: { id: 'turn-1' } });
    expect(seen.log).toEqual(['describe', 'describe']);

    const blind = makeSvc();
    await blind.svc.processMessage(message([image('step-23')]), IN_TURN);
    expect(blind.log).toEqual(['start', 'describe', 'done']);
  });

  it.each([
    ['识别模型出错', { broken: true }, [image('step-8')]],
    ['语音转写出错', { misheard: true }, [voice('step-9')]],
  ] as const)('%s：结束报成出错，写「有附件没识别出来」', async (_name, over, attachments) => {
    const { svc, steps } = makeSvc(over);
    await svc.processMessage(message([...attachments]), IN_TURN);
    expect(steps.map(step => step.status)).toEqual(['start', 'error']);
    expect(said(steps.at(-1) as SessionStepMessage)).toBe('有附件没识别出来');
  });

  it.each([
    ['语音', voice('step-20')],
    ['只转写音轨的视频', { kind: 'video' as const, data: 'data:video/mp4;name=step-20.mp4;base64,YQ==' }],
  ])('%s里没有人声：识别做完了，结束报「附件识别完成」', async (_what, attachment) => {
    videoFiles();
    const { svc, steps } = makeSvc({ mute: true, blind: true, video: 'frames+asr' });
    await svc.processMessage(message([attachment]), IN_TURN);
    expect(steps.map(said)).toEqual(['正在识别附件', '附件识别完成']);
  });

  it('图识别出来、语音转写出错：语音那一步报成出错，识图那一步报完成', async () => {
    const { svc, steps } = makeSvc({ misheard: true });
    await svc.processMessage(message([image('step-10'), voice('step-10')]), IN_TURN);
    const ended = steps.filter(step => step.status !== 'start').map(step => [step.status, said(step)]);
    expect(ended.sort()).toEqual(
      [
        ['done', '识图完成'],
        ['error', '有附件没识别出来'],
      ].sort(),
    );
  });

  it('不用等的附件出错不算没识别出来：只留指针的图落盘失败、语音照常转写，结束报「附件识别完成」', async () => {
    setMediaRuntime({
      proc: {} as never,
      storage: {
        writeFile: async () => {
          throw new Error('磁盘满了');
        },
      } as never,
      network: {} as never,
    });
    const { svc, steps, log } = makeSvc({ recognizeOnArrival: false });
    await svc.processMessage(
      message([{ kind: 'image', data: 'data:image/png;base64,iVBORw0KGgo=' }, voice('step-14')]),
      IN_TURN,
    );
    expect(log).toContain('transcribe');
    expect(steps.map(said)).toEqual(['正在识别附件', '附件识别完成']);
  });

  it('订阅方处理开始那次慢：结束等开始派发完才报', async () => {
    const startGate = deferred<void>();
    const { svc, log } = makeSvc({ startGate: startGate.promise });
    const done = svc.processMessage(message([image('step-17')]), IN_TURN);
    await expect.poll(() => log).toEqual(['describe']);
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(log, '开始还没派发完不报结束').toEqual(['describe']);
    startGate.resolve();
    await done;
    expect(log).toEqual(['describe', 'start', 'done']);
  });

  it('没有识图模型时跳过只看帧的视频，语音转写的进度正常结束', async () => {
    const { svc, steps, log } = makeSvc({ blind: true, video: 'frames-only' });
    await svc.processMessage(message([voice('step-16'), { kind: 'video', data: 'data:/videos/step-16.mp4' }]), IN_TURN);
    expect(log).toContain('transcribe');
    expect(steps.map(said)).toEqual(['正在识别附件', '附件识别完成']);
  });

  it('没有能转写的处理器时，语音不算没识别出来：同一条里的视频认出来，结束报「附件识别完成」', async () => {
    videoFiles();
    const { svc, steps } = makeSvc({ deaf: true, video: 'frames-only' });
    await svc.processMessage(
      message([voice('step-18'), { kind: 'video', data: 'data:video/mp4;name=step-18.mp4;base64,YQ==' }]),
      IN_TURN,
    );
    expect(steps.map(said)).toEqual(['正在识别附件', '附件识别完成']);
  });

  it('视频要等（有看帧的模型）而没读出来：结束报成出错，写「有附件没识别出来」', async () => {
    setMediaRuntime({
      proc: {} as never,
      storage: { resolveLocalPath: async () => undefined } as never,
      network: {} as never,
    });
    const { svc, steps } = makeSvc({ video: 'frames-only' });
    await svc.processMessage(message([{ kind: 'video', data: 'data:/videos/step-video-unread.mp4' }]), IN_TURN);
    expect(steps.map(step => step.status)).toEqual(['start', 'error']);
    expect(said(steps.at(-1) as SessionStepMessage)).toBe('有附件没识别出来');
  });

  it('停用后模型才交回唯一一张图的描述，这一步报识别出错', async () => {
    const gate = deferred<void>();
    const activation = new AbortController();
    const { svc, log } = makeSvc({ gate: gate.promise, signal: activation.signal });
    const done = svc.processMessage(message([image('step-15')]), IN_TURN);
    await expect.poll(() => log).toEqual(['start', 'describe']);
    activation.abort();
    gate.resolve();
    expect((await done).successCount).toBe(0);
    expect(log).toEqual(['start', 'describe', 'error']);
  });

  it('识别途中这个插件被停用：还没开始的附件不再识别，这一步照样报结束（出错）', async () => {
    const gate = deferred<void>();
    const activation = new AbortController();
    const { svc, log } = makeSvc({ gate: gate.promise, signal: activation.signal });
    const done = svc.processMessage(message([image('step-11a'), image('step-11b')]), IN_TURN);
    await expect.poll(() => log).toEqual(['start', 'describe']);
    activation.abort();
    gate.resolve();
    await done;
    expect(log).toEqual(['start', 'describe', 'error']);
  });
});

describe('输入阶段的中间件', () => {
  it('等语音的转写写回这条输入再往下；不等图的识别', async () => {
    const gate = deferred<void>();
    const { svc } = makeSvc({ gate: gate.promise });
    const msg = message([image('input-1'), voice('input-1')]);
    let seen: Array<string | undefined> | undefined;
    await buildInputMiddleware(svc)({ message: msg, signal: new AbortController().signal }, async () => {
      seen = [...(msg._attachmentDescriptions ?? [])];
    });
    expect(seen?.[0]).toBeUndefined();
    expect(seen?.[1]).toContain('你好');
    gate.resolve();
  });

  it('agent 停下（数据里的信号断开）时不再等语音的转写、照常往下；这一次转写照样做完、写回这条输入，之后等它的拿到同一次', async () => {
    const hearGate = deferred<void>();
    const { svc, log } = makeSvc({ hearGate: hearGate.promise });
    const msg = message([voice('input-2')]);
    const agentStop = new AbortController();
    let passed = false;
    const running = buildInputMiddleware(svc)({ message: msg, signal: agentStop.signal }, async () => {
      passed = true;
    });
    try {
      await expect.poll(() => log.includes('transcribe')).toBe(true);
      agentStop.abort();
      await within(running, 2000);
      expect(passed).toBe(true);
      expect(msg._attachmentDescriptions?.[0], '转写还没做完').toBeUndefined();
    } finally {
      hearGate.resolve();
    }
    const report = await svc.processMessage(msg);
    expect(report.successCount).toBe(1);
    expect(
      log.filter(entry => entry === 'transcribe'),
      '同一次转写，不再转一遍',
    ).toHaveLength(1);
    expect(msg._attachmentDescriptions?.[0]).toBe('[音频] 你好');
  });
});
