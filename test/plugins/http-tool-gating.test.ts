import { describe, expect, it } from 'vitest';
import type { RegisteredTool } from '../../packages/api-tools/src/index.js';
import { registerHttpTools } from '../../packages/plugin-tool-system/src/tools/http.js';
import { stubBoundTools } from '../fixtures/bound-tools.js';
import { localDeps } from '../fixtures/local-deps.js';

// ════════════════════════════════════════════════════════════
// http_download 存的是网上来的内容：只限 owner、要确认；存到哪交触及判定，所以声明 scoped（判定交给守卫）。
// ════════════════════════════════════════════════════════════

function captureRegistered(): Record<string, Omit<RegisteredTool, 'pluginName'>> {
  const tools: Record<string, Omit<RegisteredTool, 'pluginName'>> = {};
  const svc = stubBoundTools({
    onRegister: t => {
      tools[t.definition.function.name] = t;
    },
  });
  registerHttpTools(svc, { defaultTimeout: 30000, maxResponseSize: 1048576, ...localDeps('/w'), network: {} as never });
  return tools;
}

describe('http 工具的权限声明', () => {
  it('http_download：碰本机、没有范围内门槛，只限 owner、要确认；存到哪交判定', () => {
    const tool = captureRegistered().http_download;
    expect(tool?.policy).toEqual({ level: 'owner', confirm: true });
    expect(tool?.scoped).toBe(true);
  });
});
