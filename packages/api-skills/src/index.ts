// ============================================================
// @aalis/api-skills — 技能契约
//
// 技能是一个带 SKILL.md 的文件夹：模型按清单里的说明挑，经加载工具把正文放进上下文。技能从哪来与技能怎么用分开：
// - 来源经贡献点 skills:source 交技能目录（插件交包里带的，用户技能的来源交数据目录与各项目里的），只管交目录，
//   可以声明让位、可以给删除；
// - 注册表收全部来源，读目录、跟着变动重读，按同名规则算每个技能露出的名字，经服务 skills 给别的插件查。
// 同名规则：先比场所（处处可见的在前），再比让位（没声明让位的在前），再比位次（贡献的全局键的码元序）；处处可见的在全部
// 处处可见的里算，限场所的在「处处可见的加同一场所的」里算，同名第一个露出原名，其余露出 alias（名字加短 hash）。
// ============================================================

import { hashedName } from '@aalis/api-authority';
import type {} from '@aalis/api-contributions'; // declaration merging 锚点（下方 ContributionPointMap 增强）
import { defineService } from '@aalis/core';
import { splitFrontmatter } from '@aalis/util-content-dirs';
import { parse as parseYaml } from 'yaml';

/** 读 SKILL.md 的 frontmatter（YAML 对象）与正文；没有或解析不出 frontmatter 的 fm 为 null */
export function parseSkillMd(text: string): { fm: Record<string, unknown> | null; body: string } {
  const split = splitFrontmatter(text);
  if (!split) return { fm: null, body: text };
  try {
    const parsed = parseYaml(split.head) as unknown;
    return {
      fm: parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null,
      body: split.body,
    };
  } catch {
    return { fm: null, body: split.body };
  }
}

export function validSkillFields(
  fm: Record<string, unknown> | null,
): fm is Record<string, unknown> & { name: string; description: string } {
  return (
    typeof fm?.name === 'string' && !!fm.name.trim() && typeof fm.description === 'string' && !!fm.description.trim()
  );
}

/** 一个技能目录：下面每个带 SKILL.md 的真实子目录（不是符号链接）是一个技能 */
export interface SkillDir {
  /** 本机绝对路径 */
  readonly dir: string;
  /** 只在场所键是它的会话里可见（子会话取根会话的场所）；不给即处处可见 */
  readonly place?: string;
}

/** 贡献点 skills:source 的一份：一个来源交的技能目录 */
export interface SkillSource {
  id: string;
  /** 此刻的技能目录；注册表在收到这份贡献时、每回合开始时与 {@link SkillsService.listFresh} 时各取一次，多出来的接上、少了的撤下 */
  dirs(): readonly SkillDir[];
  /** 与没声明它的来源里的技能同名时让位 */
  yields?: true;
  /** 给了的来源里的技能可以删，交技能文件夹的真实路径；删不掉时抛错。没给的只读 */
  remove?(skillDir: string): Promise<void>;
  /** 给了的来源里限场所的技能可以提升成处处可见的，交技能文件夹的真实路径；做不成时抛错 */
  promote?(skillDir: string): Promise<void>;
}

/** 注册表里的一个技能 */
export interface SkillInfo {
  /** SKILL.md 里的名字 */
  name: string;
  /** 只指这一个的写法：名字加短 hash，由来源的全局键（限场所的另接场所键）算出，见 {@link skillAlias} */
  alias: string;
  /** 露出的名字：在它可见的范围里是同名第一个的为原名，否则为 alias */
  exposed: string;
  description: string;
  /** 技能文件夹的真实路径 */
  dir: string;
  place?: string;
  /** 交来它的来源：贡献的全局键 */
  source: string;
}

/**
 * 技能的 alias：api-authority 的 hashedName，key 是来源的全局键，限场所的另接 `\0` 与场所键。注册表按它给每个技能算 alias，
 * 写技能之前要先知道 alias 的一方（如查重的来源）也用它
 */
export function skillAlias(name: string, source: string, place?: string): string {
  return hashedName(name, place === undefined ? source : `${source}\u0000${place}`);
}

export interface SkillsService {
  /** 读 SKILL.md 的大小上限（字节），超过的不收：写技能的一方据它先拒 */
  readonly maxSkillBytes: number;
  /** 全部登记的技能（含露出 alias 的），按同名规则的次序 */
  list(): readonly SkillInfo[];
  /** 先把各来源的目录都比对一遍、有变动的读完，再交回 {@link list}：写技能的一方查重名用 */
  listFresh(): Promise<readonly SkillInfo[]>;
  /** 这个会话看得见的技能里按露出的名字或 alias 找 */
  find(name: string, sessionId: string): SkillInfo | undefined;
}

export const skills = defineService<SkillsService>('skills');

declare module '@aalis/api-contributions' {
  interface ContributionPointMap {
    'skills:source': SkillSource;
  }
}
