import { afterEach, describe, expect, it } from 'vitest';
import {
  definePlugin,
  defineService,
  Kernel,
  optional,
  pluginsService,
  provide,
} from '../../packages/kernel/src/index.js';
import { recordSignals } from '../helpers/signals.js';

// 宿主与插件用得到的接口里几处平时测不到的返回：选择层的 list()、provide 的登记信号、插件管理服务查不到插件时的返回。

const apps: Kernel[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
});
function track(app: Kernel): Kernel {
  apps.push(app);
  return app;
}

describe('选择层的 list()（规则 9、10）', () => {
  it('required 与 optional 的选择层都按挑选次序列出全部提供者的登记视图', async () => {
    const svc = defineService<{ id: string }>('__t:surface-all');
    const app = track(new Kernel({ report() {} }));
    const host = app.bind({ provide });
    host.provide.use(svc, { id: 'low' }, { entryId: 'root/low' });
    host.provide.use(svc, { id: 'high' }, { priority: 5, entryId: 'root/high' });
    let seen: { required: string[]; optional: string[] } | undefined;
    await app.plugins.register(
      definePlugin({
        name: 'lister',
        uses: { must: svc, maybe: optional(svc) },
        apply({ must, maybe }) {
          seen = {
            required: must.list().map(p => p.use.id),
            optional: maybe.list().map(p => p.use.id),
          };
        },
      }),
    );
    expect(seen).toEqual({ required: ['high', 'low'], optional: ['high', 'low'] });
  });
});

describe('provide 的登记信号', () => {
  it('同一激活登记多个条目时带上条目 id；按激活身份登记的一条保持原样', async () => {
    const { report, signals } = recordSignals();
    const app = track(new Kernel({ report }));
    const svc = defineService<{ id: string }>('__t:surface-log');
    await app.plugins.register(
      definePlugin({
        name: 'multi',
        uses: { provide },
        apply({ provide }) {
          provide.use(svc, { id: 'a' }, { entryId: 'multi/a' });
          provide.use(svc, { id: 'b' }, { entryId: 'multi/b' });
          provide.use(svc, { id: 'c' }, { entryId: '' });
        },
      }),
    );
    await app.plugins.register(
      definePlugin({
        name: 'single',
        uses: { provide },
        apply: ({ provide }) => void provide.use(svc, { id: 'single' }),
      }),
    );
    expect(signals.filter(signal => signal.code === 'service-registered' && signal.service === svc.name)).toEqual([
      { code: 'service-registered', instance: 'multi', service: svc.name, entryId: 'multi/a' },
      { code: 'service-registered', instance: 'multi', service: svc.name, entryId: 'multi/b' },
      { code: 'service-registered', instance: 'multi', service: svc.name, entryId: '' },
      { code: 'service-registered', instance: 'single', service: svc.name },
    ]);
  });
});

describe('插件管理服务的快照', () => {
  it('getPlugin 查不到的实例返回 undefined，不抛', () => {
    const app = track(new Kernel({ report() {} }));
    const { plugins } = app.bind({ plugins: pluginsService });
    expect(plugins.use.getPlugin('nope')).toBeUndefined();
  });
});
