import { describe, expect, it } from 'vitest';
import type { RegisteredTool } from '../../packages/api-tools/src/index.js';
import { registerFileTools } from '../../packages/plugin-tool-system/src/tools/file.js';
import { stubBoundTools } from '../fixtures/bound-tools.js';
import { localDeps } from '../fixtures/local-deps.js';

// ════════════════════════════════════════════════════════════
// file 工具的权限声明：
//   读文件/内容 = 信息暴露向量。文件工具碰本机，普通门槛只限 owner，范围内门槛 0（档位把读写限在围栏内、动作又在围栏内时用它）。
//   都声明碰的范围（touches）：处理函数把要碰的路径交判定，在不在范围内由判定给，要问的由守卫出卡；问不问只看档位与判定，读写都不声明确认。
// ════════════════════════════════════════════════════════════

function captureFileTools(): Record<string, Omit<RegisteredTool, 'pluginName'>> {
  const tools: Record<string, Omit<RegisteredTool, 'pluginName'>> = {};
  const svc = stubBoundTools({
    onRegister: t => {
      tools[t.definition.function.name] = t;
    },
  });
  // 注册期不碰依赖（仅构造工具声明）
  registerFileTools(svc, {
    maxReadSize: 1048576,
    maxSearchBytes: 1048576,
    maxWriteSize: 10485760,
    ...localDeps('/zz'),
  });
  return tools;
}

describe('file 工具的权限声明：只限 owner、范围内 0 级', () => {
  it('读写都不确认、都取用判定：file_read/list/search/tree/info/write/edit/append/delete/move/mkdir', () => {
    const tools = captureFileTools();
    for (const name of [
      'file_read',
      'file_list',
      'file_search',
      'file_tree',
      'file_info',
      'file_write',
      'file_edit',
      'file_append',
      'file_delete',
      'file_move',
      'file_mkdir',
    ]) {
      expect(tools[name]?.policy, name).toEqual({ level: 'owner', inScope: 0, confirm: false });
      expect(tools[name]?.touches, name).toBeDefined();
    }
  });
});
