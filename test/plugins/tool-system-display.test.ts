import { describe, expect, it } from 'vitest';
import { toolSystemDisplays } from '../fixtures/tool-display.js';

// ════════════════════════════════════════════════════════════
// 系统工具声明的展示种类：命令类给出命令与工作目录在哪个参数里、退出码在结果的哪个键里，改文件类给出路径与删、加两侧，
// 起始行写进结果的（file_edit、file_write）另给出它在结果的哪个键里。
// 会话服务按它解析工具卡的展示、状态与审批卡上的事实，前端不写工具名清单
// ════════════════════════════════════════════════════════════

describe('系统工具的展示种类', () => {
  it('exec 是命令（结果带退出码），file_edit、file_write、file_append 是改文件（前两个的结果带起始行）；其余不声明', () => {
    expect(Object.fromEntries(toolSystemDisplays())).toEqual({
      exec: { kind: 'command', fields: { command: 'command', cwd: 'cwd' }, result: { exitCode: 'exitCode' } },
      file_edit: {
        kind: 'file-change',
        fields: { path: 'path', removed: 'oldText', added: 'newText' },
        result: { line: 'editedLines.start' },
      },
      file_write: {
        kind: 'file-change',
        fields: { path: 'path', added: 'content' },
        result: { line: 'writtenLines.start' },
      },
      file_append: { kind: 'file-change', fields: { path: 'path', added: 'content' } },
    });
  });
});
