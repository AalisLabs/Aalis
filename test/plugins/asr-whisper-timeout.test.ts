import { afterEach, describe, expect, it } from 'vitest';
import { asr } from '../../packages/api-asr/src/index.js';
import { processService, type SpawnOptions } from '../../packages/api-process/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import whisper from '../../packages/plugin-asr-whisper-cpp/src/index.js';
import { LocalProcessService } from '../../packages/plugin-process-local/src/index.js';
import { isTextError, resolveText } from '../../packages/schema-i18n/src/index.js';
import { registerNetwork } from '../fixtures/network.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 两处 execFile 必须带 timeout：LocalProcessService.spawn 只在 opts.timeout>0 时才武装
// killTree，否则子进程不退就永不 settle——一条构造的音频让整轮 agent 一直阻塞（abort 也无法停止
// 子进程），whisper/ffmpeg 还会逐条堆积。到时停掉的报成超时，写明改哪一项，不拿 stderr 末尾（多半是加载模型的日志）当原因。
// ════════════════════════════════════════════════════════════

interface Call {
  cmd: string;
  timeout: unknown;
}

type Exec = (cmd: string, opts?: SpawnOptions) => Promise<unknown>;

function makeApp(calls: Call[], exec: Exec = async () => ({ stdout: '识别结果', stderr: '', code: 0 })) {
  const app = new App({ logger: silentLogger() });
  // 宿主侧按根激活取绑定接口：桩服务与真实插件经同一条发布门面进容器
  const host = app.bind({ provide, asr });
  host.provide.use(processService, {
    execFile: async (cmd: string, _args: readonly string[], opts?: SpawnOptions) => {
      calls.push({ cmd, timeout: opts?.timeout });
      return exec(cmd, opts);
    },
    makeTempDir: async () => ({ path: '/tmp/whisper-test', uri: 'tmp:/whisper-test', cleanup: async () => {} }),
    spawn: () => {
      throw new Error('未使用');
    },
    readExternalFile: async () => new Uint8Array(),
  } as never);
  host.provide.use(storage, {
    writeFile: async () => {},
    readFile: async () => {
      throw new Error('无 txt 产物，回退 stdout');
    },
  } as never);
  return { app, host };
}

describe('plugin-asr-whisper-cpp: 子进程必须带超时', () => {
  const apps: App[] = [];
  afterEach(async () => {
    for (const a of apps.splice(0)) {
      try {
        await a.stop();
      } catch {
        /* 无法停止也继续 */
      }
    }
  });

  it('ffmpeg 与 whisper-cli 两处 execFile 都带正数 timeout', async () => {
    const calls: Call[] = [];
    const { app, host } = makeApp(calls);
    apps.push(app);
    await registerNetwork(app);
    await app.plugins.register(whisper, { modelPath: '/models/ggml.bin', timeoutMs: 30_000 });
    // 插件停在 pending（required 的 process / storage 没提供者）时 asr 也不会注册，
    // 下面的断言会退化成「没人调 execFile」而恒真，故先核激活状态
    expect(app.plugins.getPlugin(whisper.name)?.state, 'whisper 插件未激活').toBe('active');

    const service = host.asr.present ? host.asr.use : undefined;
    expect(service, 'asr 服务应已注册').toBeDefined();

    await service!.transcribe({ attachment: { kind: 'audio', data: 'data:audio/wav;base64,AAAA' } });

    expect(calls.length, '应各调一次 ffmpeg 与 whisper-cli').toBe(2);
    for (const c of calls) {
      expect(typeof c.timeout, `${c.cmd} 没拿到 timeout —— 子进程不退就永不 settle`).toBe('number');
      expect(c.timeout as number, `${c.cmd} 的 timeout 必须为正，否则 spawn 不武装 killTree`).toBeGreaterThan(0);
    }
  });

  /** broken 这一段换成真的子进程：往 stderr 写一行加载日志，stuck 时一直不退，否则当即失败 */
  const failing = async (broken: string, stuck: boolean, timeoutMs = 1000) => {
    const real = new LocalProcessService(undefined as never);
    const script = `console.error('load_model: 1536 MB');${stuck ? 'setInterval(() => {}, 1000)' : 'process.exit(3)'}`;
    const { app, host } = makeApp([], async (cmd, opts) =>
      cmd === broken
        ? real.execFile(process.execPath, ['-e', script], opts)
        : { stdout: '', stderr: '', code: 0, signal: null },
    );
    apps.push(app);
    await registerNetwork(app);
    await app.plugins.register(whisper, { modelPath: '/models/ggml.bin', timeoutMs });
    return host.asr.use
      .transcribe({ attachment: { kind: 'audio', data: 'data:audio/wav;base64,AAAA' } })
      .then(() => undefined)
      .catch((err: Error) => err);
  };

  it.each([
    ['ffmpeg', '音频转码超过 0.5 秒', 'Audio conversion did not finish within 0.5 s'],
    ['whisper-cli', '语音识别超过 1 秒', 'Speech recognition did not finish within 1 s'],
  ])('%s 到时限还没做完：报错说是超时、改 timeoutMs，不拿加载日志当原因', async (broken, zh, en) => {
    const err = await failing(broken, true);
    expect(err?.message).toContain(zh);
    expect(err?.message).toContain('timeoutMs');
    expect(err?.message).not.toContain('load_model');
    expect(isTextError(err) && resolveText(err.text, ['en'])).toContain(en);
  });

  it.each([
    'ffmpeg',
    'whisper-cli',
  ])('%s 自己失败：照旧带上 stderr 的末尾；时限不是整数、不限时也一样', async broken => {
    for (const timeoutMs of [1000, 1000.5, 0, -1]) {
      expect((await failing(broken, false, timeoutMs))?.message).toMatch(/失败：load_model: 1536 MB/);
    }
  });
});
