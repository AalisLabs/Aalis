// 看图与转写共用附件判据和本机读判定。更新图片描述只改调用所在会话的历史。

import { Buffer } from 'node:buffer';
import { addAbortSignal } from 'node:stream';
import type { Events } from '@aalis/api-events';
import { attachmentRef, attachmentScopeOf, type DescribeImageOptions } from '@aalis/api-media';
import { type MemoryService, replaceLiteral } from '@aalis/api-memory';
import type { ReachService } from '@aalis/api-reach';
import type { SessionManagerService } from '@aalis/api-session-manager';
import {
  type BoundStorage,
  isStorageNotFound,
  isStorageUri,
  isWebUrl,
  type LocalFiles,
  localCall,
  readLocalFileWithin,
} from '@aalis/api-storage';
import { type BoundTools, type ToolCallContext, wrapUntrustedContent } from '@aalis/api-tools';
import type { ServiceSelection } from '@aalis/core';
import { toSource } from '@aalis/schema-i18n';
import { AttachmentRefKind, buildAttachmentRefMatcher, formatAttachmentRef, type Message } from '@aalis/schema-message';
import { detectMediaFormat, FILE_HEAD_BYTES, MEDIA_FORMATS } from '@aalis/util-file-signature';
import { extractAudioTrack, materializeBytes, readSourceBytes } from './ffmpeg.js';
import { DOWNLOAD_LIMIT } from './safe-fetch.js';
import type { MediaServiceImpl } from './service.js';
import { t } from './texts.js';

const MEDIA_TOOL_OPTIONS = {
  background: {},
  policy: { level: 'owner', inScope: 0, confirm: false },
  touches: ['session:read', 'local:read'],
  parallel: true,
} as const;

type MediaRead = { field: 'image' } | { field: 'audio'; signal: AbortSignal };
const MIB = 1024 * 1024;
const MAX_TRANSCRIBE_BYTES = 100 * MIB;
const TRANSCRIBE_LIMIT = `${MAX_TRANSCRIBE_BYTES / MIB} MiB`;
/** 判媒体归属与回写图片描述回看的历史条数 */
const HISTORY_LIMIT = 200;

function toolError(err: unknown): string {
  return JSON.stringify({ error: err instanceof Error ? err.message : String(err) });
}

/** 媒体来源：历史里的附件占位符取出其中的引用，其余取原文，都去掉首尾空白 */
function mediaRefOf(input: string): string {
  const refMatch = input.match(/\|\s*ref:([^\]\n]+)\]/);
  return (refMatch ? refMatch[1] : input).trim();
}

function dataUrl(bytes: Uint8Array, mime: string): string {
  return `data:${mime};base64,${Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')}`;
}

function normalizeImageRef(input: string): string {
  return input.trim().replace(/^ref:/, '');
}

/** 在历史消息中找到所有 [图片(: ...)? | ref:xxx] 占位符。 */
function findImageDescriptionTokens(messages: Message[], imageRef: string): string[] {
  const tokenPattern = buildAttachmentRefMatcher(AttachmentRefKind.Image, normalizeImageRef(imageRef));
  const tokens = new Set<string>();
  for (const message of messages) {
    const content = message.content ?? '';
    for (const match of content.matchAll(tokenPattern)) tokens.add(match[0]);
  }
  return [...tokens];
}

/**
 * 工具登记用到的能力：登记门面 tools；update_image_description 回写历史的 memory 与发改写通知的 events；判媒体归属的
 * 会话管理（本插件必需它）与记忆（缺席时历史为空）；读附件的存储（本插件必需它）；本机文件的触及（缺席时用不了 path）
 */
interface ToolsCaps {
  tools: ServiceSelection<BoundTools>;
  memory: ServiceSelection<MemoryService>;
  events: ServiceSelection<Events>;
  sessionManager: ServiceSelection<SessionManagerService>;
  storage: ServiceSelection<BoundStorage>;
  reach: ServiceSelection<ReachService>;
}

