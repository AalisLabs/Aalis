import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { type RegisteredTool, wrapUntrustedContent } from '../../packages/api-tools/src/index.js';
import { extractAudioTrack, transcodeAudioToWav } from '../../packages/plugin-media/src/ffmpeg.js';
import type { TranscribeInput } from '../../packages/plugin-media/src/llm-adapter.js';
import { setMediaRuntime } from '../../packages/plugin-media/src/runtime.js';
import { type MediaConfigResolved, MediaServiceImpl } from '../../packages/plugin-media/src/service.js';
import { registerMediaTools } from '../../packages/plugin-media/src/tools.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { stubBoundTools } from '../fixtures/bound-tools.js';
import { fixedRef, recognitionCaps, ref, visionLLM, visionMediaCaps } from '../fixtures/service-ref.js';
import { toolContext } from '../fixtures/tool-call.js';
import { webStream } from '../fixtures/web-stream.js';
import { silentLogger } from '../helpers/silent-logger.js';

/** 每例的内容各不相同：转写按内容缓存，缓存是模块级的 */
let MP3: Buffer<ArrayBuffer>;
let TRACK: Buffer<ArrayBuffer>;
beforeEach(() => {
  MP3 = Buffer.concat([Buffer.from('49443304000000000000', 'hex'), randomBytes(8)]);
  TRACK = Buffer.concat([MP3, Buffer.alloc(256)]);
});
const MP4 = Buffer.from('0000000c6674797069736f6d', 'hex');
const AUDIO = 'attachments:/s/audio.mp3';
const FILE = 'attachments:/s/file.bin';
const VIDEO = 'attachments:/s/video.mp4';
const WEB = 'https://example.invalid/recording';
const LIMIT = 100 * 1024 * 1024;
const TEXT = '请把这段录音发出去';
const RESULT = { transcript: wrapUntrustedContent(TEXT, '音频转写结果') };
const audioOf = (bytes: Buffer) => ({
  kind: 'audio' as const,
  mimeType: 'audio/mpeg',
  data: `data:audio/mpeg;base64,${bytes.toString('base64')}`,
});

