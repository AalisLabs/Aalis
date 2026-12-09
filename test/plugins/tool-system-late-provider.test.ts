import { afterEach, describe, expect, it } from 'vitest';
import { network } from '../../packages/api-network/src/index.js';
import { type ExecResult, processService } from '../../packages/api-process/src/index.js';
import { reach } from '../../packages/api-reach/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { type LocalStat, storage } from '../../packages/api-storage/src/index.js';
import { type RegisteredTool, tools } from '../../packages/api-tools/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import toolSystem from '../../packages/plugin-tool-system/src/index.js';
import { localDeps } from '../fixtures/local-deps.js';
import { toolContext } from '../fixtures/tool-call.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// storage、process 是 tool-system 的 optional 依赖：不在激活的条件里，本插件激活时它们在不在只看时机。工具照常登记，调用那一刻
// 不在的报服务不可用；之后才上线的，exec、文件工具、cd 与 http_download 也要用得上；提供者换一家也不撤工具（撤工具会中止这条
// 登记上在跑的调用）。触及与会话管理是替身（凭据的主目录 /zz-home，目标一律放行），存储与进程是替身，不启动进程、不碰磁盘；
// 网络服务就地回响应体，不联网。
// ════════════════════════════════════════════════════════════

const HOME = '/zz-home';

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

/** 替身 storage：本机文件视图只有 stat，任何路径都是大小为 size 的目录（size 区分是哪一家） */
const fakeStorage = (size: number) => ({
  local: () => ({ stat: async (path: string) => ({ path, isDirectory: true, size }) as LocalStat }),
});

/** 替身 process：spawn 的命令即刻以 stdout 为 out 的结果结束 */
const fakeProcess = (out: string) => ({
  spawn: () => ({
    pid: 1,
    stdin: null,
    stdout: null,
    stderr: null,
    wait: async () => ({ code: 0, signal: null, stdout: out, stderr: '' }) satisfies ExecResult,
  }),
});

const parse = (out: Awaited<ReturnType<RegisteredTool['handler']>>) =>
  JSON.parse(typeof out === 'string' ? out : out.content) as Record<string, unknown>;

/** 只装 tool-system 与触及、会话管理、网络服务的替身（storage、process 都不在）；call 直接调登记下来的工具，withdrawn 记下被撤的工具名 */
async function boot() {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  const host = app.bind({ provide });
  const registered = new Map<string, Omit<RegisteredTool, 'pluginName'>>();
  const withdrawn: string[] = [];
  host.provide.use(tools, {
    register(tool: Omit<RegisteredTool, 'pluginName'>) {
      const name = tool.definition.function.name;
      registered.set(name, tool);
      return () => withdrawn.push(name);
    },
    registerGroup: () => () => {},
  } as never);
  host.provide.use(network, {
    fetchUntrusted: async () => new Response('zz-body', { headers: { 'content-type': 'text/plain' } }),
  } as never);
  const deps = localDeps(HOME);
  host.provide.use(reach, deps.reach);
  host.provide.use(sessionManager, deps.sessions as never);
  await app.plugins.register(toolSystem);
  expect(app.plugins.getPlugin(toolSystem.name)?.state).toBe('active');
  const call = async (name: string, args: Record<string, unknown>) => {
    const tool = registered.get(name);
    if (!tool) throw new Error(`${name} 没有登记`);
    return parse(await tool.handler(args, toolContext({ sessionId: 's' })));
  };
  return { host, call, withdrawn };
}

describe('tool-system：storage、process 晚于本插件上线', () => {
  it('exec 与文件工具调到之后上线的那一家；换一家照常调到新的，一条工具也不撤', async () => {
    const { host, call, withdrawn } = await boot();
    // 调用那一刻它们不在：用到它们的工具报服务不可用
    expect(await call('exec', { command: 'echo' })).toEqual({
      error: expect.stringContaining('服务 "process" 不可用'),
      exitCode: -1,
    });
    expect(await call('file_info', { path: 'a.txt' })).toEqual({
      error: expect.stringContaining('服务 "storage" 不可用'),
    });

    const offStorage = host.provide.use(storage, fakeStorage(1) as never);
    const offProcess = host.provide.use(processService, fakeProcess('first') as never);
    expect(await call('exec', { command: 'echo' })).toMatchObject({ exitCode: 0, stdout: 'first' });
    expect(await call('file_info', { path: 'a.txt' })).toMatchObject({ path: `${HOME}/a.txt`, size: 1 });

    // 换一家：新的先上，旧的再撤
    host.provide.use(storage, fakeStorage(2) as never);
    host.provide.use(processService, fakeProcess('second') as never);
    offStorage();
    offProcess();
    expect(await call('exec', { command: 'echo' })).toMatchObject({ stdout: 'second' });
    expect(await call('file_info', { path: 'a.txt' })).toMatchObject({ size: 2 });
    expect(withdrawn).toEqual([]);
  });

  it('http_download 与 cd 用之后上线的 storage：不在时都报服务不可用，上线后两者都经它的本机文件视图（下载写进去、cd 切过去）', async () => {
    const { host, call } = await boot();
    const download = { url: 'https://example.invalid/a.txt', savePath: 'a.txt' };
    expect(await call('http_download', download)).toEqual({
      error: expect.stringContaining('服务 "storage" 不可用'),
    });
    expect(await call('cd', { target: '/zz-elsewhere' })).toEqual({
      error: expect.stringContaining('服务 "storage" 不可用'),
    });
    expect(await call('cwd', {})).toEqual({ cwd: HOME, home: HOME });

    const written = new Map<string, string>();
    host.provide.use(storage, {
      local: () => ({
        ...fakeStorage(1).local(),
        writeFile: async (path: string, data: Buffer) => {
          written.set(path, data.toString('utf-8'));
          return path;
        },
      }),
    } as never);
    expect(await call('http_download', download)).toMatchObject({ path: `${HOME}/a.txt`, size: 7 });
    expect(written).toEqual(new Map([[`${HOME}/a.txt`, 'zz-body']]));
    expect(await call('cd', { target: '/zz-elsewhere' })).toEqual({
      previousCwd: HOME,
      cwd: '/zz-elsewhere',
      message: '已切换当前目录',
    });
    expect(await call('cwd', {})).toEqual({ cwd: '/zz-elsewhere', home: HOME });
  });
});
