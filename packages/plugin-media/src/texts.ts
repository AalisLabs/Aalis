// 本插件自己的原文字典：显示名、工具分组名与概述、配置项（内置的提示词作参数原样放），诊断项「识图」的说明（识别模型的显示名作参数），/clear 的
// 类型显示名与清理描述缓存的回执，识别模型在长度上限处停下时描述与转写末尾的标记，识别进度的几句，看不了图与识图
// 失败时写给主模型的原因（交给模型与日志用原文）
import { defineTexts } from '@aalis/schema-i18n';
import en from './locales/en.js';

const SOURCE = {
  displayName: '多模态媒体识别',
  groupLabel: '图片与语音',
  groupSummary: '看图、转写语音与视频、改写图片的描述',
  recognitionTimeoutMsLabel: '附件识别时限（毫秒）',
  recognitionTimeoutMsDescription:
    '后台识图、语音和视频从开始处理消息起共用时限。前台用同一模型时复用后台识图，另起识图时重新计时。到时停止等待内联图落盘，保留缓存描述，未完成的识别按失败处理。看图工具不受此限。须为正整数，否则实例转为出错',
  visionModeLabel: '看图方式',
  visionModeAuto: '自动：这一轮的主模型登记了看图能力就把原图交给它，否则交给识图模型写描述',
  visionModeMain: '主模型：原图交给这一轮的主模型（动图抽帧为多张静图）；主模型没登记看图能力时看不了',
  visionModeModel: '识图模型：由识图模型写描述，主模型只读描述',
  visionModeOff: '不识别：这个会话的图都不识别（一到时也不识别），只存引用，看图工具也看不了',
  visionModeDescription:
    '这一轮带的图与看图工具看的图交给谁看。能不能看图只看模型服务里登记的看图能力（端点报告或单模型的能力覆盖）。看不了时这一轮照常回话，另写一行告诉她原因与怎么改，日志记一条 error。可以按会话设',
  visionModelLabel: '识图模型',
  visionModelDescription:
    '要她回的那一轮或看图工具要描述时，写描述的模型。只认模型服务里登记了看图能力的模型；没选、模型不在或没登记看图能力时，要描述的图看不了，识别失败也不换别的模型。可以按会话设',
  visionModelUnset: '没选（回话时要描述的图看不了）',
  backgroundVisionModelLabel: '后台识图模型',
  backgroundVisionModelDescription:
    '没让她回的消息里的图一到就识别、她发出的图补描述、转发里的图与视频的画面用的模型。留空跟随识图模型。用不了时这些图只存引用，日志记一条告警。可以按会话设',
  backgroundVisionModelUnset: '跟随识图模型',
  visionLabel: '图像识别',
  recognizeOnArrivalLabel: '生成图片描述',
  recognizeOnArrivalDescription:
    '图片描述的总开关，视频的画面不归它管。开启时图一到就识别（后台识图关着时只识别要她回的那一轮要描述的图），描述写进历史，可被记忆检索到；关闭时不生成描述：图只存引用，主模型能看图时照样把原图交给它，看图方式要识图模型时她只看到引用、需要时用看图工具看。',
  backgroundLabel: '后台识图',
  backgroundDescription:
    '开启时没让她回的消息里的图也一到就用后台识图模型识别，描述进历史；关闭时只识别要她回的那一轮要描述的图，别的图只存引用。',
  visionMaxTokensLabel: '描述最大 token',
  visionMaxTokensDescription:
    '不填时用模型自己的输出上限：会思考的模型把思考也算在上限里，另设的小上限会被思考用光、描述为空。填了按填的发，模型因上限停下时在描述末尾标出。须为正整数，否则实例转为出错',
  visionPromptLabel: '单图描述 prompt',
  visionPromptDescription:
    '填写后替换 auto 与 casual 档的描述 prompt，detailed 与 professional 档仍用内置模板。留空时用内置 prompt。\n内置简洁模板供参考：{prompt}',
  batchPromptLabel: '多图批量描述 prompt',
  batchPromptDescription:
    '合并描述图组或多帧视频时使用。留空时先用单图提示词，再用内置多图模板。动图另用动图提示词。\n默认：{prompt}',
  audioLabel: '音频识别',
  modeLabel: '模式',
  audioEnabled: '启用（转写后注入上下文）',
  audioPassthrough: '直通（保留音频，跳过自动转写，可按需转写）',
  disabled: '停用',
  audioPreferLabel: '处理后端',
  audioPreferAuto: '自动（按优先级）',
  audioPreferDescription:
    'Whisper/ASR 与「能识别音频的模型」合在一个下拉里选；留空=按优先级自动。可选项随已装后端变化。',
  audioLanguageLabel: '默认语种 (ISO 639-1)',
  audioLanguageDescription: '语音识别服务接收语种参数，能识别音频的模型把语种用作提示。',
  audioMaxTokensLabel: '最大输出 token',
  audioMaxTokensDescription:
    '只对能识别音频的模型生效。不填时用模型自己的输出上限：思考与正文共用上限，另设的小上限会被思考用光、转写为空。填了按填的发，因上限停下时在转写末尾标出；须为正整数，否则实例转为出错。',
  audioPromptLabel: '自定义 prompt',
  audioPromptDescription: '只对能识别音频的模型生效。留空使用内置全能描述 prompt。\n默认：{prompt}',
  videoLabel: '视频识别',
  videoFramesAsr: '关键帧 + 音轨转写',
  videoFramesOnly: '仅关键帧',
  maxFramesLabel: '最大关键帧数',
  framesHintLabel: '抽帧描述提示语',
  framesHintDescription:
    '抽帧后拼帧交给能看图的模型时的提示语。留空使用默认：「以下为同一视频的关键帧，按时间顺序排列。」',
  animatedPromptLabel: '动图描述 prompt',
  animatedPromptDescription: '到达识别和按需识图抽出动图帧时使用。留空时用内置多图模板。',
  framePrefixLabel: '画面描述前缀',
  framePrefixDescription: '拼到抽帧综合描述前的标记，例如「[画面] …」。',
  audioTrackPrefixLabel: '音轨转写前缀',
  audioTrackPrefixDescription: '拼到视频音轨转写前的标记，例如「[音轨] …」。',
  animatedImageLabel: '动图 / GIF',
  animatedMaxFramesDescription: '动图（GIF、动态 WebP 等）最多抽几帧，与视频的帧数上限分开设。调高会增加识图开销。',
  contextHistoryLabel: '多模态上下文注入',
  contextHistoryEnabledLabel: '允许媒体识别读取聊天上下文',
  contextHistoryEnabledDescription:
    '开启后，识别图片、音频与视频时把近期聊天记录一并交给模型，让它联系上下文识别。对 Whisper 类语音识别后端无效。',
  contextHistoryMaxMessagesLabel: '上下文最大消息条数',
  visionUnavailable: '识图模型用不了：图片照样存下，要识图模型描述的那一轮看不到内容',
  backgroundVisionUnavailable: '后台识图模型用不了：没让她回的消息里的图不生成描述',
  visionOff: '这个会话的看图方式设成了「不识别」，要看图到会话设置或「多模态媒体识别」的配置里改「看图方式」',
  mainModelBlind:
    '看图方式是「主模型」，但这一轮的主模型没有登记看图能力：它能看图的话，在提供它的插件的「单模型能力覆盖」里把它的能力写全、带上 vision；不能、或那里没有这一栏，就把「看图方式」改成「自动」或「识图模型」',
  visionModelUnsetReason: '没选{field}：到「多模态媒体识别」的配置或会话设置里选一个模型服务里登记了看图能力的模型',
  visionModelAbsent: '{field} {model} 不在：到「多模态媒体识别」的配置或会话设置里改选，或在模型服务里加回它',
  visionModelBlind:
    '{field} {model} 没有登记看图能力：它能看图的话，在提供它的插件的「单模型能力覆盖」里把它的能力写全、带上 vision；不能、或那里没有这一栏，就改选别的模型',
  unviewableNote: '[附了 {count, number} 张图，看不了：{reason}]',
  deliveredNote: '[{count, number} 张图已随这条消息交给你，不用再调 analyze_image 看]',
  undeliverableNote: '[{count, number} 张图交不出：{reasons}。不用自己去找原文件或转码，照实告诉用户就行]',
  undeliverableDescribedNote:
    '[{count, number} 张图交不出：{reasons}。不用自己去找原文件或转码，下面有文字描述的按描述回，没有的照实告诉用户]',
  unrecognizedBecause: '获取或识别失败（{reason}），内容未知',
  snapshotUnreadable: '内存中已删除 {count, number} 条，但本次运行未能读取描述快照，磁盘上的快照未改写，重启后会恢复',
  visionReady: '识图可用，识图模型：{model}',
  clearTypeImage: '图片缓存',
  clearTypeAudio: '语音缓存',
  clearTypeVideo: '视频缓存',
  kindImage: '图片描述',
  kindAudio: '语音转写',
  kindVideo: '视频描述',
  descriptionsClearedAll: '所有{kind}缓存已清空（{count, number} 条）',
  descriptionsClearedSession: '当前会话{kind}缓存已清空（{count, number} 条）',
  descriptionsFailed: '{kind}缓存清空失败：{error}',
  cutOff: '{text}（已在长度上限处截断）',
  filteredOff: '{text}（已被服务商的内容审查截断）',
  recognizingImage: '正在识图',
  recognizedImage: '识图完成',
  recognizing: '正在识别附件',
  recognized: '附件识别完成',
  unrecognized: '有附件没识别出来',
  processorLabel: '{label} ({cap})',
  asrLabel: 'Whisper/ASR：{label}',
} as const;
export type Source = typeof SOURCE;

export const t = defineTexts({ ns: '@aalis/plugin-media', language: 'zh-CN', source: SOURCE, locales: { en } });
