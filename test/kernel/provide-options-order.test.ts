import { afterEach, describe, expect, it } from 'vitest';
import {
  definePlugin,
  defineService,
  Kernel,
  optional,
  type Provide,
  provide,
  services,
} from '../../packages/kernel/src/index.js';
import type { Logger } from '../../packages/schema-log/src/index.js';
import { reportTo } from '../helpers/report-to.js';

// provide 先把选项读完，再判定这次激活是否已被定下要关，随后写入容器：选项上的 getter 在读的时候执行，「服务已注册」
// 这条日志（宿主的日志器）在写入并通知之后才记。判定与写入之间不执行外来代码。

const apps: Kernel[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
});

/** 一个应用、一个已激活的插件 p（交出它的 provide 能力）；onLine 在宿主日志器收到每一条时调用 */
async function world(onLine: (line: string) => void = () => {}) {
  const lines: string[] = [];
  const tag =
    (level: string) =>
    (...args: unknown[]) => {
      const line = `${level}|${args.map(String).join(' ')}`;
      lines.push(line);
      onLine(line);
    };
  const logger: Logger = {
    debug: tag('debug'),
    info: tag('info'),
    warn: tag('warn'),
    error: tag('error'),
    child: () => logger,
  };
  const app = new Kernel({ report: reportTo(logger) });
  apps.push(app);
  const host = app.bind({ services });
  let cap!: Provide;
  await app.plugins.register(
    definePlugin({
      name: 'p',
      uses: { provide },
      apply: ({ provide }) => {
        cap = provide.use;
      },
    }),
  );
  lines.length = 0;
  return { app, host, cap, lines };
}

describe('provide 先读完选项，再判定与写入', () => {
  it('选项的 getter 里卸载这个插件：这次登记被拒收，容器里没有这一条（规则 2、15）', async () => {
    const svc = defineService<object>('po:unload');
    const { app, host, cap, lines } = await world();
    const off = cap(
      svc,
      {},
      {
        get entryId() {
          void app.plugins.unload('p');
          return 'late';
        },
      },
    );
    expect(host.services.use.inspect(svc)).toEqual([]);
    expect(lines.filter(line => line.includes('po:unload'))).toEqual([
      'warn|激活 "p" 正在关，不再收新的登记（头一条被拒的是 provide("po:unload")）',
    ]);
    expect(() => off()).not.toThrow();
  });

  it('选项的 getter 里停机：这次登记被拒收，不记「服务已注册」（规则 2、16）', async () => {
    const svc = defineService<object>('po:stop');
    const { app, cap, lines } = await world();
    let stopping: Promise<void> | undefined;
    cap(
      svc,
      {},
      {
        get label() {
          stopping ??= app.stop();
          return 'x';
        },
      },
    );
    expect(lines.filter(line => line.includes('po:stop'))).toEqual([
      'warn|激活 "p" 正在关，不再收新的登记（头一条被拒的是 provide("po:stop")）',
    ]);
    await stopping;
  });

  it('选项上的每个 getter 只执行一次（接口约定「发布的选项」）', async () => {
    const svc = defineService<object>('po:once');
    const { host, cap } = await world();
    const reads: string[] = [];
    cap(
      svc,
      {},
      {
        get entryId() {
          reads.push('entryId');
          return 'one';
        },
        get priority() {
          reads.push('priority');
          return 3;
        },
        get exclusive() {
          reads.push('exclusive');
          return false;
        },
        get label() {
          reads.push('label');
          return 'once';
        },
      },
    );
    expect(reads).toEqual(['entryId', 'priority', 'exclusive', 'label']);
    expect(host.services.use.inspect(svc).map(info => [info.contextId, info.priority])).toEqual([['one', 3]]);
  });

  it('entryId 按普通读取取值：原型上的访问器照样读到，各条以各自的 id 登记', async () => {
    const svc = defineService<object>('po:proto');
    const { host, cap } = await world();
    class ModelEntry {
      constructor(readonly model: string) {}
      get entryId() {
        return `model-${this.model}`;
      }
    }
    cap(svc, {}, new ModelEntry('a'));
    cap(svc, {}, new ModelEntry('b'));
    expect(host.services.use.inspect(svc).map(info => info.contextId)).toEqual(['model-a', 'model-b']);
  });

  it('其余选项同样按普通读取取值：原型上的访问器给的独占、优先级与展示名照样生效（规则 9；接口约定「发布的选项」）', async () => {
    const svc = defineService<object>('po:proto-rest');
    const { host, cap } = await world();
    class Exclusive {
      get entryId() {
        return 'one';
      }
      get priority() {
        return 10;
      }
      get exclusive() {
        return true;
      }
      get label() {
        return 'label';
      }
    }
    cap(svc, {}, new Exclusive());
    expect(host.services.use.inspect(svc)).toEqual([
      { contextId: 'one', seat: 'p', priority: 10, label: 'label', exclusive: true, selected: true },
    ]);
    expect(() => cap(svc, {}, { entryId: 'two' })).toThrow(expect.objectContaining({ code: 'exclusive-conflict' }));
  });

  it('「服务已注册」记下时，跟随这项服务的一方已经换到新登记的这一条（规则 9、11）', async () => {
    const svc = defineService<{ n: number }>('po:notified');
    const events: string[] = [];
    const { app, cap } = await world(line => {
      if (line.startsWith('debug|服务已注册: po:notified')) events.push('logged');
    });
    app.bind({ svc: optional(svc) }).svc.follow(handle => void events.push(`follow ${handle.n}`));
    cap(svc, { n: 1 });
    cap(svc, { n: 2 }, { priority: 1, entryId: 'p/2' });
    expect(events).toEqual(['follow 1', 'logged', 'follow 2', 'logged']);
  });

  it('登记没成（独占冲突）时不记「服务已注册」（规则 9）', async () => {
    const svc = defineService<object>('po:exclusive');
    const { host, cap, lines } = await world();
    cap(svc, {}, { exclusive: true });
    expect(() => cap(svc, {}, { entryId: 'p/2' })).toThrow(/独占登记/);
    expect(lines.filter(line => line.includes('服务已注册'))).toEqual(['debug|服务已注册: po:exclusive']);
    expect(host.services.use.inspect(svc)).toHaveLength(1);
  });
});
