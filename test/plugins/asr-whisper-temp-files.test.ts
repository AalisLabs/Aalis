import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type ASRService, asr } from '../../packages/api-asr/src/index.js';
import { type ExecResult, processService } from '../../packages/api-process/src/index.js';
import { type StorageService, storage } from '../../packages/api-storage/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import whisper from '../../packages/plugin-asr-whisper-cpp/src/index.js';
import { LocalProcessService } from '../../packages/plugin-process-local/src/index.js';
import storageLocal from '../../packages/plugin-storage-local/src/index.js';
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
  base = mkdtempSync(join(tmpdir(), 'aalis-asr-temp-'));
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

/** 从第 fullFrom 次写盘起盘就满了；exec 是 ffmpeg 与 whisper-cli 的替身 */
async function boot(
  fullFrom = Number.POSITIVE_INFINITY,
  exec: (cmd: string, args: readonly string[]) => Promise<ExecResult> = async () => ({
    stdout: '转写文本',
    stderr: '',
    code: 0,
    signal: null,
  }),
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
  await registerNetwork(app);
  await app.plugins.register(whisper, { modelPath: '/models/ggml.bin' });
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
