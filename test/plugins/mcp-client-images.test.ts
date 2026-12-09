import { describe, expect, it } from 'vitest';
import { type RegisteredTool, wrapUntrustedContent } from '../../packages/api-tools/src/index.js';
import { bridgeClientToTools } from '../../packages/plugin-mcp-client/src/index.js';
import { stubBoundTools } from '../fixtures/bound-tools.js';
import { toolContext } from '../fixtures/tool-call.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 桥进来的 MCP 工具交回的图：这次调用的主模型能看图、结果不是错误时，带 data 与 mimeType 的 image 块转成 data URL 交给
// 主模型，文字里原位置照旧写 [image]；别的情形只写 [image]。格式与体积不在这里判。远端是替身的 MCP 客户端，只回给定的结果。
// ════════════════════════════════════════════════════════════

/** 一个叫 shot 的远端工具，调用时回 result */
async function bridged(result: unknown): Promise<Omit<RegisteredTool, 'pluginName'>> {
  const registered: Record<string, Omit<RegisteredTool, 'pluginName'>> = {};
  const client = {
    listTools: async () => ({
      tools: [{ name: 'shot', description: '截图', inputSchema: { type: 'object', properties: {} } }],
    }),
    callTool: async () => result,
  };
  await bridgeClientToTools(
    {
      logger: silentLogger(),
      tools: stubBoundTools({
        onRegister: t => {
          registered[t.definition.function.name] = t;
        },
      }),
    },
    client as never,
    { id: 'remote' },
  );
  return registered.mcp_remote_shot;
}

const PNG = 'iVBORw0KGgo=';
const JPEG = '/9j/4AAQSkZJRg==';
const CONTENT = [
  { type: 'text', text: '截好了' },
  { type: 'image', data: PNG, mimeType: 'image/png' },
  { type: 'image', data: JPEG },
  { type: 'image', mimeType: 'image/png' },
  { type: 'image', data: JPEG, mimeType: 'image/jpeg' },
  { type: 'resource', resource: { uri: 'zz://r', text: 'r' } },
];
const TEXT = wrapUntrustedContent('截好了\n[image]\n[image]\n[image]\n[image]\n[resource]', 'MCP remote/shot');

describe('mcp-client 桥进来的工具交回的图', () => {
  it('主模型能看图：带 data 与 mimeType 的 image 块按原来的次序转成 data URL 交出，文字里原位置写 [image]', async () => {
    const shot = await bridged({ content: CONTENT });
    expect(await shot.handler({}, toolContext({ sessionId: 's', acceptsImages: true }))).toEqual({
      content: TEXT,
      images: [`data:image/png;base64,${PNG}`, `data:image/jpeg;base64,${JPEG}`],
    });
  });

  it('主模型不能看图，或这次没有一个块带齐 data 与 mimeType：只交文字', async () => {
    const shot = await bridged({ content: CONTENT });
    expect(await shot.handler({}, toolContext({ sessionId: 's' }))).toBe(TEXT);
    const incomplete = await bridged({ content: [CONTENT[2], CONTENT[3]] });
    expect(await incomplete.handler({}, toolContext({ sessionId: 's', acceptsImages: true }))).toBe(
      wrapUntrustedContent('[image]\n[image]', 'MCP remote/shot'),
    );
  });

  it('结果是错误：照旧以 error 报出，不带图', async () => {
    const shot = await bridged({ content: CONTENT, isError: true });
    const out = await shot.handler({}, toolContext({ sessionId: 's', acceptsImages: true }));
    expect(typeof out).toBe('string');
    expect(JSON.parse(out as string)).toEqual({
      error: 'MCP 工具返回错误:\n截好了\n[image]\n[image]\n[image]\n[image]\n[resource]',
    });
  });
});
