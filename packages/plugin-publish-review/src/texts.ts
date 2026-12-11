// 本插件自己的原文字典：显示名与配置项、工具分组，「作品管理」页，「从浏览器发布」页（含它的前端 webui/ 经 frame.t 取的字）。
// 工具说明、审批卡与报错不进字典
import { defineTexts } from '@aalis/schema-i18n';
import en from './locales/en.js';

const SOURCE = {
  displayName: '发布审核',
  scopedGrantsLabel: '限定发布授权',
  scopedGrantsDescription:
    '由 owner 配置的 JSON 数组：sessionId、platform、userId、path、destinationId、identity、name、可选 allowUpdate；path 必须是真实绝对目录。',
  groupLabel: '作品发布',
  groupSummary: '查看、发布或下线作品；发布默认由 owner 审批',
  // 作品管理页
  worksTitle: '作品管理',
  unpublishLabel: '下线',
  unpublishConfirm:
    '这会删掉所选作品在目的地上的全部部署，网址随之打不开，删了不能恢复。请核对作品、目的地与当前版本。',
  unpublished: '{name} 已下线，{url} 不再提供',
  publishHelpLabel: '新建与更新',
  publishHelp:
    '打开本插件的“从浏览器发布”页面，选择目的地、作品名和本机静态网页文件夹。页面会列出文件与当前版本，确认后新建或更新。',
  destinationsLabel: '部署目的地',
  destinationsEmpty: '没有可用的目的地',
  destination: '目的地',
  managedColumn: '管理能力',
  selectedColumn: '当前偏好',
  manageable: '可管理',
  publishOnly: '仅发布',
  selected: '已选中',
  worksLabel: '已发布作品',
  worksEmpty: '没有可管理的作品',
  work: '作品',
  version: '版本',
  updatedAt: '更新时间',
  url: '网址',
  destinationId: '目的地 ID',
  destinationIdentity: '目的地身份',
  currentVersion: '当前版本',
  unknown: '未知',
  readFailed: '读取失败：{reason}',
  // 从浏览器发布页
  uploadTitle: '从浏览器发布',
  workName: '作品名',
  uploadId: '上传 ID',
  filePath: '文件路径',
  offset: '字节位置',
  chunk: '文件分片',
  beginLabel: '准备上传',
  appendLabel: '传送文件',
  emptyLabel: '空文件',
  cancelLabel: '取消上传',
  publishLabel: '确认发布',
  publishConfirm:
    '即将公开这些浏览器选取的文件；同名作品将按显示的版本更新。请核对页面上的目的地、作品名、版本和文件清单。',
  published: '已发布 {name}：{url}',
  // 从浏览器发布页的前端
  uploadHeading: '从浏览器发布作品',
  uploadIntro: '选择浏览器可访问的静态网页文件夹。发布前请核对目的地、作品名、版本和文件清单。',
  chooseFolder: '选择目录',
  confirmPublish: '确认并发布',
  cancel: '取消',
  modeUpdate: '更新：当前版本 {version}；网址 {url}',
  modeCreate: '新建：此目的地尚无同名作品',
  modeIncomplete: '请选择目的地并填写合规作品名',
  unsupportedFiles: '不支持的文件：{files, list}',
  duplicateFiles: '存在重复文件名',
  missingIndex: '根目录缺少 index.html',
  tooManyFiles: '文件数超过 {max, number}',
  tooLarge: '文件总量超过 {max, number} MB',
  summary: '{count, number} 个文件，{size} MB。{problem}',
  cancelling: '正在取消…',
  cancelled: '已取消',
  targetChanged: '目的地或版本已变化，请重新核对',
  beginFailed: '无法开始上传',
  sent: '已传送 {done, number}/{total, number} 个文件',
  publishDone: '发布完成',
} as const;
export type Source = typeof SOURCE;

export const t = defineTexts({
  ns: '@aalis/plugin-publish-review',
  language: 'zh-CN',
  source: SOURCE,
  locales: { en },
});
