import type { BoundTools, ToolDisplay } from '../../packages/api-tools/src/index.js';
import { registerFileTools } from '../../packages/plugin-tool-system/src/tools/file.js';
import { registerShellTools } from '../../packages/plugin-tool-system/src/tools/shell.js';
import { silentLogger } from '../helpers/silent-logger.js';
import { stubBoundTools } from './bound-tools.js';
import { localDeps, NO_SANDBOX } from './local-deps.js';

/** plugin-tool-system 给工具声明的展示种类：取自它真实的登记，不在测试里另抄一份。登记期不碰进程与存储 */
export function toolSystemDisplays(): Map<string, ToolDisplay> {
  const displays = new Map<string, ToolDisplay>();
  const capture = stubBoundTools({
    onRegister: tool => {
      if (tool.display) displays.set(tool.definition.function.name, tool.display);
    },
  });
  const deps = localDeps('/zz-home');
  registerShellTools(capture, {
    ...deps,
    logger: silentLogger(),
    proc: {} as never,
    sandbox: NO_SANDBOX,
    maxOutputSize: 65536,
  });
  registerFileTools(capture, { ...deps, maxReadSize: 1048576, maxSearchBytes: 1048576, maxWriteSize: 10485760 });
  return displays;
}

/** 按 plugin-tool-system 的声明登记同名的空工具：会话服务据此解析工具卡的展示与审批卡上的事实 */
export function declareToolSystemDisplays(tools: BoundTools): void {
  for (const [name, display] of toolSystemDisplays()) {
    tools.register({
      definition: {
        type: 'function',
        function: { name, description: name, parameters: { type: 'object', properties: {} } },
      },
      handler: async () => '',
      display,
    });
  }
}
