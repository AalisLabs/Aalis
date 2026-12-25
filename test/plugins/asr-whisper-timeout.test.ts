import { afterEach, describe, expect, it } from 'vitest';
import { asr } from '../../packages/api-asr/src/index.js';
import { processService, type SpawnOptions } from '../../packages/api-process/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import whisper from '../../packages/plugin-asr-whisper-cpp/src/index.js';
import { LocalProcessService } from '../../packages/plugin-process-local/src/index.js';
import { isTextError, resolveText } from '../../packages/schema-i18n/src/index.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 一条语音的转码与识别各有一份时限：到时停掉正在跑的子进程，报成超时，写明改哪一项，不拿 stderr 末尾（多半是加载模型的
// 日志）当原因。子进程是真的，由进程服务随信号停掉
// ════════════════════════════════════════════════════════════

type Exec = (cmd: string, opts?: SpawnOptions) => Promise<unknown>;

function makeApp(exec: Exec) {
  const app = new App({ logger: silentLogger() });
  // 宿主侧按根激活取绑定接口：桩服务与真实插件经同一条发布门面进容器
  const host = app.bind({ provide, asr });
  host.provide.use(processService, {
    execFile: (cmd: string, _args: readonly string[], opts?: SpawnOptions) => exec(cmd, opts),
    makeTempDir: async () => ({ path: '/tmp/whisper-test', uri: 'tmp:/whisper-test', cleanup: async () => {} }),
  } as never);
  host.provide.use(storage, {
    writeFile: async () => {},
    readFile: async () => '识别结果',
  } as never);
  return { app, host };
}

describe('plugin-asr-whisper-cpp：转码与识别的时限', () => {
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

  /** broken 这一段换成真的子进程：往 stderr 写一行加载日志，stuck 时一直不退，否则当即失败 */
  const failing = async (broken: string, stuck: boolean, timeoutMs = 1000) => {
    const real = new LocalProcessService(undefined as never);
    const script = `console.error('load_model: 1536 MB');${stuck ? 'setInterval(() => {}, 1000)' : 'process.exit(3)'}`;
    const { app, host } = makeApp(async (cmd, opts) =>
      cmd === broken
        ? real.execFile(process.execPath, ['-e', script], opts)
        : { stdout: '', stderr: '', code: 0, signal: null },
    );
    apps.push(app);
    await app.plugins.register(whisper, { modelPath: '/models/ggml.bin', timeoutMs });
    return host.asr.use
      .transcribe({ attachment: { kind: 'audio', data: 'data:audio/wav;base64,AAAA' } })
      .then(() => undefined)
      .catch((err: Error) => err);
  };

  it.each([
    'ffmpeg',
    'whisper-cli',
  ])('%s 到时限还没做完：报错说是超时、改 timeoutMs，不拿加载日志当原因', async broken => {
    const err = await failing(broken, true);
    expect(err?.message).toContain('转码或识别超过 1 秒');
    expect(err?.message).toContain('timeoutMs');
    expect(err?.message).not.toContain('load_model');
    expect(isTextError(err) && resolveText(err.text, ['en'])).toContain('did not finish within 1 s');
  });

  it('识别有整份时限，转码用掉的不从里面扣', async () => {
    const real = new LocalProcessService(undefined as never);
    const { app, host } = makeApp((_cmd, opts) =>
      real.execFile(process.execPath, ['-e', 'setTimeout(() => {}, 900)'], opts),
    );
    apps.push(app);
    await app.plugins.register(whisper, { modelPath: '/models/ggml.bin', timeoutMs: 1500 });
    const attachment = { kind: 'audio' as const, data: 'data:audio/wav;base64,AAAA' };
    expect(await host.asr.use.transcribe({ attachment })).toEqual({ text: '识别结果' });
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
