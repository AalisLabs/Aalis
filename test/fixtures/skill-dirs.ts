import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {} from '../../packages/api-agent/src/index.js'; // agent:turn:before 的键类型
import { contributions } from '../../packages/api-contributions/src/index.js';
import type { Hooks } from '../../packages/api-hooks/src/index.js';
import type { SkillSource } from '../../packages/api-skills/src/index.js';
import { definePlugin } from '../../packages/core/src/index.js';
import type { CommandRegistry } from '../../packages/plugin-commands/src/commands.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';

// 技能注册表的测试件：临时目录里写技能文件夹，交 skills:source 的来源插件，跑一次回合开始的钩子（注册表在这里取各来源的
// 目录、比对没挂上监听的目录、等这个会话看得见的目录扫完）。

/** 新建的临时目录（真实路径）；用完交给 removeTemp 删 */
export function tempDir(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

export function removeTemp(dirs: string[]): void {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}

/** 在 dir 下写一个技能文件夹：SKILL.md 带 name、description 与另给的 frontmatter，files 是附属文件；交回文件夹路径 */
export function writeSkill(
  dir: string,
  folder: string,
  { name = folder, description = `${folder} 的说明`, body = `${folder} 的正文`, extra = '' } = {},
  files: Record<string, string> = {},
): string {
  const at = join(dir, folder);
  mkdirSync(at, { recursive: true });
  writeFileSync(join(at, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n${extra}---\n\n${body}\n`);
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(at, rel, '..'), { recursive: true });
    writeFileSync(join(at, rel), content);
  }
  return at;
}

/** 交一份 skills:source（局部 id 为 skills）的插件；插件名即贡献全局键的前半 */
export function skillSource(name: string, source: Omit<SkillSource, 'id'>) {
  return definePlugin({
    name,
    uses: { contributions },
    apply({ contributions }) {
      contributions.use.contribute('skills:source', { id: 'skills', ...source });
    },
  });
}

/** 跑一次这个会话的回合开始钩子（没有输入），默认动作什么都不做 */
export function turn(hooks: { use: Hooks }, sessionId: string) {
  return hooks.use.run('agent:turn:before', { turnId: `turn-${sessionId}`, sessionId, inputs: [] }, async () => {});
}

export const skillCommand =
  (registry: CommandRegistry) =>
  async (line: string, sessionId = 's-1') => {
    const parsed = registry.parseCommand(line);
    if (!parsed) throw new Error(`不是指令: ${line}`);
    const out = await registry.run(parsed.name, {
      sessionId,
      platform: 'webui',
      userId: 'u-1',
      people: [{ platform: 'webui', userId: 'u-1' }],
      args: parsed.args,
      raw: parsed.raw,
    });
    return String(toSource(out));
  };
