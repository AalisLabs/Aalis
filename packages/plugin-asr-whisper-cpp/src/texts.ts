// 本插件自己的原文字典：显示名与配置项
import { defineTexts } from '@aalis/schema-i18n';
import en from './locales/en.js';

const SOURCE = {
  displayName: 'Whisper.cpp 本地转写',
  binaryPathLabel: 'whisper-cli 路径',
  binaryPathDescription: '绝对路径，或 PATH 里能找到的命令名。',
  modelPathLabel: '模型文件路径 (.bin)',
  modelPathDescription: 'GGML 模型文件（.bin）的绝对路径。',
  languageLabel: '默认语种',
  threadsLabel: '线程数',
  timeoutMsLabel: '子进程超时 (ms)',
  timeoutMsDescription:
    '转码与识别子进程的最长运行时间，超时即结束，默认 10 分钟。设 0 不限时，卡死的子进程会让整轮对话一直阻塞。',
  convertTimedOut:
    '音频转码超过 {seconds} 秒没做完，已停下。它分到「子进程超时」（timeoutMs）的一半，要更久就把这一项调大',
  transcribeTimedOut:
    '语音识别超过 {seconds} 秒没做完，已停下。语音长、模型大时要更久，把「子进程超时」（timeoutMs）调大',
} as const;
export type Source = typeof SOURCE;

export const t = defineTexts({
  ns: '@aalis/plugin-asr-whisper-cpp',
  language: 'zh-CN',
  source: SOURCE,
  locales: { en },
});
