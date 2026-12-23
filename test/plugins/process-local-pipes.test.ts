import { once } from 'node:events';
import { describe, expect, it } from 'vitest';
import type { StorageService } from '../../packages/api-storage/src/index.js';
import { LocalProcessService } from '../../packages/plugin-process-local/src/index.js';

// ════════════════════════════════════════════════════════════
// 标准的三路之外另开的管道：子进程里是从 3 起的描述符，两头都能写
// ════════════════════════════════════════════════════════════

// spawn 不用 storage（仅 makeTempDir 用）；测试传空桩。
const proc = new LocalProcessService({} as unknown as StorageService);

describe.skipIf(process.platform === 'win32')('进程服务另开的管道', () => {
  it('按先后是描述符 3、4：3 上收得到子进程写的，往 4 里写的子进程读得到；wait 照常落定', async () => {
    const handle = proc.spawn('/bin/sh', ['-c', 'echo hello >&3; read -r line <&4; echo "got $line"'], { pipes: 2 });
    const [out, back] = handle.pipes;
    const [said] = await once(out, 'data');
    expect(String(said)).toBe('hello\n');
    back.write('go\n');
    expect(await handle.wait()).toMatchObject({ code: 0, stdout: 'got go\n' });
  });

  it('没要的没有；起不来的 wait 照样报错', async () => {
    const plain = proc.spawn('/usr/bin/true', []);
    expect(plain.pipes).toEqual([]);
    await plain.wait();
    const missing = proc.spawn('/zz/none', [], { pipes: 1 });
    await expect(missing.wait()).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
