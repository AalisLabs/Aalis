// 本插件自己的原文字典：显示名、配置项，与作品页上会显示的报错
import { defineTexts } from '@aalis/schema-i18n';
import en from './locales/en.js';

const SOURCE = {
  displayName: 'Cloudflare Pages 发布',
  accountIdLabel: 'Cloudflare 账号 ID',
  accountIdDescription: 'Pages 项目所在的账号',
  projectNameLabel: 'Pages 项目名',
  projectNameDescription: '已建好的 Direct Upload 项目，专给作品用：每件作品是它的一个分支',
  labelLabel: '目的地名称',
  labelDescription: '多个 Pages 项目并用时显示的名称',
  apiTokenLabel: 'API 令牌',
  apiTokenDescription:
    '只给这个账号的 Cloudflare Pages 编辑权限。由英文字母、数字与 -._~+/ 组成，末尾可以带 =；首尾的空白会去掉，中间不能有空白',
  apiBaseLabel: 'API 地址',
  apiBaseDescription: '一般不用改；测试时指向本机的替身。末尾不带 /',
  // {step} 是下面几个步骤之一，{reason} 是 Cloudflare 回的原文
  callFailed: 'Cloudflare {step}失败（HTTP {status}）：{reason}',
  stepList: '列部署',
  stepProject: '读项目',
  stepDelete: '删除部署',
  stepStatus: '查部署',
  stepCredential: '取上传凭据',
  stepUpload: '上传文件',
  stepCreate: '建部署',
  badList: 'Cloudflare 部署列表认不出',
  badPageInfo: 'Cloudflare 部署分页信息缺失或不一致',
  badListItem: 'Cloudflare 部署列表里有一项认不出',
  incompleteList: 'Cloudflare 部署分页结果不完整（翻页期间可能有部署被删），稍后再试',
  listEndedEarly: 'Cloudflare 部署分页提前结束',
  badProject: 'Cloudflare 项目信息认不出',
  badCredential: 'Cloudflare 上传凭据认不出',
  badDeployment: 'Cloudflare 新建的部署认不出',
  // {stage} 与 {status} 是 Cloudflare 回的代号
  deployFailed: '部署没成功：停在 {stage} 阶段（{status}）',
  productionBranch: '作品名 {name} 与 Pages 项目的生产分支同名，换一个名字',
  aliased: '作品分支存在其他别名，不能操作',
  deployingNoPublish: '作品部署进行中，暂不能发布',
  deployingNoRemove: '作品部署进行中，暂不能下线',
  changedOrExists: '作品版本已变化或已存在',
  changed: '作品版本已变化',
  changedWhileUploading: '上传期间作品版本已变化',
  changedWhileRemoving: '下线期间作品版本已变化',
  maybePublished: '没收到 Cloudflare 的应答（{error}），这件作品可能已经上线：先看作品列表再决定要不要重发',
  maybeRemoved: '没收到 Cloudflare 的应答（{error}），这件作品可能已经下线：先看作品列表',
} as const;
export type Source = typeof SOURCE;

export const t = defineTexts({
  ns: '@aalis/plugin-publish-cloudflare',
  language: 'zh-CN',
  source: SOURCE,
  locales: { en },
});
