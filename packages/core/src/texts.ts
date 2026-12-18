// 本包自己的原文字典：经 WebUI 显示的配置文档的报错、落盘失败的说法、插件包没加载上的原因（经包管理的回执显示）、
// 密钥引用的说明，以及写进配置文件的说明。日志取原文
import { defineTexts } from '@aalis/schema-i18n';
import en from './locales/en.js';

const SOURCE = {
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
    '{instance} 引用的密钥不在 {store} 里，或在里面但值是空的：{items, list}；重新填写值，或先在 {store} 里补上这些键',
  dangling:
    '{instance} 引用的密钥不在 {store} 里，或在里面但值是空的：{items, list}；用 parseConfig 读配置的插件会激活失败，重新填写或在 {store} 里补上这些键',
  // 宿主没给密钥存储起称呼时，各句里的 {store} 填它
  secretStore: '密钥存储',
  secretNotRemovable: '密钥 {key} 不在 {store} 里，或还被配置引用着，不能删',
  secretStoreRejected: '{store} 里的内容收不下：{reason}',
  // 插件包没加载上的原因（插件来源的 loadFailure）
  noPluginDefinition: '入口没有默认导出插件定义',
  definitionNameMismatch: '定义的 name 是 "{name}"，与包名不同',
  unusablePackageName:
    '包名不能作插件名：不能带 ":"，不能是 "root"、空白，或 "__proto__" / "constructor" / "prototype"',
  notAdmitted: '宿主的配置同步没放行，原因见日志',
  // 写进配置文件的说明（见 config-notes.ts）
  noteLabeled: '{label}：{description}',
  noteHinted: '{note}（{hints, list}）',
  hintRequired: '必填',
  hintSecret: '填写后移进 {store}',
  hintDefault: '留空用默认值 {value}',
  pluginsLabel: '插件配置',
  pluginsDescription: '每个插件实例一段，段名是实例 id',
  disabledPluginsLabel: '停用的插件',
  disabledPluginsDescription: '列在这里的实例登记但不激活',
  servicePreferencesLabel: '服务偏好',
  servicePreferencesDescription:
    '同一个服务有几家提供时用哪一家，写成「服务名: 提供者 id」（缺省是提供它的实例 id，一个实例提供几个的各有自己的 id）',
  pluginServicePreferencesLabel: '各插件的服务偏好',
  pluginServicePreferencesDescription: '只对一个插件生效的服务偏好：先写这个插件的实例 id，下面写「服务名: 提供者 id」',
  notWritten:
    '已在运行态生效，但未写入配置文件（{error}）；{reconcile, select, reload {修好该文件后会按文件内容重载} other {修好该文件后，重启时以文件内容为准}}',
  writeFailed:
    '已在运行态生效，但写入配置文件失败（{error}）；改动保留在文档里，下次保存成功时一并写入；在那之前该文件被外部修改的，以文件内容为准，这次改动不再写入（已经写进密钥存储的密钥值除外）',
} as const;
export type Source = typeof SOURCE;

export const t = defineTexts({ ns: '@aalis/core', language: 'zh-CN', source: SOURCE, locales: { en } });
