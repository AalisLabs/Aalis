import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ProcessService, SpawnHandle, SpawnOptions } from '../../packages/api-process/src/index.js';
import { REACH_CREDENTIAL, type ReachCredential, type ReachRequest } from '../../packages/api-reach/src/index.js';
import {
  prepareCommand,
  type SandboxCommand,
  type SandboxService,
  type SandboxStatus,
} from '../../packages/api-sandbox/src/index.js';
import type { SandboxEscape } from '../../packages/api-tools/src/index.js';
import { textLines } from '../../packages/schema-i18n/src/index.js';

// ════════════════════════════════════════════════════════════
// 起命令的共用步骤 prepareCommand：先交判定，准了回 start 再起。在哪起按凭据此刻在哪执行、沙箱在不在且能用、申请了 host 没有：
// 在沙箱里的交「在沙箱里执行」、申请的读写（路径经凭据的 at 取）与联网、工具自己的目标，start 经沙箱起；在本机的先取凭据的
// 宿主环境，再交「在沙箱外执行」与工具自己的目标（申请的读写与联网不交），start 在本机起。全部一起交一次；不准时抛出它回的话，
// 什么都不起。凭据、沙箱与进程服务都是替身，记下调用的先后
// ════════════════════════════════════════════════════════════

const HANDLE = { pid: 4242 } as unknown as SpawnHandle;

function fakes(opts: { exec: 'sandbox' | 'host'; sandbox?: SandboxStatus; allowed?: boolean }) {
  const order: string[] = [];
  const judged: ReachRequest[][] = [];
  const approvers: unknown[] = [];
  const fake = {
    exec: opts.exec,
    at: (input: string) => resolve('/zz/w', input),
    async require(requests: readonly ReachRequest[], approve?: unknown) {
      order.push('require');
      judged.push([...requests]);
      approvers.push(approve);
      return opts.allowed === false ? { allowed: false, message: '<不准的原因>' } : { allowed: true };
    },
    async processEnv(mode: 'sandbox' | 'host') {
      order.push(`env:${mode}`);
      return { ZZ_HOST_ENV: '1' };
    },
  };
  Object.defineProperty(fake, REACH_CREDENTIAL, { value: true });
  const credential = fake as unknown as ReachCredential;
  const sandboxCalls: SandboxCommand[] = [];
  const sandbox: SandboxService | undefined = opts.sandbox && {
    status: opts.sandbox,
    async spawn(command) {
      order.push('sandbox');
      sandboxCalls.push(command);
      return HANDLE;
    },
  };
  const procCalls: Array<{ cmd: string; args: readonly string[]; opts: SpawnOptions }> = [];
  const proc = {
    spawn(cmd: string, args: readonly string[], spawnOpts: SpawnOptions) {
      order.push('host');
      procCalls.push({ cmd, args, opts: spawnOpts });
      return HANDLE;
    },
  } as unknown as ProcessService;
  const services = {
    sandbox: { present: sandbox !== undefined, use: sandbox as SandboxService },
    proc,
  };
  return { credential, services, order, judged, approvers, sandboxCalls, procCalls };
}

const approve = async () => ({ ok: true as const });
const signal = new AbortController().signal;
const COMMAND = { cmd: '/bin/sh', args: ['-c', 'true'], cwd: '/zz/w', signal };
/** 工具自己要碰的目标 */
const OWN: ReachRequest[] = [{ effect: 'read', path: '/zz/in.docx' }];
/** 申请出沙箱的读写与联网，路径一条相对、一条绝对 */
const ESCAPE: SandboxEscape = { read: ['lib', '/zz/abs'], write: ['out'], network: true };

describe('prepareCommand：先交判定，准了再起', () => {
  it('沙箱档、沙箱能用：命令本身、申请的读写与联网、工具自己的目标一起交一次（带上 approve）；start 经沙箱起，命令带上凭据', async () => {
    const f = fakes({ exec: 'sandbox', sandbox: { available: true } });
    const start = await prepareCommand(f.services, {
      credential: f.credential,
      approve,
      escape: ESCAPE,
      requests: OWN,
    });
    expect(f.judged).toEqual([
      [
        { effect: 'exec', host: false },
        { effect: 'read', path: '/zz/w/lib' },
        { effect: 'read', path: '/zz/abs' },
        { effect: 'write', path: '/zz/w/out' },
        { effect: 'network' },
        ...OWN,
      ],
    ]);
    expect(f.approvers).toEqual([approve]);
    expect(f.order).toEqual(['require']);
    expect(await start(COMMAND)).toBe(HANDLE);
    expect(f.order).toEqual(['require', 'sandbox']);
    expect(f.sandboxCalls).toEqual([{ ...COMMAND, credential: f.credential }]);
  });

  it.each([
    ['沙箱档、沙箱不在', { exec: 'sandbox' as const }, {}],
    [
      '沙箱档、沙箱不能用',
      { exec: 'sandbox' as const, sandbox: { available: false, reason: textLines(['zz']) } as SandboxStatus },
      {},
    ],
    ['全权档（沙箱能用也一样）', { exec: 'host' as const, sandbox: { available: true } as SandboxStatus }, {}],
    [
      '申请了 host（沙箱能用）',
      { exec: 'sandbox' as const, sandbox: { available: true } as SandboxStatus },
      { host: true } as const,
    ],
  ])('%s：先取宿主环境，再交在沙箱外执行与工具自己的目标（申请的读写与联网不交），start 在本机起', async (_label, opts, host) => {
    const f = fakes(opts);
    const start = await prepareCommand(f.services, {
      credential: f.credential,
      approve,
      escape: { ...ESCAPE, ...host },
      requests: OWN,
    });
    expect(f.judged).toEqual([[{ effect: 'exec', host: true }, ...OWN]]);
    expect(await start(COMMAND)).toBe(HANDLE);
    expect(f.order).toEqual(['env:host', 'require', 'host']);
    expect(f.procCalls).toEqual([
      { cmd: '/bin/sh', args: ['-c', 'true'], opts: { cwd: '/zz/w', env: { ZZ_HOST_ENV: '1' }, signal } },
    ]);
  });

  it('没有申请、没有工具自己的目标：只交命令本身', async () => {
    const f = fakes({ exec: 'sandbox', sandbox: { available: true } });
    await prepareCommand(f.services, { credential: f.credential, approve });
    expect(f.judged).toEqual([[{ effect: 'exec', host: false }]]);
  });

  it.each([
    ['在沙箱里', { exec: 'sandbox' as const, sandbox: { available: true } as SandboxStatus }],
    ['在本机', { exec: 'host' as const }],
  ])('判定不准（%s）：抛出它回的话，什么都不起', async (_label, opts) => {
    const f = fakes({ ...opts, allowed: false });
    await expect(prepareCommand(f.services, { credential: f.credential, approve })).rejects.toThrow('<不准的原因>');
    expect(f.sandboxCalls).toEqual([]);
    expect(f.procCalls).toEqual([]);
  });
});
