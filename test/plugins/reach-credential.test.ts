import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Judgment } from '../../packages/api-authority/src/index.js';
import type { AccessTier, ReachRequest } from '../../packages/api-reach/src/index.js';
import { issueCredential } from '../../packages/plugin-reach/src/credential.js';
import { allows, CODE_DIR, LIMITS, LISTS, PROJECT, PROXY, reachOf, SESSION_TMP } from '../fixtures/reach.js';

// ════════════════════════════════════════════════════════════
// 触及凭据：签发时定下场所的主目录；命令在哪执行、判定、沙箱策略与子进程环境每次按会话当时的触及（改档立即生效）。签发时
// 没有本地效果的凭据在这次调用里一直没有。回给模型的话按原因写，不带档位名。触及由用例直接给（一个可以中途换档的函数），
// 不起插件。
// ════════════════════════════════════════════════════════════

const deps = {
  npmrc: '/u/.npmrc',
  instancePrefix: 'AALIS_',
  owner: true,
  baseEnv: async () => ({ PATH: '/usr/bin' }),
  canonical: async (path: string) => path,
  noSandbox: () => undefined,
  expectWrite: () => () => {},
  touched: () => undefined,
};

/** 一张凭据与换档的把手；baseEnv 不给时取环境当场交回 */
function issue(
  first: AccessTier,
  input: Parameters<typeof reachOf>[0] = {},
  baseEnv: () => Promise<Record<string, string>> = deps.baseEnv,
) {
  let tier = first;
  const credential = issueCredential(() => reachOf({ ...PROJECT, ...input, tier }), { ...deps, baseEnv });
  return {
    credential,
    set(next: AccessTier) {
      tier = next;
    },
  };
}

const READ: ReachRequest = { effect: 'read', path: '/u/code/proj/a.ts' };

