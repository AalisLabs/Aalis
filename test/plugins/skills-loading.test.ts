import { afterEach, describe, expect, it } from 'vitest';
import { sessionSettings } from '../../packages/api-session-settings/src/index.js';
import { skills } from '../../packages/api-skills/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import skillsPlugin from '../../packages/plugin-skills/src/index.js';
import { HUB_PLUGINS } from '../fixtures/hubs.js';
import { removeTemp, skillSource, tempDir, writeSkill } from '../fixtures/skill-dirs.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 技能服务一发布，激活时已在的来源交的目录已读完：发布那一刻起别的插件就会经它列出、加载技能。
// 来源插件先登记、交一个真实的临时目录，技能注册表随后登记。
// ════════════════════════════════════════════════════════════

describe('技能表载入', () => {
  const temps: string[] = [];
  let app: App;

  afterEach(async () => {
    await app?.stop();
    removeTemp(temps);
  });

  it('激活时已在的来源：技能服务发布时它的目录已读完', async () => {
    const dir = tempDir('zz-skills-load-');
    temps.push(dir);
    writeSkill(dir, 'zz-demo', { description: '演示技能' });
    app = new App({ logger: silentLogger() });
    // skills 的必需依赖：会话设置的替身，各会话没有自己的值
    app.bind({ provide }).provide.use(sessionSettings, {
      register: () => () => {},
      chain: () => ({ parts: [] }),
    } as never);
    const seen: string[][] = [];
    app.bind({ skills }).skills.follow(svc => void seen.push(svc.list().map(s => s.name)));
    await Promise.all(HUB_PLUGINS.map(definition => app.plugins.register(definition)));
    await app.plugins.register(skillSource('zz-pack', { dirs: () => [{ dir }] }));
    await app.plugins.register(skillsPlugin, {});
    await pluginsSettled(app);
    expect(app.plugins.getPlugin(skillsPlugin.name)?.state, 'skills 未激活').toBe('active');
    expect(seen, '发布时技能表是空的').toEqual([['zz-demo']]);
  });
});
