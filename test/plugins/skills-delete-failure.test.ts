import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { App, services } from '../../packages/core/src/index.js';
import skillsPlugin, { type SkillsService, skills } from '../../packages/plugin-skills/src/index.js';
import storageLocal from '../../packages/plugin-storage-local/src/index.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { registerHubs } from '../fixtures/hubs.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';

// ════════════════════════════════════════════════════════════
// 技能删除失败要报出来：以前删不掉（根不可删、EACCES、文件锁）只记 warn，
// deleteSkill 照常移除缓存并返回 true，技能从列表消失，重扫或重启后又回来；
// removeSkillFile 返回 false，工具回「skill 不存在或文件不存在」，把权限失败说成不存在。
// 真 fs storage，技能在内容目录 self:/skills/ 里（数据目录的 self/skills）；技能目录与它的子目录改成只读，删除必然失败
// （EACCES）。root 不受目录权限约束，按 root 跑时跳过。
// ════════════════════════════════════════════════════════════

describe.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('skills 删除失败（真 fs，目录只读）', () => {
  let base: string;
  let app: App;
  let svc: SkillsService;
  /** 技能目录与它下面的 references：只读，里面的条目删不掉 */
  const locked = () => [join(base, 'self', 'skills', 'zz-demo'), join(base, 'self', 'skills', 'zz-demo', 'references')];

  beforeEach(async () => {
    base = mkdtempSync(join(tmpdir(), 'aalis-skills-del-'));
    mkdirSync(join(base, 'self', 'skills', 'zz-demo', 'references'), { recursive: true });
    writeFileSync(
      join(base, 'self', 'skills', 'zz-demo', 'SKILL.md'),
      '---\nname: zz-demo\ndescription: d\n---\nbody\n',
    );
    writeFileSync(join(base, 'self', 'skills', 'zz-demo', 'references', 'a.md'), 'a');
    for (const dir of locked()) chmodSync(dir, 0o555);

    app = new App({ logLevel: 'error' });
    await registerHubs(app);
    provideHostPaths(app, base);
    await app.plugins.register(storageLocal, {});
    // skills 的必需依赖：会话设置的替身，各会话没有自己的值
    await app.plugins.register(sessionValuesPlugin({}), {});
    await app.plugins.register(skillsPlugin, {});
    svc = app.bind({ services }).services.use.get(skills)!;
    await svc.rescan();
  });

  afterEach(async () => {
    await app.stop();
    for (const dir of locked()) chmodSync(dir, 0o755);
    rmSync(base, { recursive: true, force: true });
  });

  it('deleteSkill 抛错，技能留在列表里，目录仍在', async () => {
    await expect(svc.deleteSkill('zz-demo')).rejects.toThrow('删除技能目录失败');
    expect(svc.getSkill('zz-demo')).toBeDefined();
    expect(existsSync(join(base, 'self', 'skills', 'zz-demo', 'SKILL.md'))).toBe(true);
  });

  it('removeSkillFile 抛错而不是返回 false（false 会被说成「不存在」）', async () => {
    await expect(svc.removeSkillFile('zz-demo', 'references/a.md')).rejects.toThrow('删除附属文件失败');
    expect(existsSync(join(base, 'self', 'skills', 'zz-demo', 'references', 'a.md'))).toBe(true);
  });
});
