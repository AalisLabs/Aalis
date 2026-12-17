import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PromptContribution } from '../../packages/api-agent/src/index.js';
import { commands } from '../../packages/api-commands/src/index.js';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { type CheckResult, type CheckSpec, doctor } from '../../packages/api-doctor/src/index.js';
import { gateway } from '../../packages/api-gateway/src/index.js';
import { type SandboxStatus, sandbox } from '../../packages/api-sandbox/src/index.js';
import { sessionSettings } from '../../packages/api-session-settings/src/index.js';
import { type App, provide } from '../../packages/core/src/index.js';
import type { CommandRegistry } from '../../packages/plugin-commands/src/commands.js';
import commandsPlugin from '../../packages/plugin-commands/src/index.js';
import reachPlugin from '../../packages/plugin-reach/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import {
  dir,
  OWNER_TURN,
  projectSession,
  type ReachDirs,
  reachDirs,
  removeDirs,
  startReach,
} from '../fixtures/reach-host.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 没有可用的沙箱（没有插件提供沙箱，或提供的那一家报不能用）时，命令在沙箱里跑的几档每条命令都要批准、批了在本机执行。
// 触及在 /mode 的列表、给模型的环境说明与「系统沙箱」诊断里写明原因；沙箱能用时都不写。沙箱随时可能上线或下线，每次现看。
// ════════════════════════════════════════════════════════════

const REACH = reachPlugin.name;
const NO_PLUGIN = '没有插件提供沙箱：装上并启用提供沙箱的插件';
/** 沙箱报的不能用的原因（文字对象） */
const reason = (source: string) => ({ i18n: 'zz', key: 'zz', source });

let dirs: ReachDirs;
let savedHome: string | undefined;
const apps: App[] = [];

beforeEach(() => {
  dirs = reachDirs();
  savedHome = process.env.HOME;
  process.env.HOME = dirs.user;
});

afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  process.env.HOME = savedHome;
  removeDirs(dirs);
});

/** 起触及与指令插件，诊断是记下登记的替身；登记一个项目工作区并在里面建一个 owner 的会话 */
async function start() {
  const { app, host } = await startReach(dirs);
  apps.push(app);
  const checks = new Map<string, CheckSpec>();
  const bound = app.bind({ provide, commands, contributions, sessionSettings });
  bound.provide.use(doctor, {
    registerCheck: (spec: CheckSpec) => {
      checks.set(spec.id, spec);
      return () => checks.delete(spec.id);
    },
  } as never);
  bound.provide.use(gateway, { ingressMessage: async () => {}, dispatchOutbound: async () => {} } as never);
  await app.plugins.register(commandsPlugin, {});
  await pluginsSettled(app);
  const session = await projectSession(host.sessionManager.use, dir(join(dirs.base, 'proj')));
  /** 提供一家沙箱（交回撤回）：spawn 用不到 */
  const provideSandbox = (status: SandboxStatus) =>
    bound.provide.use(sandbox, {
      status,
      spawn: async () => {
        throw new Error('用例里不起命令');
      },
    });
  const tier = (value: string) =>
    bound.sessionSettings.use.update({ sessionId: session }, { plugin: REACH, key: 'tier', value });
  const mode = async () => {
    const parsed = (bound.commands.use as CommandRegistry).parseCommand('/mode');
    if (!parsed) throw new Error('不是指令');
    return String(
      toSource(
        await (bound.commands.use as CommandRegistry).run(parsed.name, {
          sessionId: session,
          ...OWNER_TURN,
          people: [OWNER_TURN],
          args: parsed.args,
          raw: parsed.raw,
        }),
      ),
    );
  };
  const environment = async () => {
    const entry = bound.contributions.use
      .collect('agent:prompt')
      .find(each => each.key.startsWith(REACH) && each.key.endsWith('/environment'));
    const spec = entry?.spec as PromptContribution | undefined;
    return spec?.build({
      sessionId: session,
      platform: 'webui',
      inputs: [],
      dryRun: false,
      tools: new Set(),
      messages: [],
    });
  };
  const diagnose = async (): Promise<CheckResult> => {
    const spec = checks.get('reach.sandbox');
    if (!spec) throw new Error('没有登记「系统沙箱」检查');
    const result = await spec.run();
    if (Array.isArray(result)) throw new Error('只该有一条');
    return { ...result, message: toSource(result.message), ...(result.detail && { detail: toSource(result.detail) }) };
  };
  return { provideSandbox, tier, mode, environment, diagnose };
}

describe('/mode 的列表', () => {
  it('没有插件提供沙箱：写明原因与命令在沙箱里跑的几档每条都要批准；提供了、能用就不写', async () => {
    const { provideSandbox, mode } = await start();
    expect(await mode()).toContain(
      `这台机器上没有可用的沙箱（${NO_PLUGIN}）：只读、隔离、工作区这几档的命令每条都要批准，批了在本机直接执行`,
    );
    const off = provideSandbox({ available: true });
    expect(await mode()).not.toContain('没有可用的沙箱');
    off();
    expect(await mode()).toContain('没有可用的沙箱');
  });

  it('提供沙箱的那一家报不能用：原因取它报的', async () => {
    const { provideSandbox, mode } = await start();
    provideSandbox({ available: false, reason: reason('zz-这个系统上没有沙箱') });
    expect(await mode()).toContain('这台机器上没有可用的沙箱（zz-这个系统上没有沙箱）：');
  });
});

describe('给模型的环境说明', () => {
  it('命令在沙箱里跑的档位、没有可用的沙箱：档位与受保护的路径之后一行写明；命令在本机跑的档位与沙箱能用时不写', async () => {
    const { provideSandbox, tier, environment } = await start();
    const [head, , missing] = String(await environment()).split('\n');
    expect(head).toMatch(/^档位：工作区——/);
    expect(missing).toBe(`没有可用的沙箱（${NO_PLUGIN}）：每条命令都要批准，批了在本机直接执行`);
    await tier('full');
    expect(await environment()).not.toContain('没有可用的沙箱');
    await tier('isolated');
    expect(await environment()).toContain('没有可用的沙箱');
    provideSandbox({ available: true });
    expect(await environment()).not.toContain('没有可用的沙箱');
  });
});

describe('「系统沙箱」诊断', () => {
  it('触及登记：没有可用的沙箱时报 warn、写明原因与后果，能用时 ok', async () => {
    const { provideSandbox, diagnose } = await start();
    expect(await diagnose()).toEqual({
      id: 'reach.sandbox',
      category: 'env',
      level: 'warn',
      message: `没有可用的沙箱：${NO_PLUGIN}`,
      detail: '只读、隔离、工作区这几档的命令每条都要批准，批了在本机直接执行',
    });
    const off = provideSandbox({ available: false, reason: reason('zz-跑不起来') });
    expect(await diagnose()).toMatchObject({ level: 'warn', message: '没有可用的沙箱：zz-跑不起来' });
    off();
    provideSandbox({ available: true });
    expect(await diagnose()).toEqual({
      id: 'reach.sandbox',
      category: 'env',
      level: 'ok',
      message: '沙箱能用',
    });
  });
});
