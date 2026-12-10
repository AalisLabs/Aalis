// 本插件自己的原文字典：显示名，取别的会话的配置项与会话附件的保留期配置项，清空连带删除子会话的结果行，取别的会话被拒的原因，
// 删除会话的报错（含没有贡献点服务时），会话附件的服务名、清理类型、清理的结果行、/attachments clean 的说明与回执，与每个会话
// 目录里的说明
import { defineTexts } from '@aalis/schema-i18n';
import en from './locales/en.js';

const SOURCE = {
  displayName: '会话管理',
  // 权限页「范围」里的一行
  scopeLabel: '别的会话的东西',
  scopeRule:
    '取别的会话的聊天记录、记忆、关系图与附件时：本会话所在的那棵会话树（派出的子任务与派出它的会话都在里面）总在范围内；一对一私聊窗口里的只对窗口另一端那个人自己的一轮算范围内，owner 建的会话对谁都不算；群这类多人窗口按「取别的会话的范围」：本会话、同平台或全部',
  scopeWhere: '会话设置里的「取别的会话的范围」（高级）：全局、平台档、平台类型档、场所与本会话都能设，只有 owner 能改',
  takeScopeLabel: '取别的会话的范围',
  takeScopeDescription:
    '从别的会话取东西（读历史、最近消息、向量召回、关系图、文件与媒体）时哪些会话算在范围内。只管本会话去取别的会话，别的会话能不能取本会话看它们自己的这一项。工具取范围内的按范围内门槛，范围外的按普通门槛、不够就请人批；被动注入（最近消息、向量召回、关系图注入）只取范围内的，私聊窗口里的另看「被动取用含私聊」。本会话只有本会话与它派出的子任务；同平台是同一平台的会话（终端客户端经 WebUI 连进来，与 WebUI 同属一个平台）；全部不限。工具取一对一私聊与 owner 建的会话不看这一项，按东西的主人认。填错时按本会话',
  takeScopeSession: '本会话',
  takeScopePlatform: '同平台',
  takeScopeAll: '全部',
  passiveTakePrivateLabel: '被动取用含私聊',
  passiveTakePrivateDescription:
    '被动的取法（最近消息注入、向量被动召回、关系图注入）取不取范围内的私聊窗口（一对一私聊与 owner 建的会话）里的东西：开着时照取，关掉后这三条不取私聊窗口里的，群里的照取。有人要的取法（工具）不受这一项影响。填错时按关',
  childrenDeleted: '已删除 {count, number} 个子会话',
  deleteFailed: '删除会话时 {count, number} 处出错',
  noHoldings: '没有贡献点服务，停不了会话名下在跑的事，这时不删会话',
  holdingsUnstopped: '没有贡献点服务，会话名下在跑的事没能停下',
  attachmentsLabel: '会话附件',
  retentionDaysLabel: '附件保留天数',
  retentionDaysDescription: '会话收发与产生的附件收到超过这么多天就删掉，按清理间隔清；0 为不按天数清',
  maxTotalMBLabel: '附件总量上限（MB）',
  maxTotalMBDescription: '全部会话的附件加起来超过这么多 MB 时，从最早收到的删起，按清理间隔清；0 为不按总量清',
  intervalHoursLabel: '附件清理间隔（小时）',
  intervalHoursDescription: '按保留天数与总量上限清附件：激活时清一次，之后每隔这么多小时一次；1 到 168',
  clearTypeImage: '图片缓存',
  clearTypeAudio: '语音缓存',
  clearTypeVideo: '视频缓存',
  clearTypeFile: '文件缓存',
  kindImage: '图片',
  kindAudio: '语音',
  kindVideo: '视频',
  kindFile: '文件',
  attachmentsCleared: '会话附件里的{kind}已清空（{count, number} 个）',
  attachmentsFailed: '会话附件里的{kind}清空失败：{error}',
  attachmentsCommandDescription: '会话附件的维护',
  cleanDescription:
    '清掉全部会话里收到时间在这几天的附件。日期写 YYYY-MM-DD，按本机时区，两头那天都算在内；还在路上的与没有合规元信息的不删，清完没有附件的会话目录删掉',
  cleanFrom: '起始日期（YYYY-MM-DD），这一天算在内',
  cleanTo: '结束日期（YYYY-MM-DD），这一天算在内',
  cleanUsage:
    '要给出起始与结束两个日期，起始不晚于结束：{prefix}attachments clean <起始日期> <结束日期>。日期写 YYYY-MM-DD，按本机时区，两头那天都算在内',
  cleaned: '已清掉 {from} 到 {to} 收到的会话附件 {count, number} 份，合计 {bytes, size}',
  readme:
    '这个目录是会话「{title}」收发与产生的附件。\n会话 id：{id}\n{hasPlatform, select, yes {平台：{platform}\n} other {}}场所：{place}（{placeKind, select, window {聊天窗口} other {工作区}}）\n\n附件的文件名是「原文件名.内容哈希.扩展名」，旁边同名加 .json 的是它的元信息：原文件名、大小、种类、格式、从哪来、谁发的、收到的时间。会话改名、场所改名时这份说明随之改写。\n',
} as const;
export type Source = typeof SOURCE;

export const t = defineTexts({
  ns: '@aalis/plugin-session-manager',
  language: 'zh-CN',
  source: SOURCE,
  locales: { en },
});