describe('凭据按会话当时的触及', () => {
  it('一次调用中途换档：exec、沙箱策略与子进程环境随之变，报错写现在在哪跑；主目录与本会话临时区照签发时', async () => {
    const { credential, set } = issue('workspace');
    expect(credential.exec).toBe('sandbox');
    expect(credential.sessionTmp).toBe(SESSION_TMP);
    expect(credential.sandboxPolicy().network).toEqual({ proxyPort: PROXY.port });

    set('full');
    expect(credential.exec).toBe('host');
    expect(() => credential.sandboxPolicy()).toThrow('不在沙箱里执行（host）');
    expect(await credential.processEnv('host')).toEqual({ PATH: '/usr/bin' });
    expect(credential.home).toBe('/u/code/proj');

    set('off');
    expect(credential.exec).toBe('none');
    await expect(credential.processEnv('host')).rejects.toThrow('没有本地效果');
    expect(credential.home).toBe('/u/code/proj');
    expect(credential.sessionTmp).toBe(SESSION_TMP);

    set('isolated');
    expect(credential.exec).toBe('sandbox');
    expect(credential.sandboxPolicy().network).toBe('off');
  });

  it('存储兜底的判定（permitted）同样随中途换档：改到关闭档判不行，改到隔离档只有围栏里的行', async () => {
    const { credential, set } = issue('workspace');
    expect(await allows(credential, 'read', '/u/elsewhere/x')).toBe(true);
    set('off');
    expect(await allows(credential, 'read', '/u/code/proj/a.ts')).toBe(false);
    set('isolated');
    expect(await allows(credential, 'read', '/u/code/proj/a.ts')).toBe(true);
    expect(await allows(credential, 'read', '/u/elsewhere/x')).toBe(false);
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
    // 插件给的本会话临时区是真实路径（激活时取临时区根的真实路径），macOS 的系统临时目录经 /var 这个链接
    beforeEach(() => {
      sessionTmp = realpathSync(mkdtempSync(join(tmpdir(), 'zz-reach-env-')));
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
    expect(credential.sessionTmp).toBeUndefined();
    expect(await credential.require([READ])).toEqual({
      allowed: false,
      message: '读 /u/code/proj/a.ts：这个会话关掉了本机的读写与执行，没有本地效果',
    });
    expect(await allows(credential, 'read', '/u/code/proj/a.ts')).toBe(false);
    expect(() => credential.sandboxPolicy()).toThrow('没有沙箱策略');
    await expect(credential.processEnv('host')).rejects.toThrow('没有本地效果');
    expect(shells, '没有本地效果时不去取 login shell 的环境').toBe(0);
  });
});

describe('回给模型的话按原因写，不带档位名', () => {
  const message = async (tier: AccessTier, request: ReachRequest, input: Parameters<typeof reachOf>[0] = {}) => {
    const verdict = await issue(tier, input).credential.require([request]);
    return verdict.allowed ? 'allowed' : verdict.message;
  };

  it('范围外读、范围外写、沙箱外执行、默认不联网、只有写要批的、读写都要批的、环境变量、要人批时直接拒绝', async () => {
    expect([
      await message('isolated', { effect: 'read', path: '/u/elsewhere/x' }),
      await message('workspace', { effect: 'write', path: '/u/elsewhere/x' }),
      await message('workspace', { effect: 'exec', host: true }),
      await message('readonly', { effect: 'network' }),
      await message('workspace', { effect: 'write', path: '/u/.gitconfig' }),
      await message('workspace', { effect: 'write', path: '/u/.aalis/aalis.config.yaml' }),
      await message('workspace', { effect: 'read', path: '/u/.ssh/id_ed25519' }),
      await message('workspace', { effect: 'read', env: true }),
      await message('isolated', { effect: 'read', path: '/u/elsewhere/x' }, { onBoundary: 'deny' }),
    ]).toEqual([
      '读 /u/elsewhere/x：不在这个会话可读的范围里，要 owner 批准，这里没有可用的审批',
      '写 /u/elsewhere/x：超出了可写范围，要 owner 批准，这里没有可用的审批',
      '在沙箱外执行命令：要在沙箱外执行，要 owner 批准，这里没有可用的审批',
      '联网：这个会话默认不联网，要 owner 批准，这里没有可用的审批',
      '写 /u/.gitconfig：改要批的位置（会被自动执行或生效的，或你列进来的），要 owner 批准，这里没有可用的审批',
      '写 /u/.aalis/aalis.config.yaml：改要批的位置（会被自动执行或生效的，或你列进来的），要 owner 批准，这里没有可用的审批',
      '读 /u/.ssh/id_ed25519：读写都要批的位置（密钥、凭据、私人数据，或你列进来的），要 owner 批准，这里没有可用的审批',
      '读环境变量：读写都要批的位置（密钥、凭据、私人数据，或你列进来的），要 owner 批准，这里没有可用的审批',
      '读 /u/elsewhere/x：不在这个会话可读的范围里，这个会话要人批时直接拒绝',
    ]);
  });

  it('没有本地效果：写会话关掉了；签发方给了缘由的写它；一次调用中途关掉的也写会话关掉了', async () => {
    expect(await message('off', READ)).toBe('读 /u/code/proj/a.ts：这个会话关掉了本机的读写与执行，没有本地效果');
    const detached = issueCredential(() => reachOf({ tier: 'off' }), deps, '这个子会话找不到根会话（父会话链断了）');
    expect(await detached.require([READ])).toEqual({
      allowed: false,
      message: '读 /u/code/proj/a.ts：这个子会话找不到根会话（父会话链断了），没有本地效果',
    });
    const { credential, set } = issue('workspace');
    set('off');
    expect(await credential.require([READ])).toEqual({
      allowed: false,
      message: '读 /u/code/proj/a.ts：这个会话关掉了本机的读写与执行，没有本地效果',
    });
  });
});

describe('没有可用的沙箱', () => {
  const REASON = { i18n: 'zz', key: 'zz', source: 'zz-没有沙箱' };
  /** 签发时交给凭据的「此刻没有可用的沙箱的原因」是 REASON */
  const unsandboxed = (onBoundary: 'ask' | 'deny' = 'ask') =>
    issueCredential(() => reachOf({ ...PROJECT, onBoundary }), { ...deps, noSandbox: () => REASON });
  const HOST: ReachRequest = { effect: 'exec', host: true };

  it('在沙箱外执行：卡上、没有审批时与要人批时直接拒绝时的回话写明没有可用的沙箱与原因，要在本机直接执行', async () => {
    const judged: Judgment[][] = [];
    const approve = async (judgments: readonly Judgment[]) => {
      judged.push([...judgments]);
      return { ok: true } as const;
    };
    expect(await unsandboxed().require([HOST], approve)).toEqual({ allowed: true });
    expect(judged).toEqual([
      [{ ok: true, inRange: false, ask: '在沙箱外执行命令：没有可用的沙箱（zz-没有沙箱），要在本机直接执行' }],
    ]);
    expect(await unsandboxed().require([HOST])).toEqual({
      allowed: false,
      message: '在沙箱外执行命令：没有可用的沙箱（zz-没有沙箱），要在本机直接执行，要 owner 批准，这里没有可用的审批',
    });
    expect(await unsandboxed('deny').require([HOST])).toEqual({
      allowed: false,
      message: '在沙箱外执行命令：没有可用的沙箱（zz-没有沙箱），要在本机直接执行，这个会话要人批时直接拒绝',
    });
  });

  it('别的原因照旧写：没有可用的沙箱只改在沙箱外执行那一句', async () => {
    expect(await unsandboxed().require([{ effect: 'write', path: '/u/elsewhere/x' }])).toEqual({
      allowed: false,
      message: '写 /u/elsewhere/x：超出了可写范围，要 owner 批准，这里没有可用的审批',
    });
  });
});

describe('一次调用要碰的全部目标一起判，交给守卫', () => {
  /** 记下交给守卫的判定，回 verdict */
  function guard(verdict: { ok: true } | { ok: false; reason: string } = { ok: true }) {
    const judged: Judgment[][] = [];
    return {
      judged,
      approve: async (judgments: readonly Judgment[]) => {
        judged.push([...judgments]);
        return verdict;
      },
    };
  }
  const OUT = '/u/elsewhere/x';

  it('放行的与要问的都交：档位许可的（判定放行）在范围内，要问的在范围外、带原因；守卫过了就放行', async () => {
    const g = guard();
    const isolated = issue('isolated').credential;
    expect(await isolated.require([READ, { effect: 'read', path: OUT }], g.approve)).toEqual({ allowed: true });
    // 工作区档：读整台机器、写会话的目录、命令在沙箱里跑，都在许可里
    const workspace = issue('workspace', { sharedReadRoots: ['/u/shared'] }).credential;
    expect(
      await workspace.require(
        [
          { effect: 'write', path: '/u/code/proj/a.ts' },
          READ,
          { effect: 'read', path: '/u/shared/s.md' },
          { effect: 'read', path: OUT },
          { effect: 'exec', host: false },
          { effect: 'write', path: '/u/shared/s.md' },
        ],
        g.approve,
      ),
    ).toEqual({ allowed: true });
    expect(await isolated.require([{ effect: 'exec', host: false }, { effect: 'network' }], g.approve)).toEqual({
      allowed: true,
    });
    expect(
      await isolated.require(
        [
          { effect: 'write', path: '/u/code/proj/a.ts' },
          { effect: 'write', path: OUT },
          { effect: 'exec', host: true },
        ],
        g.approve,
      ),
    ).toEqual({ allowed: true });
    expect(await isolated.require([{ effect: 'read', env: true }], g.approve)).toEqual({ allowed: true });
    // 全机档：整台机器都在许可里，受保护的也不拦
    const full = issue('full').credential;
    expect(
      await full.require(
        [
          { effect: 'write', path: OUT },
          { effect: 'exec', host: true },
          { effect: 'read', env: true },
        ],
        g.approve,
      ),
    ).toEqual({ allowed: true });
    // 只读档：读整台机器在许可里，写只许本会话临时区
    const readonly = issue('readonly').credential;
    expect(
      await readonly.require(
        [
          { effect: 'read', path: OUT },
          { effect: 'write', path: OUT },
        ],
        g.approve,
      ),
    ).toEqual({ allowed: true });
    expect(g.judged).toEqual([
      [
        { ok: true, inRange: true },
        { ok: true, inRange: false, ask: `读 ${OUT}：不在这个会话可读的范围里` },
      ],
      [
        { ok: true, inRange: true },
        { ok: true, inRange: true },
        { ok: true, inRange: true },
        { ok: true, inRange: true },
        { ok: true, inRange: true },
        { ok: true, inRange: false, ask: '写 /u/shared/s.md：超出了可写范围' },
      ],
      [
        { ok: true, inRange: true },
        { ok: true, inRange: false, ask: '联网：这个会话默认不联网' },
      ],
      [
        { ok: true, inRange: true },
        { ok: true, inRange: false, ask: `写 ${OUT}：超出了可写范围` },
        { ok: true, inRange: false, ask: '在沙箱外执行命令：要在沙箱外执行' },
      ],
      [{ ok: true, inRange: false, ask: '读环境变量：读写都要批的位置（密钥、凭据、私人数据，或你列进来的）' }],
      [
        { ok: true, inRange: true },
        { ok: true, inRange: true },
        { ok: true, inRange: true },
      ],
      [
        { ok: true, inRange: true },
        { ok: true, inRange: false, ask: `写 ${OUT}：超出了可写范围` },
      ],
    ]);
  });

  it('有拒的不交守卫，回第一个拒的话；守卫不准时回它的原因', async () => {
    const g = guard();
    const denied = issue('isolated', { onBoundary: 'deny' }).credential;
    expect(await denied.require([READ, { effect: 'read', path: OUT }], g.approve)).toEqual({
      allowed: false,
      message: `读 ${OUT}：不在这个会话可读的范围里，这个会话要人批时直接拒绝`,
    });
    expect(g.judged).toEqual([]);
    const refusing = guard({ ok: false, reason: '<守卫的原因>' });
    expect(await issue('isolated').credential.require([{ effect: 'read', path: OUT }], refusing.approve)).toEqual({
      allowed: false,
      message: '<守卫的原因>',
    });
  });

  it('批过的目标存储兜底认：读与写都连它下面也认（下面另有自己条目的照旧不认）；批过写的不连带读；没批的不认', async () => {
    const { credential } = issue('isolated');
    expect(await allows(credential, 'read', OUT)).toBe(false);
    await credential.require(
      [
        { effect: 'read', path: OUT },
        { effect: 'write', path: `${OUT}/w` },
      ],
      guard().approve,
    );
    expect(await allows(credential, 'read', OUT)).toBe(true);
    expect(await allows(credential, 'read', `${OUT}/sub/y`)).toBe(true);
    expect(await allows(credential, 'read', `${OUT}/.env`)).toBe(false);
    expect(await allows(credential, 'write', `${OUT}/w`)).toBe(true);
    expect(await allows(credential, 'write', `${OUT}/w/y`)).toBe(true);
    expect(await allows(credential, 'write', `${OUT}/w/.env`)).toBe(false);
    expect(await allows(credential, 'write', `${OUT}/x`)).toBe(false);
    const writeOnly = issue('isolated').credential;
    await writeOnly.require([{ effect: 'write', path: '/u/other/w' }], guard().approve);
    expect(await allows(writeOnly, 'write', '/u/other/w')).toBe(true);
    expect(await allows(writeOnly, 'read', '/u/other/w'), '批过写的不连带读').toBe(false);
    expect(await allows(credential, 'read', '/u/other')).toBe(false);
    const refused = issue('isolated').credential;
    await refused.require([{ effect: 'read', path: OUT }], guard({ ok: false, reason: '不准' }).approve);
    expect(await allows(refused, 'read', OUT)).toBe(false);
  });

  it('碰了哪里：判定放行、存储接着按它动手的才报；没动手的、不在这次目标里的、守卫不准的一批里范围内的都不报', async () => {
    const touched: string[] = [];
    const watched = () =>
      issueCredential(() => reachOf({ ...PROJECT, tier: 'isolated' }), {
        ...deps,
        touched: path => void touched.push(path),
      });
    const passed = watched();
    await passed.require([READ, { effect: 'read', path: OUT }], guard().approve);
    expect(touched).toEqual([]);
    for (const path of [OUT, '/u/code/proj/b.ts']) expect(await allows(passed, 'read', path), path).toBe(true);
    expect(touched).toEqual([OUT]);
    const refused = watched();
    await refused.require([READ, { effect: 'read', path: OUT }], guard({ ok: false, reason: '不准' }).approve);
    expect(await allows(refused, 'read', '/u/code/proj/a.ts')).toBe(true);
    expect(touched).toEqual([OUT]);
  });

  it('沙箱策略带上这次调用批过的目标（范围外写的根、联网）；守卫不准的不带', async () => {
    const asked: ReachRequest[] = [{ effect: 'write', path: OUT }, { effect: 'network' }];
    const { credential } = issue('isolated');
    await credential.require(asked, guard().approve);
    expect(credential.sandboxPolicy().write).toContain(OUT);
    expect(credential.sandboxPolicy().network).toEqual({ proxyPort: PROXY.port });
    const refused = issue('isolated').credential;
    await refused.require(asked, guard({ ok: false, reason: '不准' }).approve);
    expect(refused.sandboxPolicy().write).not.toContain(OUT);
    expect(refused.sandboxPolicy().network).toBe('off');
  });

  it('沙箱里的命令该联网却没有公网代理：沙箱策略不联网，networkUnavailable 是原因；有代理、不该联网与命令不在沙箱里跑时没有', async () => {
    const missing = { proxy: { unavailable: '<没有代理的原因>' } };
    const { credential, set } = issue('workspace', missing);
    expect(credential.sandboxPolicy().network).toBe('off');
    expect(credential.networkUnavailable).toBe('<没有代理的原因>');
    expect(issue('workspace').credential.networkUnavailable).toBeUndefined();
    // 默认不联网的，批过联网之后才算该联网
    const offline = issue('readonly', missing).credential;
    expect(offline.networkUnavailable).toBeUndefined();
    await offline.require([{ effect: 'network' }], guard().approve);
    expect(offline.networkUnavailable).toBe('<没有代理的原因>');
    expect(offline.sandboxPolicy().network).toBe('off');
    set('full');
    expect(credential.networkUnavailable).toBeUndefined();
  });

  it('批过的受保护目录连它下面一起认，读与写各批各的', async () => {
    const { credential } = issue('workspace');
    expect(await allows(credential, 'read', '/u/.ssh/id')).toBe(false);
    await credential.require([{ effect: 'read', path: '/u/.ssh' }], guard().approve);
    expect(await allows(credential, 'read', '/u/.ssh')).toBe(true);
    expect(await allows(credential, 'read', '/u/.ssh/id')).toBe(true);
    expect(await allows(credential, 'write', '/u/.ssh/id'), '批过读的不连带写').toBe(false);
    await credential.require([{ effect: 'write', path: '/u/code/proj/.husky' }], guard().approve);
    expect(await allows(credential, 'write', '/u/code/proj/.husky/pre-commit')).toBe(true);
    expect(await allows(credential, 'write', '/u/code/proj/sub/.husky/pre-commit')).toBe(false);
  });

  it('存储兜底按整个换掉判（改名、删除、移走）：装着某条写成具体位置的规则的根的目录要问、不认，批过这一个之后认，里面受保护的照旧不认', async () => {
    const { credential } = issue('workspace', { extraRoots: ['/opt/plugins'] });
    expect(await allows(credential, 'write', '/opt/plugins')).toBe(true);
    expect(await allows(credential, 'write', '/opt/plugins', true)).toBe(false);
    expect(await allows(credential, 'write', '/opt/plugins/other', true)).toBe(true);
    await credential.require([{ effect: 'write', path: '/opt/plugins' }], guard().approve);
    expect(await allows(credential, 'write', '/opt/plugins', true), '不是按整个换掉批的').toBe(false);
    await credential.require([{ effect: 'write', path: '/opt/plugins', whole: true }], guard().approve);
    expect(await allows(credential, 'write', '/opt/plugins', true)).toBe(true);
    expect(await allows(credential, 'write', `${CODE_DIR}/index.js`)).toBe(false);
  });

  it('没给守卫的（不经工具的调用方）：要问的照旧回这里没有可用的审批', async () => {
    expect(await issue('isolated').credential.require([{ effect: 'read', path: OUT }])).toEqual({
      allowed: false,
      message: `读 ${OUT}：不在这个会话可读的范围里，要 owner 批准，这里没有可用的审批`,
    });
  });

  it('路径先取规整的写法再判，交给守卫的话与批过的目标都按规整的写法；存储兜底给的路径也先规整', async () => {
    const canonical = async (path: string) => path.replace(/^\/alias/, '/u/code/proj');
    const credential = issueCredential(() => reachOf({ ...PROJECT, tier: 'isolated' }), { ...deps, canonical });
    const g = guard();
    expect(await credential.require([{ effect: 'read', path: '/alias/a.ts' }], g.approve)).toEqual({ allowed: true });
    expect(g.judged).toEqual([[{ ok: true, inRange: true }]]);
    expect(await allows(credential, 'write', '/alias/b.ts')).toBe(true);
  });

  it('macOS 上按编号够到文件的两种写法（/.vol、/.resolve）判不出是哪个路径：直接拒，不交守卫', async () => {
    const darwin = issueCredential(
      () => reachOf({ ...PROJECT, tier: 'workspace', lists: { ...LISTS, platform: 'darwin' } }),
      deps,
    );
    const g = guard();
    for (const path of ['/.vol/16777220/2', '/.resolve/1/u/code/proj/a.ts'])
      expect(await darwin.require([{ effect: 'read', path }], g.approve)).toEqual({
        allowed: false,
        message: `读 ${path}：这种写法按编号够到文件，判不出是哪个路径，换成真实路径`,
      });
    expect(g.judged).toEqual([]);
    expect(await allows(darwin, 'read', '/.vol/16777220/2')).toBe(false);
  });

  it('macOS 上的终端设备：直接拒，不交守卫，回话写明读写不了', async () => {
    const darwin = issueCredential(
      () => reachOf({ ...PROJECT, tier: 'workspace', lists: { ...LISTS, platform: 'darwin' } }),
      { ...deps, canonical: async (path: string) => path },
    );
    const g = guard();
    expect(await darwin.require([{ effect: 'read', path: '/dev/ttys004' }], g.approve)).toEqual({
      allowed: false,
      message: '读 /dev/ttys004：终端设备，命令在沙箱里跑的档位读写不了',
    });
    expect(g.judged).toEqual([]);
    expect(await allows(darwin, 'write', '/dev/ttys004')).toBe(false);
  });
});

describe('命令的上限：凭据带此刻档位的上限，执行命令之前量上限里的文件夹', () => {
  const EXEC: ReachRequest = { effect: 'exec', host: false };
  const asRoot = process.getuid?.() === 0;
  let dir: string;
  beforeEach(() => {
    // 上限里的文件夹是真实路径（宿主给的窗口文件夹与本会话临时区）：系统临时目录经 /var 这个链接给出，取真实路径
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'zz-reach-limits-')));
  });
  afterEach(() => {
    chmodSync(dir, 0o700);
    rmSync(dir, { recursive: true, force: true });
  });
  /**
   * dir 下的文件共占 12 KiB：根上 4 KiB、子目录里 8 KiB（都是 4 KiB 块的整数倍，按块算与按大小算一样）；指到根目录的符号链接
   * 不跟进去
   */
  const fill = () => {
    writeFileSync(join(dir, 'a'), Buffer.alloc(4096));
    mkdirSync(join(dir, 'sub'));
    writeFileSync(join(dir, 'sub', 'b'), Buffer.alloc(8192));
    symlinkSync('/', join(dir, 'sub', 'root-link'));
  };
  const limited = (tier: AccessTier, bytes: number, folders = [dir]) =>
    issue(tier, { limits: { ...LIMITS, bytes, folders } }).credential;

  it('凭据的上限随此刻的档位：隔离档有，换到工作区档没有', () => {
    const { credential, set } = issue('isolated', { limits: { ...LIMITS, folders: [dir] } });
    expect(credential.limits).toEqual({ ...LIMITS, folders: [dir] });
    set('workspace');
    expect(credential.limits).toBeUndefined();
  });

  it('合计的大小超过上限：执行命令拒，回量了哪些、超的是大小、上限、怎么腾；没超放行；不存在的目录按 0；只判别的目标时不量', async () => {
    fill();
    const gone = join(dir, 'gone');
    expect(await limited('isolated', 8192, [dir, gone]).require([EXEC])).toEqual({
      allowed: false,
      message: `执行命令：上限量的文件夹（${dir}、${gone}）合计超过大小上限 8.0 KB；先删掉里面用不着的文件再执行`,
    });
    expect(await limited('isolated', 8192).require([READ])).toEqual({ allowed: true });
    expect(await limited('isolated', 12288).require([EXEC])).toEqual({ allowed: true });
    expect(await limited('workspace', 1).require([EXEC]), '没有上限的档位不量').toEqual({ allowed: true });
  });

  it('几个目录合计：各自没超上限、加起来超了也拒', async () => {
    fill();
    const other = realpathSync(mkdtempSync(join(tmpdir(), 'zz-reach-limits-other-')));
    try {
      writeFileSync(join(other, 'c'), Buffer.alloc(4096));
      expect(await limited('isolated', 14000, [dir, other]).require([EXEC])).toMatchObject({ allowed: false });
      expect(await limited('isolated', 16384, [dir, other]).require([EXEC])).toEqual({ allowed: true });
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it.skipIf(asRoot)('里面有读不了的目录：量不出大小，执行命令拒并写明是哪一个', async () => {
    fill();
    const locked = join(dir, 'sub');
    chmodSync(locked, 0);
    try {
      expect(await limited('isolated', 1 << 30).require([EXEC])).toEqual({
        allowed: false,
        message: `执行命令：量不出 ${locked} 的大小（EACCES）：用文件工具删掉 ${locked} 之后再执行，删不掉的请 owner 处理`,
      });
    } finally {
      chmodSync(locked, 0o700);
    }
  });

  it.skipIf(asRoot)('读不了的在深处时，回话里要删的是它在文件夹下的第一层；文件夹本身读不了时是文件夹', async () => {
    const locked = join(dir, 'a', 'b');
    mkdirSync(locked, { recursive: true });
    chmodSync(locked, 0);
    try {
      expect(await limited('isolated', 1 << 30).require([EXEC])).toEqual({
        allowed: false,
        message: `执行命令：量不出 ${locked} 的大小（EACCES）：用文件工具删掉 ${join(dir, 'a')} 之后再执行，删不掉的请 owner 处理`,
      });
    } finally {
      chmodSync(locked, 0o700);
    }
    chmodSync(dir, 0);
    try {
      expect(await limited('isolated', 1 << 30).require([EXEC])).toEqual({
        allowed: false,
        message: `执行命令：量不出 ${dir} 的大小（EACCES）：用文件工具删掉 ${dir} 之后再执行，删不掉的请 owner 处理`,
      });
    } finally {
      chmodSync(dir, 0o700);
    }
  });
});
