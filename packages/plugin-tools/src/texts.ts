// 本插件自己的原文字典：显示名与后台任务的配置项，宿主写的后台任务中断原因与结束通知给人看的那句，按会话字段「工具分组」的
// 称呼、说明、没设时的含义与此刻实际在用的值的称呼，「单个工具的开关」的称呼、说明与取值不对时的原因，登记没生效与同名工具的
// 「需要处理」，两张工具页的文字、状态、动作回执与报错
import { defineTexts } from '@aalis/schema-i18n';
import en from './locales/en.js';

const SOURCE = {
  displayName: '工具注册表',
  backgroundLabel: '后台任务',
  maxWaitSecondsLabel: '前台最多等待（秒）',
  maxWaitSecondsDescription:
    '可转后台的工具调用在前台最多等多少秒，模型给的 waitSeconds 超过它按它算；到时还没结束就转到后台',
  maxPerSessionLabel: '每个会话同时在跑的上限',
  maxPerSessionDescription: '同一会话里同时在运行的可转后台工具调用上限，前台与后台一起数；满了时新的调用直接被拒绝。',
  restarted: '应用重启时还在跑',
  closed: '应用停止或工具注册表停用时还在跑',
  withdrawn: '工具 {name} 已撤回登记',
  noticeCompleted: '后台任务 {id}（{tool}）已完成，用时 {ms, duration}',
  noticeFailedExit: '后台任务 {id}（{tool}）失败：退出码 {code}，用时 {ms, duration}',
  noticeFailed: '后台任务 {id}（{tool}）失败，用时 {ms, duration}',
  groupsLabel: '工具分组',
  groupsDescription: '这个会话能用的工具分组，* 为全部；不属于任何分组的工具总是给',
  groupsUnset: '在本机（WebUI、终端）建的会话：全部分组；别的会话：不开',
  groupsAll: '全部分组',
  groupsNone: '不开',
  switchesLabel: '单个工具的开关',
  switchesDescription:
    '越过工具分组开或关一个工具：键写工具名（管所有叫这个名字的工具）或名字加 hash（只管那一个），值写 on 或 off；两种都写了时名字加 hash 的为准',
  switchesInvalid: '值只能是 on 或 off',
  reservedParamTitle: '工具 {name} 没有登记上',
  reservedParamDetail:
    '{plugin} 登记的工具 {name} 的参数表里有保留参数 {param}，它是执行器写审批原因用的。改掉这个参数名再重新启用 {plugin}',
  shadowedTitle: '工具 {name} 重名',
  shadowedDetail:
    '{plugin} 登记的工具 {name}{place, select, none {} other {（只在 {place} 的会话里）}}与 {winner} 登记的同名、排在它后面，给模型的名字是 {exposed}。改掉其中一个的名字，或停用其中一个',
  tools: '工具',
  noTools: '还没有工具',
  name: '名称',
  alias: '只指它的写法',
  description: '说明',
  source: '来源',
  place: '场所',
  yieldsTo: '让位给',
  groups: '分组',
  location: '位置',
  command: '命令',
  params: '参数',
  delete: '删除',
  deleteConfirm: '删除这个工具的整个文件夹（含脚本）？',
  promote: '提升到全局',
  toolMissing: '工具 {name} 不存在',
  readOnly: '工具 {name} 来自 {source}，只读',
  notPromotable: '工具 {name} 不能提升：只有来自项目文件夹的工具能提升到全局',
  deleted: '已删除工具 {name}',
  deleteFailed: '删除工具文件夹失败 {path}: {error}',
  promoted: '已把工具 {name} 提升到全局',
  promoteFailed: '提升工具 {name} 失败: {error}',
  status: '状态',
  summary: '概述',
  stateOn: '开',
  stateOff: '关',
  stateSome: '部分开着',
  toolSwitched: '{on, select, on {开 · 单独开} other {关 · 单独关}}{byName, select, yes {（按名字）} other {}}',
  toolGrouped: '{on, select, on {开 · 分组开着} other {关 · 分组没开}}',
  toolUngrouped: '开 · 不属于分组',
  turnOn: '开',
  turnOff: '关',
  clearSwitch: '清除单独设置',
  inherit: '恢复继承',
  resetDefault: '恢复默认',
  inheritDescription: '清掉这一层写的工具分组与单个工具的开关',
  noLayer: '这个会话没有这一层：子会话只有本会话一层，按 id 留下的空记录与还没有场所记录的会话没有场所层',
  noPlaceLayer: '这一层没有可列的：子会话只有本会话一层，按 id 留下的空记录与还没有场所记录的会话没有场所层',
  childOnly: '这一层没有可列的：子会话只有本会话一层',
  groupNoBase: '分组 {group} 不能单独开关：这一层与上面都没写工具分组时先在「全部分组」选开或关',
} as const;
export type Source = typeof SOURCE;

export const t = defineTexts({ ns: '@aalis/plugin-tools', language: 'zh-CN', source: SOURCE, locales: { en } });
