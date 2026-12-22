import { afterEach, describe, expect, it } from 'vitest';
import { Kernel } from '../../packages/kernel/src/index.js';
import { recordSignals } from '../helpers/signals.js';

// Kernel 外壳的可观测行为：构造选项。

const apps: Kernel[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
});
function track<T extends Kernel>(app: T): T {
  apps.push(app);
  return app;
}

describe('构造选项', () => {
  it('构造不报版本：只报三样内置服务的登记，过后也不补报', async () => {
    const { report, signals } = recordSignals();
    track(new Kernel({ report }));
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(signals).toEqual(
      ['lifecycle', 'services', 'plugins'].map(service => ({ code: 'service-registered', instance: '', service })),
    );
  });
});