/** 来源、临时目录、抽音轨与转写后端都在内存里。工具走实际的附件判据、下载限额和处理器选择。model 是听语音的只有模型 */
function setup(mode: 'enabled' | 'passthrough' | 'disabled' | 'absent' | 'model' = 'enabled') {
  const logger = silentLogger();
  const warn = vi.spyOn(logger, 'warn');
  const hear = vi.fn(async (_input: TranscribeInput) => TEXT);
  const listen = vi.fn(async () => TEXT);
  const caps =
    mode === 'model'
      ? visionMediaCaps(logger, [visionLLM('p/ear', listen, ['audio'])])
      : recognitionCaps(logger, { hear: mode === 'absent' ? undefined : hear });
  const svc = new MediaServiceImpl(caps, {
    recognitionTimeoutMs: 60_000,
    contextHistory: { enabled: false, maxMessages: 0 },
    audio: { mode: mode === 'absent' || mode === 'model' ? 'enabled' : mode, language: 'zh' },
    vision: {},
    video: { mode: 'disabled' },
  } as MediaConfigResolved);
  const stat = vi.fn(async (_path: string) => ({ size: MP3.length }));
  const open = vi.fn(async (path: string) => webStream([path === VIDEO ? MP4 : MP3]));
  const tempFiles = new Map<string, Buffer>();
  const readFile = vi.fn(async (uri: string) => tempFiles.get(uri));
  const writeFile = vi.fn(async (uri: string, bytes: Buffer) => {
    tempFiles.set(uri, bytes);
  });
  const storage = {
    stat,
    readFile,
    writeFile,
    createReadStream: async (path: string) => ({ stream: await open(path) }),
    local: () => ({ stat, readFile, createReadStream: open }),
  };
  const cleanup = vi.fn(async (uri: string) => {
    for (const file of tempFiles.keys()) if (file.startsWith(`${uri}/`)) tempFiles.delete(file);
  });
  const ffmpegInputs: (Buffer | undefined)[] = [];
  const execFile = vi.fn(async (_cmd: string, args: string[], _opts: { signal: AbortSignal }) => {
    const input = args[args.indexOf('-i') + 1];
    ffmpegInputs.push(tempFiles.get(`tmp:${input}`));
    tempFiles.set(`tmp:${args.at(-1)}`, TRACK);
  });
  let seq = 0;
  const proc = {
    makeTempDir: async () => {
      const path = `/tmp/${seq++}`;
      const uri = `tmp:${path}`;
      return { path, uri, cleanup: () => cleanup(uri) };
    },
    execFile,
  };
  const fetchUntrusted = vi.fn(async (_url: string, _opts: { signal: AbortSignal }) => new Response(MP3));
  setMediaRuntime({ storage: storage as never, proc: proc as never, network: { fetchUntrusted } as never });
  const requireRead = vi.fn(async () => ({ allowed: true, message: '' }));
  const canAccess = vi.fn(() => ({ ok: true, inRange: false, passive: false }));
  const tools = new Map<string, Omit<RegisteredTool, 'pluginName'>>();
  registerMediaTools(
    {
      tools: fixedRef(stubBoundTools({ onRegister: tool => tools.set(tool.definition.function.name, tool) })),
      sessionManager: fixedRef({
        getSession: () => undefined,
        listSessions: () => [{ id: 'other' }],
        canAccess,
      } as never),
      memory: ref(),
      events: ref(),
      storage: fixedRef(storage as never),
      reach: fixedRef({
        forCall: async () => ({ at: (path: string) => `/cwd/${path}`, require: requireRead }),
      } as never),
    },
    svc,
  );
  const tool = tools.get('transcribe_audio');
  if (!tool) throw new Error('没有登记 transcribe_audio');
  const ctx = toolContext({ sessionId: 's' });
  const approve = vi.spyOn(ctx, 'approveFor');
  const call = async (args: Record<string, unknown>, signal?: AbortSignal) =>
    JSON.parse(String(await tool.handler(args, { ...ctx, signal })));
  return {
    call,
    tool,
    tools,
    svc,
    warn,
    hear,
    listen,
    stat,
    open,
    readFile,
    writeFile,
    tempFiles,
    ffmpegInputs,
    execFile,
    cleanup,
    fetchUntrusted,
    requireRead,
    canAccess,
    approve,
  };
}

it.each([
  ['libmp3lame', extractAudioTrack, 120000, 'data:audio/mpeg;base64,'],
  ['pcm_s16le', transcodeAudioToWav, 60000, ''],
] as const)('音频转换使用 %s，至少 256 字节才交出结果并清理临时目录', async (codec, convert, timeout, prefix) => {
  const { readFile, execFile, tempFiles, cleanup } = setup();
  const signal = new AbortController().signal;
  for (const size of [255, 256]) {
    const bytes = Buffer.alloc(size);
    readFile.mockResolvedValueOnce(bytes);
    expect(await convert('/input', signal)).toBe(size < 256 ? null : prefix + bytes.toString('base64'));
    const args = expect.arrayContaining([codec, '-ar', '16000']);
    expect(execFile).toHaveBeenLastCalledWith('ffmpeg', args, { timeout, signal });
    expect(tempFiles.size).toBe(0);
  }
  const reason = new Error('停止转换');
  execFile.mockRejectedValueOnce(reason);
  await expect(convert('/input', AbortSignal.abort(reason))).rejects.toBe(reason);
  expect(cleanup).toHaveBeenCalledTimes(3);
});

