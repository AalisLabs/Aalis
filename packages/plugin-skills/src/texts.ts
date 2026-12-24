// 本插件自己的原文字典：显示名、配置项，技能页与会话右侧技能页的文字、列表、状态、动作回执与报错（只读的来源、删不掉技能目录、
// 不能提升与提升失败、没有这一层），工具分组名与概述，按会话字段「启用的技能」的称呼、说明，与它的可选项来源里的「全部技能」与
// 各项的说明，/skills 指令与它两个参数的说明、回复，技能没登记上时的提示与原因
import { defineTexts } from '@aalis/schema-i18n';
import en from './locales/en.js';

const SOURCE = {
  displayName: '技能系统 (Agent Skills)',
  maxSkillBytesLabel: '单 skill 最大字节数',
  maxSkillBytesDescription: 'SKILL.md 单文件最大字节数，避免一次加载过大内容污染上下文。',
  maxListedLabel: '提示里最多列出的技能数',
  maxListedDescription: '技能数量不限。超出的不写进提示，模型用 list_skills 按关键词查。',
  loadedMaxRatioLabel: '已加载技能的总量上限（占模型窗口的比例）',
  loadedMaxRatioDescription:
    '每个会话已加载的技能正文合计（按 token 估）最多占这次所用模型窗口的多少，0.01 到 0.5。加载新技能超了就卸下最久没用的；单个技能本身就超了的不加载。',
  discoveryEnabledLabel: '在提示词里列出技能',
  discoveryEnabledDescription:
    '在系统提示里列出这个会话能用的技能，每个一行名称与描述，只在模型看得见 load_skill 时列；关闭时不列，已加载技能的正文照常注入。',
  skills: '技能',
  delete: '删除',
  deleteConfirm: '删除这个技能的整个目录（含脚本、引用与资源）？',
  skillMissing: '技能 {name} 不存在',
  readOnly: '技能 {name} 来自 {source}，只读',
  deleted: '已删除技能 {name}',
  deleteDirFailed: '删除技能目录失败 {path}：{error}',
  promote: '提升到全局',
  notPromotable: '技能 {name} 不能提升：只有来自项目文件夹的技能能提升到全局',
  promoted: '已把技能 {name} 提升到全局',
  promoteFailed: '提升技能 {name} 失败：{error}',
  status: '状态',
  enabledState: '启用',
  enabledByName: '启用（按名字）',
  disabledState: '没启用',
  someEnabled: '部分启用',
  enable: '启用',
  disable: '停用',
  inherit: '恢复继承',
  resetDefault: '恢复默认',
  noLayer: '这个会话没有这一层：子会话只有本会话一层，按 id 留下的空记录与还没有场所记录的会话没有场所层',
  noPlaceLayer: '这一层没有可列的：子会话只有本会话一层，按 id 留下的空记录与还没有场所记录的会话没有场所层',
  childOnly: '这一层没有可列的：子会话只有本会话一层',
  noLoadSkill: '这个会话选的工具里没有 load_skill：启用的技能不会列给模型，也加载不了',
  noSkills: '还没有技能',
  name: '名称',
  description: '描述',
  files: '附属文件',
  fileCounts: '脚本 {scripts, number} / 引用 {references, number} / 资源 {assets, number}',
  list: '{items, list}',
  license: '许可证',
  location: '位置',
  source: '来源',
  alias: '只指它的写法',
  place: '场所',
  scripts: '脚本',
  references: '引用',
  assets: '资源',
  body: 'SKILL.md 正文',
  groupLabel: '使用技能',
  groupSummary: '查询与加载可复用的 Agent Skills（兼容 Anthropic SKILL.md 标准），读技能的附属文件',
  enabledLabel: '启用的技能',
  enabledDescription:
    '这个会话能用哪些技能：* 即全部技能，空列表一个都不启用；写名字的管所有同名的，写名字加短 hash 的只管那一个。技能清单、指令 skills、技能列表与加载都只认这里启用的',
  allSkills: '全部技能',
  optionDescription: '{description}（来源：{source}）',
  skillsCommandDescription:
    '列出这个会话能用的技能（名称与描述）；写上名字就给这个会话加载它，名字后面的话接着当这一轮的输入发给她',
  skillsNameArgument: '要加载的技能：列出的名字，或带短 hash 的写法',
  skillsMessageArgument: '加载之后当这一轮的输入发给她的话，照敲的原样',
  noUsableSkills:
    '这个会话没有能用的技能：技能要在这个会话启用，模型还要看得见 load_skill 工具（在「使用技能」工具分组里）',
  usableSkillsHeader: '这个会话能用的技能（{count, number} 个），点名要用哪个时她会加载：',
  usableSkillLine: '{name}：{description}',
  skillLoaded: '已加载技能 {name}，她之后的回复用得上。',
  unknownSkill: '认不出技能 {name}：这个会话能用的技能里没有它。用 {prefix}skills 看能用的技能。',
  invalidTitle: '技能 {file} 没有登记',
  invalidDetail: '改好这个文件，下一回合重读后登记。原因：{reason}',
  bundledDetail: '它是插件 {plugin} 带的：更新这个插件，或把原因告诉它的作者。原因：{reason}',
  noFrontmatter:
    '开头没有 --- 包起来的文件头，或文件头超过 8192 个字符、不是普通的 YAML 键值（值里有冒号加空格、或以 & * ! % 开头的要用引号包起来）',
  missingFields: '文件头里要写 name 与 description，都是非空的文字',
  nameTaken: '名字 {name} 与 {other} 的名字或 alias 相同，换一个名字',
} as const;
export type Source = typeof SOURCE;

export const t = defineTexts({
  ns: '@aalis/plugin-skills',
  language: 'zh-CN',
  source: SOURCE,
  locales: { en },
});
