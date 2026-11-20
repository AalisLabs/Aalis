// 本插件自己的原文字典：显示名、目录不能用的原因、/dir 一组的说明与回话
import { defineTexts } from '@aalis/schema-i18n';
import en from './locales/en.js';

const SOURCE = {
  displayName: '触及',
  // 目录不能用的原因
  dirForm: '只收绝对路径或 ~ 开头的写法：{path}',
  dirMissing: '目录不存在或读不到：{path}',
  dirNotDir: '不是目录：{path}',
  dirTooBroad: '不能是用户主目录本身或根目录：{path}',
  dirProtected: '{path} 在受保护的范围里（密钥、凭据、浏览器资料、Aalis 的数据目录与运行中的代码）',
  dirHoldsProtected: '{path} 里面有受保护的条目（{inner}），范围太大',
  dirOverlaps: '{path} 与这里的主目录、已有的附加目录或会话的 worktree 重叠（{other}）',
  // 指令
  dirDescription: '看与增删附加目录。看与改的是当前会话所在的工作区或聊天窗口那一份，那里的会话共用',
  dirStatusDescription: '列出主目录与附加目录。看的是当前会话所在的工作区或聊天窗口',
  dirAddDescription: '给当前会话所在的工作区或聊天窗口加一个附加目录。那里的会话共用这一份',
  dirRmDescription:
    '从当前会话所在的工作区或聊天窗口去掉一个附加目录。那里的会话共用这一份，都不再有它；目录照 /dir status 列出的写法写',
  dirArgument: '目录：绝对路径，或 ~ 开头的写法。是一个词，名字里带空白时整个加引号',
  dirsListed: '主目录：{home}\n附加目录：\n{extra, lines}',
  dirsListedNone: '主目录：{home}\n附加目录：无',
  dirAdded: '已添加附加目录 {path}',
  dirRemoved: '已移除附加目录 {path}',
  dirNotListed: '附加目录里没有 {path}',
  dirNoRoot: '这个会话找不到根会话（父会话链断了），附加目录记不上',
} as const;
export type Source = typeof SOURCE;

export const t = defineTexts({ ns: '@aalis/plugin-reach', language: 'zh-CN', source: SOURCE, locales: { en } });