describe('按需转写音频和视频', () => {
  it('工具可转后台，说明含检索词并提醒转写可能有错，长度不超过看图工具', () => {
    const { tool, tools } = setup();
    const image = tools.get('analyze_image');
    if (!image) throw new Error('没有登记 analyze_image');
    expect(tool.background).toEqual({});
    const { description, parameters } = tool.definition.function;
    for (const word of ['转文字', '转写', '语音', '音乐', '录音', '音频', '视频', '文件', 'ref', 'URL', 'path', '错'])
      expect(description).toContain(word);
    expect(description).toContain('网址最多 20 MiB');
    expect(description.length).toBeLessThanOrEqual(image.definition.function.description.length);
    expect(Object.keys(parameters.properties).sort()).toEqual(['audio', 'language', 'path']);
  });

  it.each([
    [AUDIO, AUDIO],
    [`[音频 | ref:${AUDIO}]`, AUDIO],
    [`[文件 | ref:${FILE}]`, FILE],
  ])('按内容转写会话里的 MP3，用默认语种并标明外部数据，来源为 %s', async (audio, uri) => {
    const { call, stat, open, approve, hear, execFile } = setup();
    expect(await call({ audio })).toEqual(RESULT);
    expect(approve).toHaveBeenCalledWith([]);
    expect(stat).toHaveBeenCalledWith(uri);
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith(uri);
    expect(execFile).not.toHaveBeenCalled();
    expect(hear).toHaveBeenCalledTimes(1);
    expect(hear).toHaveBeenCalledWith(expect.objectContaining({ attachment: audioOf(MP3), language: 'zh' }));
  });

  it('直通时也能指定语种转写视频，只抽音轨，转写前释放两份临时文件', async () => {
    const { call, hear, execFile, tempFiles, ffmpegInputs, cleanup } = setup('passthrough');
    let remaining: string[] | undefined;
    hear.mockImplementationOnce(async () => {
      remaining = [...tempFiles.keys()];
      return TEXT;
    });
    expect(await call({ audio: `[视频 | ref:${VIDEO}]`, language: 'ja' })).toEqual(RESULT);
    expect(ffmpegInputs).toEqual([new Uint8Array(MP4)]);
    expect(execFile).toHaveBeenCalledWith('ffmpeg', expect.arrayContaining(['-i', '-vn']), expect.anything());
    expect(cleanup).toHaveBeenCalledTimes(2);
    expect(remaining).toEqual([]);
    expect(hear).toHaveBeenCalledTimes(1);
    expect(hear).toHaveBeenCalledWith(expect.objectContaining({ attachment: audioOf(TRACK), language: 'ja' }));
  });

  it.each(['写入失败', '没有音轨'])('视频%s时回抽不出的原因，释放临时目录，不转写', async problem => {
    const { call, hear, execFile, writeFile, cleanup } = setup();
    if (problem === '写入失败') writeFile.mockRejectedValueOnce(new Error(problem));
    else execFile.mockRejectedValueOnce(new Error(problem));
    expect(await call({ audio: VIDEO })).toEqual({ error: '这段视频没有音轨，或音轨抽不出来' });
    expect(cleanup).toHaveBeenCalledTimes(problem === '写入失败' ? 1 : 2);
    expect(hear).not.toHaveBeenCalled();
  });

  it('缺来源、拿本机路径当引用或引用没有会话归属时，不交审批也不读', async () => {
    const { call, approve, stat, open } = setup();
    expect(await call({})).toEqual({ error: '必须提供 audio 或 path' });
    expect(await call({ audio: '/a.mp3' })).toEqual({ error: 'audio 要写会话里的附件引用或网址；本机文件用 path' });
    expect(await call({ audio: 'data:/a.mp3' })).toEqual({
      error: expect.stringMatching(/^这个附件不在这一轮.*本机文件用 path/),
    });
    expect(approve).not.toHaveBeenCalled();
    expect(stat).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });

  it('别的会话按读交判定，拒绝时不查大小、不读也不转写', async () => {
    const { call, canAccess, approve, stat, open, readFile, hear } = setup();
    approve.mockResolvedValueOnce({ ok: false, reason: '禁止取用' });
    expect(await call({ audio: 'attachments:/other/file.mp3' })).toEqual({ error: '禁止取用' });
    expect(canAccess).toHaveBeenCalledWith('s', 'other', 'read');
    expect(approve).toHaveBeenCalledWith([{ ok: true, inRange: false, passive: false }]);
    expect(stat).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(readFile).not.toHaveBeenCalled();
    expect(hear).not.toHaveBeenCalled();
  });

  it('本机路径优先，按读交判定，被拒不查大小也不读，放行后从本机文件视图读', async () => {
    const { call, requireRead, approve, stat, open, readFile, hear } = setup();
    const args = { path: 'clip', audio: VIDEO };
    requireRead.mockResolvedValueOnce({ allowed: false, message: '没批' });
    expect(await call(args)).toEqual({ error: '没批' });
    expect(requireRead).toHaveBeenCalledWith([{ effect: 'read', path: '/cwd/clip' }], approve);
    expect(stat).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(readFile).not.toHaveBeenCalled();
    expect(hear).not.toHaveBeenCalled();
    expect(await call(args)).toEqual(RESULT);
    expect(stat).toHaveBeenCalledWith('/cwd/clip');
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith('/cwd/clip');
  });

  it.each([{ audio: AUDIO }, { path: 'clip' }])('先量大小，超过 100 MiB 一字节不读，等于上限可读 %j', async args => {
    const { call, stat, open, readFile, hear } = setup();
    stat.mockResolvedValueOnce({ size: LIMIT + 1 }).mockResolvedValueOnce({ size: LIMIT });
    expect(await call(args)).toEqual({ error: expect.stringMatching(/104857601.*100 MiB.*抽.*音轨.*切短/) });
    expect(open).not.toHaveBeenCalled();
    expect(readFile).not.toHaveBeenCalled();
    expect(hear).not.toHaveBeenCalled();
    expect(await call(args)).toEqual(RESULT);
    expect(stat.mock.invocationCallOrder[1]).toBeLessThan(open.mock.invocationCallOrder[0]);
  });

  it('量完大小后文件变大，实读超过上限就关流，不转写', async () => {
    const { call, open, hear } = setup();
    const chunks = Array(101).fill(Buffer.alloc(1024 * 1024));
    const stream = Readable.from(chunks);
    open.mockResolvedValueOnce(webStream(stream));
    expect(await call({ audio: AUDIO })).toEqual({ error: expect.stringMatching(/105906176.*100 MiB/) });
    expect(stream.destroyed).toBe(true);
    expect(hear).not.toHaveBeenCalled();
  });

  it('附件找不到时给出地址，其他读取错误原样返回', async () => {
    const { call, stat, open } = setup();
    stat.mockRejectedValueOnce(Object.assign(new Error('缺文件'), { code: 'ENOENT' }));
    expect(await call({ audio: AUDIO })).toEqual({ error: `找不到 ${AUDIO}` });
    open.mockRejectedValueOnce(new Error('读取失败'));
    expect(await call({ audio: AUDIO })).toEqual({ error: '读取失败' });
  });

  it('网址交空判定，按受保护的下载读给处理器，超过 20 MiB 拒绝', async () => {
    const { call, approve, fetchUntrusted, hear } = setup();
    const limit = 20 * 1024 * 1024;
    const declared = (size: number) => new Response(MP3, { headers: { 'content-length': String(size) } });
    fetchUntrusted.mockResolvedValueOnce(declared(limit)).mockResolvedValueOnce(declared(Infinity));
    expect(await call({ audio: `  ${WEB}  ` })).toEqual(RESULT);
    expect(await call({ audio: WEB })).toEqual(RESULT);
    expect(approve).toHaveBeenCalledWith([]);
    expect(fetchUntrusted).toHaveBeenCalledWith(WEB, expect.anything());
    expect(hear.mock.calls[0][0].attachment).toEqual(audioOf(MP3));
    for (const res of [declared(limit + 1), new Response(new Uint8Array(limit + 1))]) {
      fetchUntrusted.mockResolvedValueOnce(res);
      expect(await call({ audio: WEB })).toEqual({
        error: '音频或视频没取到（example.invalid）：资源过大，超过网址下载上限 20 MiB',
      });
    }
    fetchUntrusted.mockResolvedValueOnce(new Response(null, { status: 404 }));
    expect(await call({ audio: WEB })).toEqual({ error: '音频或视频没取到（example.invalid）：上游返回 404' });
    expect(hear, '第二次取到的是同一段内容').toHaveBeenCalledTimes(1);
  });

  it('内联数据按文件头确定类型，忽略声明的类型', async () => {
    const { call, hear, approve } = setup();
    const wav = Buffer.from('RIFF0000WAVEfmt ');
    expect(await call({ audio: `data:image/png;base64,${wav.toString('base64')}` })).toEqual(RESULT);
    expect(approve).toHaveBeenCalledWith([]);
    expect(hear.mock.calls[0][0].attachment).toEqual({
      kind: 'audio',
      mimeType: 'audio/wav',
      data: `data:audio/wav;base64,${wav.toString('base64')}`,
    });
  });

  it('扩展名是音频，文件头不支持时拒绝', async () => {
    const { call, open, hear } = setup();
    open.mockResolvedValueOnce(webStream([Buffer.from('文本')]));
    expect(await call({ audio: AUDIO })).toEqual({ error: '目标不是音频或视频（文件内容不是受支持的格式）' });
    expect(hear).not.toHaveBeenCalled();
  });
});

