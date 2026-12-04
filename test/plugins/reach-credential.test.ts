import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AccessTier, ReachRequest } from '../../packages/api-reach/src/index.js';
import { issueCredential } from '../../packages/plugin-reach/src/credential.js';
import { PROJECT, reachOf } from '../fixtures/reach.js';

// ════════════════════════════════════════════════════════════
// 触及凭据：签发时定下场所的主目录；命令在哪执行、判定、沙箱策略与子进程环境每次按会话当时的触及（改档立即生效）。签发时
// 没有本地效果的凭据在这次调用里一直没有。回给模型的话按原因写，不带档位名。触及由用例直接给（一个可以中途换档的函数），
// 不起插件。
// ════════════════════════════════════════════════════════════

const deps = { userHome: '/u', instancePrefix: 'AALIS_', loginEnv: async () => ({ PATH: '/usr/bin' }) };

/** 一张凭据与换档的把手；loginEnv 不给时取环境当场交回 */
function issue(
  first: AccessTier,
  input: Parameters<typeof reachOf>[0] = {},
  loginEnv: () => Promise<Record<string, string>> = deps.loginEnv,
) {
  let tier = first;
  const credential = issueCredential(() => reachOf({ ...PROJECT, ...input, tier }), { ...deps, loginEnv });
  return {
    credential,
    set(next: AccessTier) {
      tier = next;
    },
  };
}

const READ: ReachRequest = { effect: 'read', path: '/u/code/proj/a.ts' };

describe('凭据按会话当时的触及', () => {
  it('一次调用中途换档：exec、沙箱策略与子进程环境随之变，报错写现在在哪跑；主目录照签发时', async () => {
    const { credential, set } = issue('workspace');
    expect(credential.exec).toBe('sandbox');
    expect(credential.sandboxPolicy().network).toBe('on');

    set('full');
    expect(credential.exec).toBe('host');
    expect(() => credential.sandboxPolicy()).toThrow('不在沙箱里执行（host）');
    expect(await credential.processEnv('host')).toEqual({ PATH: '/usr/bin' });
    expect(credential.home).toBe('/u/code/proj');

    set('off');
    expect(credential.exec).toBe('none');
    await expect(credential.processEnv('host')).rejects.toThrow('没有本地效果');
    expect(credential.home).toBe('/u/code/proj');

    set('isolated');
    expect(credential.exec).toBe('sandbox');
    expect(credential.sandboxPolicy().network).toBe('off');
  });

  it('存储兜底的判定（allows）同样随中途换档：改到关闭档判不行，改到隔离档只有围栏里的行', () => {
    const { credential, set } = issue('workspace');
    expect(credential.allows('read', '/u/elsewhere/x')).toBe(true);
    set('off');
    expect(credential.allows('read', '/u/code/proj/a.ts')).toBe(false);
    set('isolated');
    expect(credential.allows('read', '/u/code/proj/a.ts')).toBe(true);
    expect(credential.allows('read', '/u/elsewhere/x')).toBe(false);
  });

  it('取子进程环境要等的期间会话关掉了本机的读写与执行：等完不交出环境', async () => {
    let landed!: (env: Record<string, string>) => void;
    const { credential, set } = issue('workspace', {}, () => new Promise(resolve => (landed = resolve)));
    const pending = credential.processEnv('host');
    set('off');
    landed({ PATH: '/usr/bin' });
    await expect(pending).rejects.toThrow('没有本地效果');
  });

  describe('沙箱里的那一份还要往本会话临时区写 npm 的用户配置', () => {
    let sessionTmp: string;
    beforeEach(() => {
      sessionTmp = mkdtempSync(join(tmpdir(), 'zz-reach-env-'));
    });
    afterEach(() => rmSync(sessionTmp, { recursive: true, force: true }));

    it('取 login shell 环境的期间关掉的：不写那份配置，不交出环境', async () => {
      let landed!: (env: Record<string, string>) => void;
      const { credential, set } = issue('workspace', { sessionTmp }, () => new Promise(resolve => (landed = resolve)));
      const pending = credential.processEnv('sandbox');
      set('off');
      landed({ PATH: '/usr/bin' });
      await expect(pending).rejects.toThrow('没有本地效果');
      expect(readdirSync(sessionTmp)).toEqual([]);
    });

    it('写那份配置的期间关掉的：同样不交出环境', async () => {
      const { credential, set } = issue('workspace', { sessionTmp }, async () => {
        // 环境当场交回；之后的读写文件要到后面的事件循环才做完，那时档位已经改了
        setImmediate(() => set('off'));
        return { PATH: '/usr/bin' };
      });
      await expect(credential.processEnv('sandbox')).rejects.toThrow('没有本地效果');
    });
  });

  it('签发时没有本地效果的凭据，这次调用里一直没有：中途升档不生效（主目录与本会话临时区是签发时备的）', async () => {
    let shells = 0;
    const { credential, set } = issue('off', {}, async () => {
      shells += 1;
      return {};
    });
    set('workspace');
    expect(credential.exec).toBe('none');
    expect(credential.home).toBeUndefined();
    expect(await credential.require(READ)).toEqual({
      allowed: false,
      message: '读 /u/code/proj/a.ts：这个会话关掉了本机的读写与执行，没有本地效果',
    });
    expect(credential.allows('read', '/u/code/proj/a.ts')).toBe(false);
    expect(() => credential.sandboxPolicy()).toThrow('没有沙箱策略');
    await expect(credential.processEnv('host')).rejects.toThrow('没有本地效果');
    expect(shells, '没有本地效果时不去取 login shell 的环境').toBe(0);
  });
});

