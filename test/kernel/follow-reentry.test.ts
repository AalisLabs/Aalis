import { afterEach, describe, expect, it } from 'vitest';
import { definePlugin, defineService, Kernel, provide, services } from '../../packages/kernel/src/index.js';
import { reportTo } from '../helpers/report-to.js';
import { silentLogger } from '../helpers/silent-logger.js';

const apps: Kernel[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
});

describe('follow 串行交接在旧清理同步改了选中的那一家时仍成立（规则 11）', () => {
  it('旧清理的 Promise 落定前不挂新实例；落定后挂的是清理里改选的那一家', async () => {
    const app = new Kernel({ report: reportTo(silentLogger()) });
    apps.push(app);
    const S = defineService<{ name: string }>('t:reentry:s');
    const host = app.bind({ provide, services });
    host.provide.use(S, { name: 'A' }, { priority: 2, entryId: 'prov-a' });
    host.provide.use(S, { name: 'B' }, { priority: 1, entryId: 'prov-b' });
    host.provide.use(S, { name: 'C' }, { priority: 0, entryId: 'prov-c' });
    const log: string[] = [];
    let pending = 0;
    await app.plugins.register(
      definePlugin({
        name: 'f',
        uses: { s: S, services },
        apply({ s, services }) {
          s.follow(p => {
            log.push(`attach ${p.name} pending=${pending}`);
            return () => {
              pending++;
              // 旧清理同步改了选中的那一家：重入的 pump 必须让步，等本次清理落定后再按新选中的那一家挂
              if (p.name === 'A') services.use.prefer(S, 'prov-c');
              return new Promise<void>(r => setTimeout(r, 10)).then(() => {
                pending--;
              });
            };
          });
        },
      }),
    );
    host.services.use.prefer(S, 'prov-b');
    await new Promise(r => setTimeout(r, 50));
    expect(log).toEqual(['attach A pending=0', 'attach C pending=0']);
  });
});
