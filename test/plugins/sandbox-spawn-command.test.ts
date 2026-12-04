import { describe, expect, it } from 'vitest';
import type { ProcessService, SpawnHandle, SpawnOptions } from '../../packages/api-process/src/index.js';
import { REACH_CREDENTIAL, type ReachCredential, type ReachRequest } from '../../packages/api-reach/src/index.js';
import {
  type SandboxCommand,
  type SandboxService,
  type SandboxStatus,
  spawnCommand,
} from '../../packages/api-sandbox/src/index.js';
import { textLines } from '../../packages/schema-i18n/src/index.js';

// ════════════════════════════════════════════════════════════
// 起命令的共用步骤 spawnCommand：按凭据此刻在哪执行选地方。沙箱档且沙箱在、能用时交「在沙箱里执行」的判定、经沙箱起；
// 全权档，或沙箱不在、不能用时交「在沙箱外执行」的判定（沙箱档里要问），批了在本机起，环境取凭据的宿主环境，先取环境再判，
// 判过立即起。判定不准时抛出它回的话，什么都不起。凭据、沙箱与进程服务都是替身，记下调用的先后
// ════════════════════════════════════════════════════════════

const HANDLE = { pid: 4242 } as unknown as SpawnHandle;

function fakes(opts: { exec: 'sandbox' | 'host'; sandbox?: SandboxStatus; allowed?: boolean }) {
  const order: string[] = [];
  const judged: ReachRequest[][] = [];
  const approvers: unknown[] = [];
  const fake = {
    exec: opts.exec,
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

function command(credential: ReachCredential) {
  return { cmd: '/bin/sh', args: ['-c', 'true'], cwd: '/zz/w', credential, signal, approve };
}

describe('spawnCommand：按凭据此刻在哪执行选地方', () => {
  it('沙箱档、沙箱能用：交在沙箱里执行的判定（带上 approve），经沙箱起，命令原样交过去', async () => {
    const f = fakes({ exec: 'sandbox', sandbox: { available: true } });
    expect(await spawnCommand(f.services, command(f.credential))).toBe(HANDLE);
    expect(f.judged).toEqual([[{ effect: 'exec', host: false }]]);
    expect(f.approvers).toEqual([approve]);
    expect(f.order).toEqual(['require', 'sandbox']);
    expect(f.sandboxCalls).toEqual([
      { cmd: '/bin/sh', args: ['-c', 'true'], cwd: '/zz/w', credential: f.credential, signal },
    ]);
  });

  it.each([
    ['沙箱档、沙箱不在', { exec: 'sandbox' as const }],
    [
      '沙箱档、沙箱不能用',
      { exec: 'sandbox' as const, sandbox: { available: false, reason: textLines(['zz']) } as SandboxStatus },
    ],
    ['全权档（沙箱能用也一样）', { exec: 'host' as const, sandbox: { available: true } as SandboxStatus }],
  ])('%s：先取宿主环境，再交在沙箱外执行的判定，判过在本机起', async (_label, opts) => {
    const f = fakes(opts);
    expect(await spawnCommand(f.services, command(f.credential))).toBe(HANDLE);
    expect(f.judged).toEqual([[{ effect: 'exec', host: true }]]);
    expect(f.order).toEqual(['env:host', 'require', 'host']);
    expect(f.procCalls).toEqual([
      { cmd: '/bin/sh', args: ['-c', 'true'], opts: { cwd: '/zz/w', env: { ZZ_HOST_ENV: '1' }, signal } },
    ]);
  });

  it.each([
    ['在沙箱里', { exec: 'sandbox' as const, sandbox: { available: true } as SandboxStatus }],
    ['在本机', { exec: 'host' as const }],
  ])('判定不准（%s）：抛出它回的话，什么都不起', async (_label, opts) => {
    const f = fakes({ ...opts, allowed: false });
    await expect(spawnCommand(f.services, command(f.credential))).rejects.toThrow('<不准的原因>');
    expect(f.sandboxCalls).toEqual([]);
    expect(f.procCalls).toEqual([]);
  });
});