describe('回给模型的话按原因写，不带档位名', () => {
  const message = async (tier: AccessTier, request: ReachRequest, input: Parameters<typeof reachOf>[0] = {}) => {
    const verdict = await issue(tier, input).credential.require(request);
    return verdict.allowed ? 'allowed' : verdict.message;
  };

  it('范围外读、范围外写、沙箱外执行、默认不联网、落点、宿主控制面、拒读清单、越界策略为拒', async () => {
    expect([
      await message('isolated', { effect: 'read', path: '/u/elsewhere/x' }),
      await message('workspace', { effect: 'write', path: '/u/elsewhere/x' }),
      await message('workspace', { effect: 'exec', host: true }),
      await message('readonly', { effect: 'network' }),
      await message('workspace', { effect: 'write', path: '/u/.gitconfig' }),
      await message('workspace', { effect: 'write', path: '/u/.aalis/aalis.config.yaml' }),
      await message('workspace', { effect: 'read', path: '/u/.ssh/id_ed25519' }),
      await message('isolated', { effect: 'read', path: '/u/elsewhere/x' }, { onBoundary: 'deny' }),
    ]).toEqual([
      '读 /u/elsewhere/x：不在这个会话可读的范围里，要 owner 批准，这里没有可用的审批',
      '写 /u/elsewhere/x：超出了可写范围，要 owner 批准，这里没有可用的审批',
      '在沙箱外执行命令：要在沙箱外执行，要 owner 批准，这里没有可用的审批',
      '执行要联网的命令：这个会话默认不联网，要 owner 批准，这里没有可用的审批',
      '写 /u/.gitconfig：这里会被自动执行或用于持久化，要 owner 批准，这里没有可用的审批',
      '写 /u/.aalis/aalis.config.yaml：这是本应用自己的配置、数据或运行中的代码，要 owner 批准，这里没有可用的审批',
      '读 /u/.ssh/id_ed25519：在拒读清单里（密钥、凭据、浏览器资料、本应用的内部数据），要 owner 批准，这里没有可用的审批',
      '读 /u/elsewhere/x：不在这个会话可读的范围里，越界策略是直接拒绝',
    ]);
  });

  it('没有本地效果：写会话关掉了；签发方给了缘由的写它；一次调用中途关掉的也写会话关掉了', async () => {
    expect(await message('off', READ)).toBe('读 /u/code/proj/a.ts：这个会话关掉了本机的读写与执行，没有本地效果');
    const detached = issueCredential(() => reachOf({ tier: 'off' }), deps, '这个子会话找不到根会话（父会话链断了）');
    expect(await detached.require(READ)).toEqual({
      allowed: false,
      message: '读 /u/code/proj/a.ts：这个子会话找不到根会话（父会话链断了），没有本地效果',
    });
    const { credential, set } = issue('workspace');
    set('off');
    expect(await credential.require(READ)).toEqual({
      allowed: false,
      message: '读 /u/code/proj/a.ts：这个会话关掉了本机的读写与执行，没有本地效果',
    });
  });
});
