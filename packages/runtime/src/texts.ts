// 本包自己的原文字典：经 WebUI 显示的拒写说明、配置文档的报错、插件包没加载上的原因（经包管理的回执显示）、写进配置文件的
// 说明，以及文件称呼与 YAML 报错位置。
// 后两样也用在日志（取原文）与启动时打到终端的报错（取英文），三处共用一份。其余插件加载之前与插件体系之外打到终端的话
// 不进字典，直接写英文
import { defineTexts } from '@aalis/schema-i18n';
import en from './locales/en.js';

const SOURCE = {
  configFile: '配置文件',
  secretsFile: '密钥文件',
  yamlSyntax: '语法错误',
  yamlPosition: '{code}（第 {line} 行第 {col} 列）',
  saveRefused: '{file}有尚未生效的外部修改，为免覆盖已拒绝本次保存（{path}）',
  unsafePluginId: '插件 id 不合法：{id}',
  notMapping: '插件 {instance} 的配置须为映射，不能是 null、数组或标量',
  sectionNotMapping: '配置文档里的 {at} 不是映射（得到 {kind}）',
  sectionNotList: '配置文档里的 {at} 不是列表（得到 {kind}）',
  entryNotString: '配置文档里的 {at} 不是字符串（得到 {kind}）',
  noDefinition: '插件 {instance} 不存在，也没有可用来新建它的同模块定义（模块须已登记且声明 reusable）',
  plainSecret:
    'setPluginConfig 只收文档形态：{instance} 的 {paths, list} 是密钥字段，不能写原值；改配置请用 applyPluginConfig',
  secretAt: '{path}（键 {key}）',
  danglingRejected:
    '{instance} 引用的密钥不在 secrets.yaml 里：{items, list}；重新填写值，或先在 secrets.yaml 里补上这些键',
  dangling:
    '{instance} 引用的密钥不在 secrets.yaml 里：{items, list}；用 parseConfig 读配置的插件会激活失败，重新填写或在 secrets.yaml 里补上这些键',
  secretNotRemovable: '密钥 {key} 不在密钥存储里，或还被配置引用着，不能删',
  // 插件包没加载上的原因（插件来源的 loadFailure）
  noPluginDefinition: '入口没有默认导出插件定义',
  definitionNameMismatch: '定义的 name 是 "{name}"，与包名不同',
  unusablePackageName:
    '包名不能作插件名：不能带 ":"，不能是 "root"、空白，或 "__proto__" / "constructor" / "prototype"',
  // 写进配置文件的说明（见 config-notes.ts）
  configHeader: '两行配置之间的整行注释由系统按各项的说明生成，写盘时会改写；要留话请写在行尾（键: 值  # 留言）',
  noteLabeled: '{label}：{description}',
  noteHinted: '{note}（{hints, list}）',
  hintRequired: '必填',
  hintSecret: '填写后移进 secrets.yaml',
  hintDefault: '留空用默认值 {value}',
  pluginsLabel: '插件配置',
  pluginsDescription: '每个插件实例一段，段名是实例 id',
  disabledPluginsLabel: '停用的插件',
  disabledPluginsDescription: '列在这里的实例登记但不激活',
  servicePreferencesLabel: '服务偏好',
  servicePreferencesDescription: '同一个服务有几家提供时用哪一家，写成「服务名: 实例 id」',
  pluginServicePreferencesLabel: '各插件的服务偏好',
  pluginServicePreferencesDescription: '只对一个插件生效的服务偏好：先写这个插件的实例 id，下面写「服务名: 实例 id」',
} as const;
export type Source = typeof SOURCE;

export const t = defineTexts({ ns: '@aalis/runtime', language: 'zh-CN', source: SOURCE, locales: { en } });
