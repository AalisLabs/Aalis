import { describe, expect, it } from 'vitest';
import type { PluginStatusEntry } from '../../packages/core/src/index.js';
import { unprovidedServices } from '../../packages/runtime/src/start.js';

// ════════════════════════════════════════════════════════════
// @aalis/runtime — 启动告警的判据：加载完仍是 pending 的插件，它 required 的哪些服务此刻没有提供者。
// 提供者只认宿主的根（登记方为空串）与在运行、在激活的插件登记的条目：被定下要关的插件条目可能还登记着，不算。
// ════════════════════════════════════════════════════════════

type Status = Pick<PluginStatusEntry, 'instanceId' | 'state' | 'uses'>;

const plugin = (
  instanceId: string,
  state: Status['state'],
  required: string[] = [],
  optional: string[] = [],
): Status => ({
  instanceId,
  state,
  uses: [
    ...required.map(service => ({ key: service, service, kind: 'required' as const })),
    ...optional.map(service => ({ key: service, service, kind: 'optional' as const })),
  ],
});

/** 服务登记的替身：服务名 → 登记着它的登记方 */
const registry = (seats: Record<string, string[]>) => ({
  inspect: (service: string) => (seats[service] ?? []).map(seat => ({ seat })),
});

describe('unprovidedServices', () => {
  it('pending 的插件列出 required 而没有提供者的服务，按声明的先后；optional 的与有提供者的不列', () => {
    const status = [plugin('user', 'pending', ['gone-a', 'here', 'gone-b'], ['gone-optional']), plugin('p', 'active')];
    expect([...unprovidedServices(status, registry({ here: ['p'] }))]).toEqual([['user', ['gone-a', 'gone-b']]]);
  });

  it('宿主的根、在运行与在激活的插件登记的算提供者', () => {
    const status = [
      plugin('user', 'pending', ['from-root', 'from-active', 'from-activating']),
      plugin('a', 'active'),
      plugin('b', 'activating'),
    ];
    const services = registry({ 'from-root': [''], 'from-active': ['a'], 'from-activating': ['b'] });
    expect([...unprovidedServices(status, services)]).toEqual([]);
  });

  it('只有被定下要关的插件登记着的服务算没有提供者；另有一家没在关的就算有', () => {
    const status = [
      plugin('user', 'pending', ['closing-only', 'both']),
      plugin('x', 'deactivating'),
      plugin('y', 'active'),
    ];
    const services = registry({ 'closing-only': ['x'], both: ['x', 'y'] });
    expect([...unprovidedServices(status, services)]).toEqual([['user', ['closing-only']]]);
  });

  it('不是 pending 的插件不列，缺什么都一样', () => {
    const status = (['active', 'activating', 'deactivating', 'error', 'disabled'] as const).map(state =>
      plugin(state, state, ['gone']),
    );
    expect([...unprovidedServices(status, registry({}))]).toEqual([]);
  });
});
