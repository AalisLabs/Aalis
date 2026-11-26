import { describe, expect, it } from 'vitest';
import { DefaultLogger, defineService, lifecycle, provide, services } from '../../packages/core/src/index.js';
import { quietLogger } from '../../packages/core/src/infrastructure/logger.js';
import { ActivationHost } from '../../packages/core/src/orchestration/activation-host.js';
import { ServiceContainer } from '../../packages/core/src/primitives/services.js';

describe('服务变更的通知带上是哪一种', () => {
  it('新登记带 registered，没在关的登记方自行撤回带 withdrawn（重复退订不通知）；改偏好、已开始关闭的激活撤回自己的条目、关闭时的整体摘除不带', async () => {
    const host = new ActivationHost(new ServiceContainer(), quietLogger(new DefaultLogger('test', 'error')));
    const seen: unknown[][] = [];
    host.runtime.watchServices((name, change) => void seen.push([name, change]));
    const activation = host.create('p');
    const caps = host.bind(activation, { provide, services, lifecycle });
    const [s, t, u] = ['s', 't', 'u'].map(name => defineService<object>(`kinds:${name}`));
    const off = caps.provide.use(s, {});
    caps.provide.use(t, {});
    caps.lifecycle.use.onDrain(caps.provide.use(u, {}));
    off();
    off();
    caps.services.use.prefer(t, 'p');
    await activation.disposeAsync();
    expect(seen).toEqual([
      ['kinds:s', 'registered'],
      ['kinds:t', 'registered'],
      ['kinds:u', 'registered'],
      ['kinds:s', 'withdrawn'],
      ['kinds:t', undefined],
      ['kinds:u', undefined],
      ['kinds:t', undefined],
    ]);
  });
});
