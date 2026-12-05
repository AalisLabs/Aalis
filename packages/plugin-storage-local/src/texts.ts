// 本插件自己的原文字典：显示名、服务标签，存储操作的报错（两用：工具结果取原文给模型，经回滚、删文件等给人看），诊断项
import { defineTexts } from '@aalis/schema-i18n';
import en from './locales/en.js';

const SOURCE = {
  displayName: '本地存储根（命名 + 路径解析）',
  provideLabel: '本地存储',
  badUri: '存储 URI 不合法：{uri}',
  readSecrets: '不能经存储读取宿主的密钥文件（只经宿主读写）',
  writeSecrets: '不能经存储修改宿主的密钥文件（只经宿主读写）',
  writeConfig: '不能经存储修改宿主的主配置（只经宿主修改）',
  containsControl: '目录里有宿主的密钥文件或主配置，不能经存储删除、移动或交出写权限',
  notDirectory: '不是目录',
  notEmpty: '目录不是空的',
  readDirectory: '不能读取目录',
  notRegularFile: '不是普通文件（命名管道、设备等），不读',
  downloadDirectory: '不能下载目录',
  overwriteRoot: '不能覆盖根目录',
  overwriteDirectory: '不能覆盖目录',
  badFileName: '文件名不合法',
  renameRoot: '不能重命名根目录',
  nameExists: '目标名称已存在',
  moveRoot: '不能移动根目录',
  targetRoot: '目标不能是根目录',
  targetExists: '目标已存在',
  rootExists: '根目录已存在，无需创建',
  deleteRoot: '不能删除根目录',
  badPath: '路径不合法',
  otherRoot: 'URI 根 "{root}" 不是存储根 {name}（不能跨根移动）',
  readOnly: '存储根 {name} 只读',
  symlink: '不允许写入符号链接',
  notAbsolute: '本机路径要写绝对路径：{path}',
  localReadRefused: '这个会话此刻不能读 {path}',
  localWriteRefused: '这个会话此刻不能改 {path}',
  noCredential: '开本机文件视图要触及插件签发的凭据',
  parentNotDirectory: '父路径不是目录',
  unknownRoot: '未知存储根：{root}（已注册根：{roots}）',
  rootWritable: '根 {name} ({dir}) 可写',
  rootNotWritable: '根 {name} ({dir}) 不可写',
} as const;
export type Source = typeof SOURCE;

export const t = defineTexts({ ns: '@aalis/plugin-storage-local', language: 'zh-CN', source: SOURCE, locales: { en } });
