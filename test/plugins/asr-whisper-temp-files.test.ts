import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type ASRService, asr } from '../../packages/api-asr/src/index.js';
import { network } from '../../packages/api-network/src/index.js';
import { type ExecResult, processService } from '../../packages/api-process/src/index.js';
import { type StorageService, storage } from '../../packages/api-storage/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import whisper from '../../packages/plugin-asr-whisper-cpp/src/index.js';
import { LocalProcessService } from '../../packages/plugin-process-local/src/index.js';
import storageLocal from '../../packages/plugin-storage-local/src/index.js';
import { defineTexts, TextError, textOf } from '../../packages/schema-i18n/src/index.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { registerNetwork } from '../fixtures/network.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 转写用的临时文件：不论成没成，转写完盘上一个目录也不留。真插件、真盘；盘满是存储的替身：到第几次写盘就写进一半、报 ENOSPC。
// ffmpeg 与 whisper-cli 也是替身
// ════════════════════════════════════════════════════════════

const AUDIO = `data:audio/amr;base64,${Buffer.from('#!AMR\n placeholder').toString('base64')}`;

let base: string;
/** 真存储所在的一边，与装着被测插件、存储是替身的一边 */
let disks: App;
let app: App;
beforeEach(() => {
  // 目录名里带空格：没引号的报错里只看那句话分不出路径到哪里为止
  base = mkdtempSync(join(tmpdir(), 'aalis asr temp-'));
  disks = new App({ logger: silentLogger() });
  app = new App({ logger: silentLogger() });
});
afterEach(async () => {
  await app.stop();
  await disks.stop();
  rmSync(base, { recursive: true, force: true });
});

/** 为真时存储已经不在：与绑定的句柄在提供者关了之后一样，调用当场抛错，不是交回一个拒绝的 Promise */
let gone: boolean;

const leftovers = () => readdirSync(join(base, 'tmp'));

/** 从第 fullFrom 次写盘起盘就满了；exec 是 ffmpeg 与 whisper-cli 的替身，fetchUntrusted 是网络服务的 */
async function boot(
  fullFrom = Number.POSITIVE_INFINITY,
  exec: (cmd: string, args: readonly string[]) => Promise<ExecResult> = async () => ({
    stdout: '转写文本',
    stderr: '',
    code: 0,
    signal: null,
  }),
  paths: { modelPath?: string; binaryPath?: string } = {},
): Promise<ASRService> {
  provideHostPaths(disks, base);
  await disks.plugins.register(storageLocal);
  const disk = disks.bind({ storage }).storage.use;
  let writes = 0;
  gone = false;
  const filling: StorageService = Object.assign(Object.create(disk) as StorageService, {
    async writeFile(uri: string, data: string | Buffer) {
      writes += 1;
      if (writes < fullFrom) return disk.writeFile(uri, data);
      await disk.writeFile(uri, data.slice(0, 4));
      throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
    },
    delete(uri: string) {
      if (gone) throw new Error('服务 "storage" 不可用');
      return disk.delete(uri);
    },
  });
  class Tools extends LocalProcessService {
    override execFile = exec;
  }
  const host = app.bind({ provide });
  host.provide.use(storage, filling);
  host.provide.use(processService, new Tools(filling));
  if (fetchUntrusted) host.provide.use(network, { fetchUntrusted } as never);
  else await registerNetwork(app);
  await app.plugins.register(whisper, { modelPath: '/models/ggml.bin', ...paths });
  return app.bind({ asr }).asr.use;
}

const transcribe = (service: ASRService, data = AUDIO) => service.transcribe({ attachment: { kind: 'audio', data } });

describe('plugin-asr-whisper-cpp：临时文件用完即清', () => {
  it('转写完不留临时目录', async () => {
    expect(await transcribe(await boot())).toEqual({ text: '转写文本' });
    expect(leftovers()).toEqual([]);
  });

  it('盘满、音频写不下：抛出写盘的原因', async () => {
    await expect(transcribe(await boot(2))).rejects.toThrow('ENOSPC');
  });

  it.each([1, 2, 3])('盘从第 %i 次写盘起就满了：不留临时目录', async fullFrom => {
    await transcribe(await boot(fullFrom)).catch(() => {});
    expect(leftovers()).toEqual([]);
  });

  it.each(['ffmpeg', 'whisper-cli'])('%s 失败：不留临时目录', async broken => {
    const service = await boot(undefined, async cmd => {
      if (cmd === broken) throw new Error(`${cmd} 起不来`);
      return { stdout: '', stderr: '', code: 0, signal: null };
    });
    await expect(transcribe(service)).rejects.toThrow(`${broken} 起不来`);
    expect(leftovers()).toEqual([]);
  });
});

