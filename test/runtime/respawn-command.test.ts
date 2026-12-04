import { describe, expect, it } from 'vitest';
import { buildRespawnCommand, isRestartRollback } from '../../packages/runtime/src/providers.js';

// ════════════════════════════════════════════════════════════
// @aalis/runtime — 重启命令组装
//
// 设防的是一条真实缺陷：重生若只沿用 process.argv，会丢掉 process.execArgv 里的
// node 层 flag（脚手架启动脚本的 --env-file-if-exists=.env、用户自加的
// --max-old-space-size），症状是「改完 .env 再重启永远不生效」。
// ════════════════════════════════════════════════════════════

describe('buildRespawnCommand（重生命令组装）', () => {
  it('node 入口：execArgv 插在脚本路径之前，用户参数原序保留', () => {
    const { exec, args } = buildRespawnCommand(
      ['/usr/bin/node', '/app/dist/start.js', '--config', 'aalis.yaml'],
      ['--env-file-if-exists=.env', '--max-old-space-size=4096'],
    );
    expect(exec).toBe('/usr/bin/node');
    expect(args).toEqual([
      '--env-file-if-exists=.env',
      '--max-old-space-size=4096',
      '/app/dist/start.js',
      '--config',
      'aalis.yaml',
    ]);
  });

  it('node 入口：execArgv 为空时等价于旧行为（argv 去掉可执行文件）', () => {
    const { exec, args } = buildRespawnCommand(['/usr/bin/node', '/app/dist/start.js'], []);
    expect(exec).toBe('/usr/bin/node');
    expect(args).toEqual(['/app/dist/start.js']);
  });

  // 入口是 .ts 的与别的入口同一条路，不按扩展名另找运行器：Node 直接跑 .ts 时 execArgv 里什么都不用有；经包装脚本启动时
  // 它的加载器就在 execArgv 里，照样带上即可。另找运行器的话，没装它的部署一重启就起不来
  it('.ts 入口：同样沿用本进程的可执行文件与 execArgv', () => {
    expect(buildRespawnCommand(['/usr/bin/node', '/app/index.ts', '--dev'], [])).toEqual({
      exec: '/usr/bin/node',
      args: ['/app/index.ts', '--dev'],
    });
    const loader = ['--require', '/app/node_modules/tsx/dist/preflight.cjs', '--import', 'file:///app/loader.mjs'];
    expect(buildRespawnCommand(['/usr/bin/node', '/app/src/start.ts'], loader)).toEqual({
      exec: '/usr/bin/node',
      args: [...loader, '/app/src/start.ts'],
    });
  });

  it('argv 缺可执行文件时回落到 process.execPath，不产出 undefined 命令', () => {
    const { exec } = buildRespawnCommand([], []);
    expect(exec).toBe(process.execPath);
  });

  it('不改写入参数组（调用方的 process.argv / execArgv 不被污染）', () => {
    const argv = ['/usr/bin/node', '/app/dist/start.js'];
    const execArgv = ['--enable-source-maps'];
    buildRespawnCommand(argv, execArgv);
    expect(argv).toEqual(['/usr/bin/node', '/app/dist/start.js']);
    expect(execArgv).toEqual(['--enable-source-maps']);
  });
});

// ════════════════════════════════════════════════════════════
// env 文件重载
//
// 单保留 execArgv **不足以**让「改完 .env 再重启」生效：Node 的 --env-file 不覆盖
// 环境里已存在的键，而子进程继承父进程解析后的 process.env，于是那些键已经"存在"，
// 新值永远写不进去（已在 node v22.16.0 实测）。必须把「值确实来自 env 文件」的键
// 从子进程环境里剔掉。
// ════════════════════════════════════════════════════════════

describe('isRestartRollback（插件交来的回滚凭据在宿主这一层校验）', () => {
  it('结构合格才认', () => {
    expect(isRestartRollback({ reason: 'x', restore: [] })).toBe(true);
    expect(isRestartRollback({ reason: 'x', restore: [{ path: '/a', content: 'c' }] })).toBe(true);
  });

  it('缺字段 / 类型不对 / 空值一律拒绝（拒绝即走「无凭据」分支，不做半吊子回滚）', () => {
    expect(isRestartRollback(undefined)).toBe(false);
    expect(isRestartRollback(null)).toBe(false);
    expect(isRestartRollback({})).toBe(false);
    expect(isRestartRollback({ reason: 'x' })).toBe(false);
    expect(isRestartRollback({ restore: [] })).toBe(false);
    expect(isRestartRollback({ reason: 1, restore: [] })).toBe(false);
    expect(isRestartRollback({ reason: 'x', restore: 'nope' })).toBe(false);
  });
});
