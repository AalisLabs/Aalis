import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sessionSettings } from '../../packages/api-session-settings/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import skillsPlugin, { skills } from '../../packages/plugin-skills/src/index.js';
import storageLocal from '../../packages/plugin-storage-local/src/index.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { HUB_PLUGINS } from '../fixtures/hubs.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// 技能服务一发布，技能表已按存储扫完：发布那一刻起别的插件就会经它列出、加载技能。
// 冷启动时 skills 与 storage-local 连着登记，storage-local 做完真实 I/O 才发布存储：storage 是 skills 的必需依赖，
// skills 等它在场才初始化。
// 真 storage-local + 真 skills；技能在存储的内容目录 self:/skills/ 里，即数据目录的 self/skills。
// ════════════════════════════════════════════════════════════

describe('skills 技能表载入（真 storage-local）', () => {
  let base: string;
  let app: App;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'aalis-skills-load-'));
    const dir = join(base, 'self', 'skills', 'zz-demo');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), '---\nname: zz-demo\ndescription: 演示技能\n---\n正文\n');
  });

  afterEach(async () => {
    await app?.stop();
    rmSync(base, { recursive: true, force: true });
  });

  /** 起 App，跟随技能服务：它一发布就同步挂上，记下那一刻列得出的技能名 */
  function start(): string[][] {
    app = new App({ logLevel: 'error' });
    provideHostPaths(app, base);
    // skills 的必需依赖：会话设置的替身，各会话没有自己的值
    app.bind({ provide }).provide.use(sessionSettings, {
      register: () => () => {},
      chain: () => ({ parts: [] }),
    } as never);
    const seen: string[][] = [];
    app.bind({ skills }).skills.follow(svc => void seen.push(svc.listSkills().map(s => s.name)));
    return seen;
  }

  it('skills 与 storage-local 连着登记：技能服务发布时技能表已扫完', async () => {
    const seen = start();
    await Promise.all([
      ...HUB_PLUGINS.map(definition => app.plugin(definition)),
      app.plugin(skillsPlugin, {}),
      app.plugin(storageLocal, {}),
    ]);
    await pluginsSettled(app);
    expect(app.plugins.getPlugin(skillsPlugin.name)?.state, 'skills 未激活').toBe('active');
    expect(seen, '发布时技能表是空的').toEqual([['zz-demo']]);
  });
});