it.each(['ffmpeg', 'whisper-cli'])('%s 没成：原因是它最后说的 200 字，里面没有本机路径', async broken => {
  const told = 'x'.repeat(180);
  const service = await boot(undefined, async (cmd, args) => {
    if (cmd !== broken) return { stdout: '', stderr: '', code: 0, signal: null };
    const input = args[args.indexOf(cmd === 'ffmpeg' ? '-i' : '-f') + 1];
    throw Object.assign(new Error('zz'), { result: { stderr: `${'前'.repeat(200)} ${input}${told}` } });
  });
  await expect(transcribe(service)).rejects.toThrow(/失败：前{0,20} audio\.\w+(\.wav)?x{180}$/);
});

it.each([
  [
    '模型文件不在',
    "whisper_init_from_file_with_params_no_state: failed to open '/Users/zz-someone/App Data/ggml-base.bin'\n",
    "failed to open 'ggml-base.bin'",
  ],
  [
    '动态库不在',
    "Referenced from: <0> /Users/zz-someone/whisper.cpp/bin/whisper-cli\n  Reason: tried: '/Users/zz-someone/whisper.cpp/src/libwhisper.dylib' (no such file)\n",
    "Referenced from: <0> whisper-cli\n  Reason: tried: 'libwhisper.dylib' (no such file)",
  ],
])('whisper-cli %s：原因里认得出是哪个文件，不写在哪个目录', async (_what, stderr, shown) => {
  const service = await boot(undefined, async cmd => {
    if (cmd === 'ffmpeg') return { stdout: '', stderr: '', code: 0, signal: null };
    throw Object.assign(new Error('zz'), { result: { stderr } });
  });
  const said = transcribe(service).catch((err: Error) => err.message);
  expect(await said).toContain(shown);
  expect(await said).not.toContain('zz-someone');
});

it.each([
  [
    'whisper-cli 的路径写错、起不来',
    (cmd: string) => Object.assign(new Error(`spawn ${cmd} ENOENT`), { code: 'ENOENT' }),
    'spawn whisper-cli ENOENT',
  ],
  [
    '模型文件的路径写错',
    (_cmd: string, args: readonly string[]) =>
      Object.assign(new Error('zz'), { result: { stderr: `failed to open ${args[args.indexOf('-m') + 1]}` } }),
    'failed to open ggml.bin',
  ],
])('%s，目录名里有空格：原因里只写文件名', async (_what, failure, shown) => {
  const service = await boot(
    undefined,
    async (cmd, args) => {
      if (cmd === 'ffmpeg') return { stdout: '', stderr: '', code: 0, signal: null };
      throw failure(cmd, args);
    },
    undefined,
    { binaryPath: '/Users/zz someone/My Tools/whisper-cli', modelPath: '/Users/zz someone/my models/ggml.bin' },
  );
  await expect(transcribe(service)).rejects.toThrow(new Error(`whisper-cli 失败：${shown}`));
});

it.each([
  ['读不了 file:// 指的那个文件', (args: readonly string[]) => args[args.indexOf('-i') + 1], 'a b.mp3'],
  ['写不进临时目录', (args: readonly string[]) => args.at(-1), 'audio.16k.wav'],
])('ffmpeg %s，目录名里有空格：原因里只写文件名', async (_what, file, shown) => {
  const service = await boot(undefined, async (_cmd, args) => {
    const stderr = `Error opening ${file(args)}.\nConversion failed`;
    throw Object.assign(new Error('zz'), { result: { stderr } });
  });
  await expect(transcribe(service, 'file:///Users/zz someone/App Data/a b.mp3')).rejects.toThrow(
    new Error(`ffmpeg 转码失败：Error opening ${shown}.\nConversion failed`),
  );
});