export function registerMediaTools(caps: ToolsCaps, svc: MediaServiceImpl): void {
  const { tools, sessionManager } = caps;
  tools.use.registerGroup({
    name: 'media',
    label: t('groupLabel'),
    summary: t('groupSummary'),
    description: '查看图片与动图、转写语音与音视频、改写会话里图片的描述',
    byDefault: true,
  });

  /** 附件判据要的服务：每次判时按一次调用交给 attachmentScopeOf */
  const scopeServices = {
    sessionManager,
    history: async (sessionId: string) =>
      caps.memory.present ? caps.memory.use.getFullHistory(sessionId, HISTORY_LIMIT) : [],
  };

  /** 转写先查大小，按流再限一次，防止量完后文件又变大。看图按原图或描述各自的规则处理。 */
  async function readFile(files: LocalFiles | BoundStorage, path: string, request: MediaRead): Promise<Uint8Array> {
    if (request.field === 'image') return (await files.readFile(path)) as Uint8Array;
    const { signal } = request;
    signal.throwIfAborted();
    const { size } = await files.stat(path);
    signal.throwIfAborted();
    const createReadStream = async (target: string) => {
      const opened = await files.createReadStream(target);
      return addAbortSignal(signal, 'stream' in opened ? opened.stream : opened);
    };
    const bytes =
      size > MAX_TRANSCRIBE_BYTES ? size : await readLocalFileWithin({ createReadStream }, path, MAX_TRANSCRIBE_BYTES);
    if (typeof bytes === 'number') {
      throw new Error(`文件太大（至少 ${bytes} 字节），转写上限为 ${TRANSCRIBE_LIMIT}，请先抽出音轨或切短`);
    }
    return bytes;
  }

  /** path 优先。网址与内联数据也先交空判定，保留原文供识图模型按原来源查缓存。 */
  async function sourceOf(
    args: Record<string, unknown>,
    callCtx: ToolCallContext,
    request: MediaRead,
  ): Promise<{ source: Uint8Array | string; uri?: string }> {
    const path = args.path as string | undefined;
    if (path) {
      const local = await localCall({ reach: caps.reach.use, storage: caps.storage.use }, callCtx);
      const target = local.credential.at(path);
      const files = await local.open([{ effect: 'read', path: target }]);
      return { source: await readFile(files, target, request) };
    }
    const { field } = request;
    const input = args[field] as string | undefined;
    if (!input) throw new Error(`必须提供 ${field} 或 path`);
    const ref = mediaRefOf(input);
    const direct = isWebUrl(ref) || (ref.startsWith('data:') && !isStorageUri(ref));
    const uri = direct ? undefined : attachmentRef(ref);
    if (!direct && !uri) throw new Error(`${field} 要写会话里的附件引用或网址；本机文件用 path`);
    const take = uri ? await attachmentScopeOf(callCtx, scopeServices)(uri) : [];
    if (!take) {
      const subject = field === 'image' ? '这张图' : '这个附件';
      throw new Error(
        `${subject}不在这一轮能看的范围里：只认会话里的附件引用（工具结果或历史里的 ref），认不出是哪个会话的也不能看；本机文件用 path`,
      );
    }
    const verdict = await callCtx.approveFor(take);
    if (!verdict.ok) throw new Error(toSource(verdict.reason));
    if (!uri) return { source: ref };
    try {
      return { source: await readFile(caps.storage.use, uri, request), uri };
    } catch (err) {
      if (!isStorageNotFound(err)) throw err;
      throw new Error(`找不到 ${uri}`);
    }
  }

  async function mediaBytes(source: Uint8Array | string, signal?: AbortSignal) {
    const bytes = typeof source === 'string' ? await readSourceBytes(source, signal) : source;
    const format = bytes && detectMediaFormat(bytes.subarray(0, FILE_HEAD_BYTES));
    return { bytes, format };
  }

  async function imageOf(source: Uint8Array | string, signal: AbortSignal | undefined, inline: boolean) {
    if (!inline && typeof source === 'string') return source;
    const { bytes, format } = await mediaBytes(source, signal);
    if (!bytes || format?.kind !== 'image') {
      throw new Error(
        typeof source === 'string' && isWebUrl(source)
          ? '图片无法下载，或目标不是图片'
          : '目标不是图片（文件内容不是受支持的图片格式）',
      );
    }
    return dataUrl(bytes, format.mime);
  }

  tools.use.register({
    definition: {
      type: 'function',
      function: {
        name: 'analyze_image',
        description:
          '查看一张图片或动图的内容：image 写会话里的附件引用（工具结果里的 ref、历史消息里的 `[图片 | ref:…]`）或网络 URL，' +
          '本机文件用 path。会话里的图能看本会话收到或产生的；别的会话的按这个会话能读到的会话与这一轮的人判。\n' +
          '按这个会话的看图方式交付：或把图片直接随结果交给你查看（此时 prompt/detail_level 不生效；若你看不到图片，请如实说明），' +
          '或返回识图模型的文字描述；看不了时返回原因。\n' +
          '支持自定义提示词，例如：「提取图中所有文字」「描述 UI 布局」「找到按钮位置」等。\n' +
          '\n' +
          '**关于 detail_level（详略级别）**：\n' +
          '- `auto`（默认）：模型看图自判类型并按类型给相应详略（单次推理自路由）\n' +
          '- `casual`：简洁日常描述（200 字以内、识别梗/游戏标志），适合聊天截图、表情包、生活照\n' +
          '- `detailed`：详细 OCR 描述（不限字数、逐项列出、含 LaTeX 公式），**强烈建议代码截图/表格/PPT/含密集文字的图片显式传 detailed**\n' +
          '- `professional`：学科题目严格识别（逐题列题号、强 LaTeX、几何坐标验证），适合数学/物理/化学试卷与习题\n' +
          '\n' +
          '**关于 prompt（自定义提示词）**：\n' +
          '对数学/代码/文档/表格类图片，建议你的 prompt 明确写「请逐题列出每道题与所有选项」「请用 LaTeX 抄录所有公式」' +
          '「请逐行抄录代码并保留缩进」「请把表格按 Markdown 格式列出」等具体要求，避免笼统的「分析这张图」。',
        parameters: {
          type: 'object',
          properties: {
            image: {
              type: 'string',
              description: '图片来源：会话里的附件引用（工具结果里的 ref、历史里的 `[图片 | ref:…]`）或网络 URL。',
            },
            path: { type: 'string', description: '本机的图片文件：绝对路径，或相对当前目录的路径。' },
            prompt: { type: 'string', description: '分析提示词（可选）。数学/代码/表格类务必写明具体要求。' },
            task: { type: 'string', description: '本次分析需求（可选）。' },
            context: { type: 'string', description: '补充上下文（可选）。' },
            detail_level: {
              type: 'string',
              enum: ['auto', 'casual', 'detailed', 'professional'],
              description:
                '详略级别。默认 auto（模型自判）；代码/表格/PPT/含密集文字的图显式传 detailed，' +
                '数学/物理/化学题目显式传 professional 以获得严格 LaTeX 与几何识别。',
            },
          },
          required: [],
        },
      },
    },
    ...MEDIA_TOOL_OPTIONS,
    groups: ['media'],
    handler: async (args, callCtx) => {
      try {
        const { prompt: customPrompt, task, context: extraContext } = args;
        const hint = [
          task ? `用户需求：${task}` : '',
          customPrompt ? `分析提示词：${customPrompt}` : '',
          extraContext ? `补充上下文：${extraContext}` : '',
        ]
          .filter(Boolean)
          .join('\n');

        // 按这个会话的看图方式（主模型能不能看图是这次调用的 acceptsImages，agent 按模型登记的能力填；只读 content 的
        // mcp-server / 工作流不给，按看不了算）：交原图时图片随工具结果交出（规范化 + 动图抽帧与当轮附件同一出口），不经识图
        // 模型；交描述时由识图模型出文字；看不了时回原因，不读图
        const route = svc.route(callCtx.sessionId, callCtx.platform, callCtx.acceptsImages === true);
        if (typeof route === 'object') return JSON.stringify({ error: toSource(route.reason) });

        const { source, uri } = await sourceOf(args, callCtx, { field: 'image' });
        const imageUrl = await imageOf(source, callCtx.signal, route === 'images');

        if (route === 'images') {
          const { images, failures } = await svc.transformModelImages([imageUrl], callCtx.signal);
          if (images.length === 0) {
            return JSON.stringify({ error: `图片交不出：${failures.map(failure => failure.reason).join('；')}` });
          }
          // 文字会写进历史，内联图片只随本轮的 images 交出。
          const result =
            typeof source === 'string' && !isWebUrl(source)
              ? { ok: true, image: '直接给出的图片' }
              : {
                  ok: true,
                  ...(args.path ? { path: args.path } : { image: args.image }),
                  note: '图片已在本回合直接呈现给你；历史中不保留图片本身，需要时按原来的来源重新查看',
                };
          return { content: JSON.stringify(result), images };
        }

        const desc = await svc.describeImage(
          imageUrl,
          {
            hint,
            detailLevel: args.detail_level as DescribeImageOptions['detailLevel'],
            sessionId: callCtx.sessionId,
            signal: callCtx.signal,
          },
          uri,
        );
        // 描述是识别模型从外来的图里读出的：图里的字可能是冲着模型写的指令，与抓取的网页一样标成外部数据。识图模型用不了、
        // 识别出错时 describeImage 抛出原因，交回给模型
        return JSON.stringify(
          desc ? { description: wrapUntrustedContent(desc, '图片识别结果') } : { error: '识图模型没有返回内容' },
        );
      } catch (err) {
        return toolError(err);
      }
    },
  });

  tools.use.register({
    definition: {
      type: 'function',
      function: {
        name: 'transcribe_audio',
        description:
          '语音转文字：转写语音、音乐、录音或视频的音轨，音频文件和视频文件都能用。转出的文字可能有错。\n' +
          'audio 写会话里的附件引用（工具结果、文件清单里的 ref，或历史里的 `[音频 | ref:…]`、`[视频 | ref:…]`、`[文件 | ref:…]`）或网络 URL。' +
          `本机文件用 path。会话附件和本机文件最多 ${TRANSCRIBE_LIMIT}，网址最多 ${DOWNLOAD_LIMIT}。` +
          '知道语种时可用 language 指定，不给时用插件的默认语种。',
        parameters: {
          type: 'object',
          properties: {
            audio: { type: 'string', description: '音频或视频的会话附件引用或网络 URL。' },
            path: { type: 'string', description: '本机的音频或视频文件，绝对路径或相对当前目录的路径。' },
            language: { type: 'string', description: 'ISO 639-1 语种代码，如 zh、ja。' },
          },
          required: [],
        },
      },
    },
    ...MEDIA_TOOL_OPTIONS,
    groups: ['media'],
    handler: async (args, callCtx) => {
      const signal = svc.callSignal(callCtx.signal);
      try {
        signal.throwIfAborted();
        const { source } = await sourceOf(args, callCtx, { field: 'audio', signal });
        signal.throwIfAborted();
        const { bytes, format } = await mediaBytes(source, signal);
        signal.throwIfAborted();
        if (!bytes) throw new Error('音频或视频无法下载');
        let data: string | null;
        let mimeType: string;
        if (format?.kind === 'audio') {
          mimeType = format.mime;
          data = dataUrl(bytes, mimeType);
        } else if (format?.kind === 'video') {
          const local = await materializeBytes(bytes);
          try {
            signal.throwIfAborted();
            data = local && (await extractAudioTrack(local.path, signal));
          } finally {
            await local?.cleanup();
          }
          if (!data) throw new Error('这段视频没有音轨，或音轨抽不出来');
          mimeType = MEDIA_FORMATS.MP3.mime;
        } else {
          throw new Error('目标不是音频或视频（文件内容不是受支持的格式）');
        }
        const text = await svc.transcribeOrThrow({
          attachment: { kind: 'audio', data, mimeType },
          language: args.language as string | undefined,
          sessionId: callCtx.sessionId,
          signal,
        });
        return JSON.stringify({ transcript: wrapUntrustedContent(text, '音频转写结果') });
      } catch (err) {
        signal.throwIfAborted();
        return toolError(err);
      }
    },
  });

  tools.use.register({
    definition: {
      type: 'function',
      function: {
        name: 'update_image_description',
        description:
          '更新当前会话历史消息中图片的描述。当你通过 analyze_image 识别了一张历史图片后，' +
          '调用此工具将描述写回数据库，以便未来检索。',
        parameters: {
          type: 'object',
          properties: {
            ref: {
              type: 'string',
              description: '图片引用（ref: 后面的部分），如 attachments:/<会话目录>/<文件>',
            },
            description: { type: 'string', description: '图片描述文字' },
          },
          required: ['ref', 'description'],
          additionalProperties: false,
        },
      },
    },
    policy: { level: 0, confirm: false },
    groups: ['media'],
    handler: async (args, callCtx) => {
      const ref = normalizeImageRef(args.ref as string);
      const { sessionId } = callCtx;

      // 先读历史再改写：固定同一家
      const memory = caps.memory.list()[0]?.use;
      if (!memory) return JSON.stringify({ error: '没有记忆服务' });

      const newText = formatAttachmentRef({ kind: AttachmentRefKind.Image, desc: args.description as string, ref });
      const history = await memory.getFullHistory(sessionId, HISTORY_LIMIT);
      const oldTexts = findImageDescriptionTokens(history, ref);
      if (oldTexts.length === 0) oldTexts.push(formatAttachmentRef({ kind: AttachmentRefKind.Image, ref }));

      const replaced = oldTexts.filter(oldText => oldText !== newText);
      let updated = 0;
      for (const oldText of replaced) {
        updated += await memory.updateMessageContent(sessionId, oldText, newText, HISTORY_LIMIT);
      }
      if (updated === 0) {
        // 描述本来就是这样的，历史里已有要写的那一段
        if (history.some(({ content }) => content?.includes(newText))) return '这张图的描述本来就是这样，没有改动';
        return JSON.stringify({
          error: `未找到匹配的图片引用（session=${sessionId}，可能引用路径不匹配，或图在更早的历史里）`,
        });
      }
      // 改写通知带改写后的整条：按改写前读到的这段历史、同一替换算出（更早的消息改到了也不在其中）
      const rewritten = history.flatMap(message => {
        const content = replaced.reduce(
          (text, oldText) => replaceLiteral(text, oldText, newText),
          message.content ?? '',
        );
        return content === (message.content ?? '') ? [] : [{ ...message, content }];
      });
      if (rewritten.length > 0) {
        await caps.events.use.emit('memory:messages-rewritten', { sessionId, messages: rewritten });
      }
      return `已更新 ${updated} 处图片描述`;
    },
  });
}
