import { describe, expect, it } from 'vitest';
import type { RegisteredTool } from '../../packages/api-tools/src/index.js';
import { registerHttpTools } from '../../packages/plugin-tool-system/src/tools/http.js';
import { stubBoundTools } from '../fixtures/bound-tools.js';
import { ref } from '../fixtures/service-ref.js';

// ════════════════════════════════════════════════════════════
// http_download 写工具必须挂闸（只限 owner + 确认），
//     防被注入的 LLM 静默/越权写 storage（如覆写 data:/users.json）。
// ════════════════════════════════════════════════════════════

function captureRegistered(): Record<string, Omit<RegisteredTool, 'pluginName'>> {
  const tools: Record<string, Omit<RegisteredTool, 'pluginName'>> = {};
  const svc = stubBoundTools({
    onRegister: t => {
      tools[t.definition.function.name] = t;
    },
  });
  registerHttpTools(svc, { defaultTimeout: 30000, maxResponseSize: 1048576, storage: ref(), network: {} as never });
  return tools;
}

describe('http 工具的权限声明', () => {
  it('http_download：碰本机、没有范围内门槛，只限 owner、要确认', () => {
    expect(captureRegistered().http_download?.policy).toEqual({ level: 'owner', confirm: true });
  });
});