it('子进程被信号停掉、标准错误是空的：原因写进程服务的报错', async () => {
  const service = await boot(undefined, async cmd => {
    if (cmd === 'ffmpeg') return { stdout: '', stderr: '', code: 0, signal: null };
    throw Object.assign(new Error('execFile whisper-cli 退出码 null (signal SIGKILL)：'), { result: { stderr: '\n' } });
  });
  await expect(transcribe(service)).rejects.toThrow(
    'whisper-cli 失败：execFile whisper-cli 退出码 null (signal SIGKILL)',
  );
});

const inHome = async () => {
  throw new Error("EACCES: permission denied, open '/Users/zz-someone/App Data/audio.bin'");
};
it.each([
  ['临时目录建不成', AUDIO, [processService, { makeTempDir: inHome }], "EACCES: permission denied, open 'audio.bin'"],
  ['临时音频写不进盘', AUDIO, [storage, { writeFile: inHome }], "EACCES: permission denied, open 'audio.bin'"],
  ['不认的来源', '/Users/zz-someone/App Data/a.mp3', [storage, {}], '不支持的附件来源：a.mp3'],
  ['网址写坏了', 'https://bad host.invalid/a?rkey=SIGNED', [storage, {}], '网址写错了：…'],
])('%s：原因里不写在本机哪个目录，也不写签名', async (_what, data, [service, broken], said) => {
  const transcriber = await boot(undefined, undefined, async (_caller, url) => {
    throw new Error(`网址写错了：${url}`);
  });
  app.bind({ provide }).provide.use(service as typeof storage, broken as never, { priority: 200 });
  await expect(transcribe(transcriber, data)).rejects.toThrow(new Error(said));
});

it('音频没备好的原因是文字对象、里面没有位置的：照旧可译', async () => {
  const service = await boot();
  const full = defineTexts({ ns: 'test/asr-temp', language: 'zh-CN', source: { full: '盘满了' } })('full');
  const writeFile = async () => {
    throw new TextError(full);
  };
  app.bind({ provide }).provide.use(storage, { writeFile } as never, { priority: 200 });
  expect(textOf(await transcribe(service).catch((err: unknown) => err))).toBe(full);
});

it('下载途中中止：抛中止原因', async () => {
  const stop = new AbortController();
  const service = await boot(undefined, undefined, async () => {
    stop.abort(new Error('不要了'));
    throw new Error('fetch failed');
  });
  const attachment = { kind: 'audio' as const, data: 'https://a.invalid/a.mp3' };
  const said = service.transcribe({ attachment, signal: stop.signal }).catch((err: unknown) => err);
  expect(await said).toBe(stop.signal.reason);
});

it('清理时存储已经不在（停机时它先关了）：清理不抛错，转写报的仍是原来的原因', async () => {
  const service = await boot(undefined, async () => {
    gone = true;
    throw new Error('转码停下了');
  });
  await expect(transcribe(service)).rejects.toThrow('转码停下了');
});

it('盘满时进程服务建不成临时目录：抛出写盘的原因，不留下建到一半的目录', async () => {
  await boot(1);
  await expect(app.bind({ processService }).processService.use.makeTempDir('zz')).rejects.toThrow('ENOSPC');
  expect(leftovers()).toEqual([]);
});

it.each([
  ['内联的写进临时目录', AUDIO, /\/tmp\/whisper-[^/]+\/audio\.bin$/],
  ['file:// 直接用它指的文件', 'file:///zz/voice.amr', /^\/zz\/voice\.amr$/],
  ['存储地址解析成本地路径', 'data:/voice.amr', /^\/.+\/voice\.amr$/],
])('交给 ffmpeg 的音频：%s', async (_label, data, path) => {
  const inputs: string[] = [];
  const service = await boot(undefined, async (cmd, args) => {
    if (cmd === 'ffmpeg') inputs.push(args[args.indexOf('-i') + 1]);
    return { stdout: '', stderr: '', code: 0, signal: null };
  });
  await disks.bind({ storage }).storage.use.writeFile('data:/voice.amr', 'placeholder');
  await transcribe(service, data);
  expect(inputs).toEqual([expect.stringMatching(path)]);
});
