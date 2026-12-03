import { describe, expect, it } from 'vitest';
import type { RegisteredTool } from '../../packages/api-tools/src/index.js';
import { registerFileTools } from '../../packages/plugin-tool-system/src/tools/file.js';
import { stubBoundTools } from '../fixtures/bound-tools.js';
import { toolContext } from '../fixtures/tool-call.js';

// ════════════════════════════════════════════════════════════
// file 工具的权限声明：
//   读文件/内容 = 信息暴露向量（可读跨会话日志 data:/latest.log、记忆库等）。文件工具碰本机，普通门槛只限 owner，
//   范围内门槛 0（判定接上之后，档位把读写限在围栏内、动作又在围栏内时用它）。读不弹确认，写删类要确认。
// ════════════════════════════════════════════════════════════

function captureFileTools(): Record<string, Omit<RegisteredTool, 'pluginName'>> {
  const tools: Record<string, Omit<RegisteredTool, 'pluginName'>> = {};
  const svc = stubBoundTools({
    onRegister: t => {
      tools[t.definition.function.name] = t;
    },
  });
  // 注册期不触碰 storage/cwd（仅构造工具声明），最小 config 即可 capture。
  registerFileTools(svc, {
    maxReadSize: 1048576,
    maxSearchBytes: 1048576,
    maxWriteSize: 10485760,
    allowedRoots: ['*'],
    storage: {} as never,
    cwdState: {} as never,
  } as never);
  return tools;
}

describe('file 工具的权限声明：只限 owner、范围内 0 级', () => {
  it('读/枚举类不确认：file_read/list/search/tree/info', () => {
    const tools = captureFileTools();
    for (const name of ['file_read', 'file_list', 'file_search', 'file_tree', 'file_info']) {
      expect(tools[name]?.policy, name).toEqual({ level: 'owner', inScope: 0, confirm: false });
    }
  });

  it('写删类要确认（接上判定的那一步再删）：file_write/edit/append/delete', () => {
    const tools = captureFileTools();
    for (const name of ['file_write', 'file_edit', 'file_append', 'file_delete']) {
      expect(tools[name]?.policy, name).toEqual({ level: 'owner', inScope: 0, confirm: true });
    }
  });
});

describe('file_move / file_mkdir 的 allowedRoots 闸', () => {
  // 此前九个 file_* 工具都有 ensureRootAllowed，唯独 move/mkdir 漏掉——
  // 等级 2 用户一次会话确认即可 file_move data:/users.json（对 authority 等价删除）。
  function capture(allowed: string[]): Record<string, Omit<RegisteredTool, 'pluginName'>> {
    const tools: Record<string, Omit<RegisteredTool, 'pluginName'>> = {};
    const svc = stubBoundTools({
      onRegister: t => {
        tools[t.definition.function.name] = t;
      },
    });
    const storage = {
      listRoots: () => [
        { name: 'workspace', readable: true },
        { name: 'data', readable: true },
      ],
      move: async () => {
        throw new Error('不应触达 storage.move（闸应先拒）');
      },
      mkdir: async () => {
        throw new Error('不应触达 storage.mkdir（闸应先拒）');
      },
    };
    registerFileTools(svc, {
      maxReadSize: 1048576,
      maxSearchBytes: 1048576,
      maxWriteSize: 10485760,
      allowedRoots: allowed,
      storage: storage as never,
      cwdState: { get: () => 'workspace:/' } as never,
    } as never);
    return tools;
  }

  it('file_move：allowedRoots 外的根（data）两端都被拒，storage.move 零触达', async () => {
    const tools = capture(['workspace']);
    const out = await tools.file_move.handler(
      { from: 'data:/users.json', to: 'data:/x' },
      toolContext({ sessionId: 's', enabledGroups: undefined }),
    );
    expect(String(out)).toContain('不允许访问 data:/');
  });

  it('file_mkdir：allowedRoots 外的根被拒，storage.mkdir 零触达', async () => {
    const tools = capture(['workspace']);
    const out = await tools.file_mkdir.handler(
      { path: 'data:/evil' },
      toolContext({ sessionId: 's', enabledGroups: undefined }),
    );
    expect(String(out)).toContain('不允许访问 data:/');
  });
});