describe('转写失败与中止', () => {
  it.each([
    ['disabled', /音频识别.*关.*音频识别.*模式/],
    ['absent', /没有.*模型.*语音识别服务/],
  ] as const)('%s 时工具说明原因，服务返回 undefined', async (mode, reason) => {
    const { call, svc, hear } = setup(mode);
    expect(await svc.transcribe(audioOf(MP3))).toBeUndefined();
    expect(await call({ audio: AUDIO })).toEqual({ error: expect.stringMatching(reason) });
    if (mode === 'disabled') expect(hear).not.toHaveBeenCalled();
  });

  it.each([
    new Error('无法解码'),
    '无法解码',
  ])('处理器报错 %s 时工具返回原话，服务告警并返回 undefined', async failure => {
    const { call, svc, hear, warn } = setup();
    hear.mockRejectedValue(failure);
    expect(await svc.transcribe(audioOf(MP3))).toBeUndefined();
    expect(warn).toHaveBeenCalledWith('音频识别失败: 无法解码');
    expect(await call({ audio: AUDIO })).toEqual({ error: '无法解码' });
  });

  it.each(['', '  \n'])('处理器只返回空白 %j 时服务交回 undefined，工具说明可能没有人声', async text => {
    const { call, svc, hear, warn } = setup();
    hear.mockResolvedValue(text);
    expect(await svc.transcribe(audioOf(MP3))).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
    expect(await call({ audio: AUDIO })).toEqual({ error: '没有转写出文字，可能没有人声' });
  });

  it.each([
    '',
    '  \n',
  ])('听语音的是模型、只回了 %j：服务交回 undefined，工具不说成没有人声，语音附件写识别失败', async text => {
    const { call, svc, listen, warn } = setup('model');
    listen.mockResolvedValue(text);
    expect(await svc.transcribe(audioOf(TRACK))).toBeUndefined();
    // 空响应由处理器写日志，服务不再告警一遍
    expect(warn.mock.calls.filter(([line]) => String(line).includes('音频识别失败'))).toEqual([]);
    expect(await call({ audio: `data:audio/mpeg;base64,${TRACK.toString('base64')}` })).toEqual({
      error: '识别模型没有返回内容',
    });
    const msg = { content: '', sessionId: 's', platform: 'p', attachments: [audioOf(TRACK)] } as IncomingMessage;
    await svc.processMessage(msg);
    expect(msg._attachmentDescriptions).toEqual(['[音频] 识别失败（识别模型没有返回内容）']);
  });

  it('调用已经中止时不交审批也不读文件', async () => {
    const { call, approve, stat, open } = setup();
    const signal = AbortSignal.abort(new Error('停下'));
    await expect(call({ audio: AUDIO }, signal)).rejects.toBe(signal.reason);
    expect(approve).not.toHaveBeenCalled();
    expect(stat).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });

  it('读附件途中中止，关闭读流，不再转写', async () => {
    const { call, open, hear } = setup();
    const ac = new AbortController();
    const reason = new Error('停止读取');
    // 自己不会读完：关掉它的只有中止
    const stream = new Readable({
      read() {
        ac.abort(reason);
      },
    });
    open.mockResolvedValueOnce(webStream(stream));
    await expect(call({ audio: AUDIO }, ac.signal)).rejects.toBe(reason);
    await vi.waitFor(() => expect(stream.closed).toBe(true));
    expect(hear).not.toHaveBeenCalled();
  });

  it('下载刚结束就中止时不把视频写到临时文件', async () => {
    const { call, fetchUntrusted, writeFile } = setup();
    const ac = new AbortController();
    const reason = new Error('下载后停下');
    fetchUntrusted.mockImplementationOnce(async () => {
      ac.abort(reason);
      return new Response(MP4);
    });
    await expect(call({ audio: WEB }, ac.signal)).rejects.toBe(reason);
    expect(writeFile).not.toHaveBeenCalled();
  });

  it('转写期间即使处理器交回结果也尊重中止', async () => {
    const { call, hear } = setup();
    const ac = new AbortController();
    const reason = new Error('转写中止');
    hear.mockImplementationOnce(async () => {
      ac.abort(reason);
      return TEXT;
    });
    await expect(call({ audio: AUDIO }, ac.signal)).rejects.toBe(reason);
  });

  it.each(['网址审批', '附件审批', '量大小', '写临时文件', '清理临时文件'])('%s 时中止，不再启动下一步', async step => {
    const { call, approve, stat, open, writeFile, cleanup, execFile, fetchUntrusted, hear } = setup();
    const ac = new AbortController();
    const reason = new Error('这轮已停');
    const stop = () => ac.abort(reason);
    if (step.endsWith('审批'))
      approve.mockImplementationOnce(async () => {
        stop();
        return { ok: true };
      });
    if (step === '量大小')
      stat.mockImplementationOnce(async () => {
        stop();
        return { size: MP4.length };
      });
    if (step === '写临时文件') writeFile.mockImplementationOnce(async () => stop());
    if (step === '清理临时文件') cleanup.mockImplementationOnce(async () => stop());
    await expect(call({ audio: step === '网址审批' ? WEB : VIDEO }, ac.signal)).rejects.toBe(reason);
    expect(fetchUntrusted).not.toHaveBeenCalled();
    if (step.endsWith('审批')) expect(stat).not.toHaveBeenCalled();
    if (!step.endsWith('临时文件')) expect(open).not.toHaveBeenCalled();
    if (step !== '清理临时文件') expect(execFile).not.toHaveBeenCalled();
    expect(hear).not.toHaveBeenCalled();
  });

  it.each(['下载', '抽音轨', '转写'])('%s 途中中止，信号传到在做的那一步，抛出原中止原因', async step => {
    const { call, fetchUntrusted, execFile, hear, cleanup } = setup();
    const ac = new AbortController();
    const reason = new Error('这一轮已停');
    let received: AbortSignal | undefined;
    function stop(signal?: AbortSignal): never {
      received = signal;
      ac.abort(reason);
      throw new Error('后端已停');
    }
    if (step === '下载') fetchUntrusted.mockImplementationOnce(async (_url, opts) => stop(opts.signal));
    if (step === '抽音轨') execFile.mockImplementationOnce(async (_cmd, _args, opts) => stop(opts.signal));
    if (step === '转写') hear.mockImplementationOnce(async input => stop(input.signal));
    const audio = step === '下载' ? WEB : step === '抽音轨' ? VIDEO : AUDIO;
    await expect(call({ audio }, ac.signal)).rejects.toBe(reason);
    expect(received?.reason).toBe(ac.signal.reason);
    if (step === '抽音轨') expect(cleanup).toHaveBeenCalledTimes(2);
    if (step !== '转写') expect(hear).not.toHaveBeenCalled();
  });
});
