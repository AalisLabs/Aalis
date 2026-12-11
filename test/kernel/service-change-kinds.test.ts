import { describe, expect, it } from 'vitest';
import { defineService, provide, services } from '../../packages/kernel/src/index.js';
import { ActivationHost } from '../../packages/kernel/src/orchestration/activation-host.js';
import { ServiceContainer } from '../../packages/kernel/src/primitives/services.js';
import { spawnActivation } from '../helpers/activation.js';
import { reporterTo, reportTo } from '../helpers/report-to.js';
import { silentLogger } from '../helpers/silent-logger.js';

describe('服务变更的通知带上是哪一种', () => {
  it('新登记带 registered，没在关的登记方自行撤回带 withdrawn（重复退订不通知）；改偏好、被定下要关的激活撤回自己的条目、开始关时的整体撤回不带', async () => {
    const log = silentLogger();
    const host = new ActivationHost(new ServiceContainer(), reportTo(log));
    const seen: unknown[][] = [];
    host.runtime.watchServices((name, change) => void seen.push([name, change]));
    const activation = spawnActivation(host, 'p');
    const caps = host.bind(activation, { provide, services });
    const [s, t, u] = ['s', 't', 'u'].map(name => defineService<object>(`kinds:${name}`));
    const off = caps.provide.use(s, {});
    caps.provide.use(t, {});
    const offU = caps.provide.use(u, {});
    off();
    off();
    caps.services.use.prefer(t, 'p');
    // 被定下要关、还没开始关：它自己撤回的条目不算自行撤回
    host.order.decide([activation], reporterTo(log));
    offU();
    await activation.closed;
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

describe('订阅可以只看一个服务', () => {
  it('只看一个服务的订阅在别的服务变更时不被调用；不分服务的每次都调，并先于只看这个服务的；退订之后不再调', () => {
    const host = new ActivationHost(new ServiceContainer(), reportTo(silentLogger()));
    const seen: string[] = [];
    const offOne = host.runtime.watchServices(name => void seen.push(`只看 s：${name}`), 'only:s');
    const offAll = host.runtime.watchServices(name => void seen.push(`不分服务：${name}`));
    host.runtime.serviceChanged('only:s');
    host.runtime.serviceChanged('only:t');
    expect(seen).toEqual(['不分服务：only:s', '只看 s：only:s', '不分服务：only:t']);
    offOne();
    offAll();
    host.runtime.serviceChanged('only:s');
    expect(seen).toHaveLength(3);
  });
});
