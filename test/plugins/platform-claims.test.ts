import { describe, expect, it } from 'vitest';
import {
  type PlatformAdapter,
  resolvePlatformBySession,
  sendPlatformMessage,
} from '../../packages/api-platform/src/index.js';
import type { ProviderEntry } from '../../packages/core/src/index.js';

// ════════════════════════════════════════════════════════════
// 适配器认不认领一个会话只看它的 canHandle：会话按记下的字段认，不按 id 的写法。没实现 canHandle 的适配器不认领任何会话，
// id 以它的平台名开头的也一样；没有适配器认领时，发消息报错写明会话 id。
// ════════════════════════════════════════════════════════════

/** 只列给定的几个 adapter 的 source */
const sourceOf = (...adapters: Array<[id: string, adapter: Partial<PlatformAdapter>]>) => ({
  list: () =>
    adapters.map(
      ([id, adapter]) =>
        ({
          id,
          use: { adapterName: id, getConnections: () => [], sendMessage: async () => {}, ...adapter },
        }) as unknown as ProviderEntry<PlatformAdapter>,
    ),
});

describe('认领只看 canHandle', () => {
  it('没实现 canHandle 的适配器不认领任何会话，id 以它的平台名开头的也一样', async () => {
    const source = sourceOf(
      ['zz-a', { platform: 'zz' }],
      ['zz-b', { platform: 'zz', canHandle: id => id === 'room-1' }],
    );
    expect(await resolvePlatformBySession(source, 'zz:room-2')).toBeUndefined();
    expect((await resolvePlatformBySession(source, 'room-1'))?.id).toBe('zz-b');
  });

  it('没有适配器认领时，发消息报错只写明会话 id，不按 id 开头去列哪个平台的连接', async () => {
    const connections = () => [{ id: 'c', platform: 'zz', selfId: '1', status: 'online' as const }];
    const source = sourceOf(['zz-a', { platform: 'zz', getConnections: connections, canHandle: () => false }]);
    await expect(sendPlatformMessage(source, 'zz:1:group:2', '<文本>')).rejects.toThrow(
      /^没有 platform adapter 能处理 sessionId="zz:1:group:2"$/,
    );
  });
});
