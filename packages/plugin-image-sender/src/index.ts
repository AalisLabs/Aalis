// ============================================================
// @aalis/plugin-image-sender — 让 agent 主动发送图片/语音/视频
//
// 工具：
//   1. preview_image    —— 在选图前用 vision 看清候选图（搜索结果标题常误导）
//   2. send_attachment  —— 统一的出站附件接口：把 image/audio/video 发出去；
//                          送达之后由 message-archive 记进会话历史（recordOutbound），
//                          让"AI 之前发过的图/视频"能被 memory_recall 召回
//
// 出站中间件：带 markup 的正文（她的回复）里的媒体标记（<image|video|record url>）转成附件：会话媒体的存储地址与 send_attachment
// 的 ref 同一份判据，只认在取用范围内的；本机路径按回复所在那一轮签发的触及凭据判，出不了卡，判定放行、门槛够的才转。转之前
// 同样核文件头；只摘掉转成了附件的标记，别的留在正文里交给适配器。
//
// send_attachment 来源三选一：url（网址）/ ref（会话里的媒体引用）/ path（本机文件）。
// ref 先过媒体判据（@aalis/api-media 的 mediaScopeOf：别的会话的媒体换成会话管理的取用判定），path 按读交触及的判定，都经
// 工具调用上下文的 approveFor（声明了 scoped，门槛与出卡由权限守卫判，网址交空列表），过了再读文件头核对格式（见
// @aalis/util-file-signature）。本机文件核过之后拷进调用所在会话的会话媒体（写入方 send）再发，发出的附件与记进历史的是拷贝的
// 存储地址；清理（memory:clear）删掉这些拷贝。
// 此插件不直接调用平台 API，而是 emit `outbound:message`（含 attachments[]）；
// 由各 platform adapter（OneBot / WebUI）按自身能力处理结构化附件。
// ============================================================

import type { TurnInput } from '@aalis/api-agent';
import { authority, type Judgment, originTurnOf, type UserIdentity, type Verdict } from '@aalis/api-authority';
import { contributions } from '@aalis/api-contributions';
import { events } from '@aalis/api-events';
import type {} from '@aalis/api-gateway'; // declaration merging 锚点（outbound:dispatch 钩子）
import { hooks } from '@aalis/api-hooks';
import { clearSessionMedia, media, mediaRef, mediaScopeOf, writeSessionMedia } from '@aalis/api-media';
import { memory } from '@aalis/api-memory';
import { type ReachService, reach } from '@aalis/api-reach';
import { sessionManager, type TakeVerdict } from '@aalis/api-session-manager';
import { isHostAbsolutePath, isStorageNotFound, isStorageUri, isWebUrl, localCall, storage } from '@aalis/api-storage';
import { tools } from '@aalis/api-tools';
import { type BoundOf, definePlugin, logger, optional } from '@aalis/core';
import { textOf, toSource } from '@aalis/schema-i18n';
import { awaitDelivery, type Message, type MessageAttachment, type OutgoingMessage } from '@aalis/schema-message';
import { checkMediaHead, detectMediaFormat, FILE_HEAD_BYTES, type MediaKind } from '@aalis/util-file-signature';
import { t } from './texts.js';

/** preview_image 单张候选识别等待上限。preview 的目的就是"看清"图，
 *  本地视觉模型（如 33B）单图常需 15-25s，必须给足预算，否则必然超时使 preview 形同虚设。 */
const PREVIEW_TIMEOUT_MS = 25_000;
/** preview_image 单次允许的候选数量上限。 */
const PREVIEW_MAX_CANDIDATES = 8;
/** 过不了媒体判据时回给模型的话：先判后读，不存在与不是媒体也回这一句，拿它探测不出存储里有什么 */
const OUT_OF_SCOPE =
  '这个引用不在这一轮能取的范围里：只认会话里的媒体引用（工具结果或历史里的 ref），认不出是哪个会话的也不能取；本机文件用 path';
/** 判媒体归属回看的历史条数 */
const HISTORY_LIMIT = 200;
/** 本插件在会话媒体目录里的子目录名（写入方）：发出去的本机文件拷在这里 */
const MEDIA_WRITER = 'send';
/** 本机文件拷进会话媒体时整份读进内存，按这个上限先拒 */
const LOCAL_MAX_BYTES = 100 * 1024 * 1024;
/** 本插件拷的几种媒体，与清理类型的显示名 */
const COPY_KINDS = [
  ['image', 'clearTypeImage'],
  ['audio', 'clearTypeAudio'],
  ['video', 'clearTypeVideo'],
] as const;
/** 回复正文里的媒体标记：与 onebot 适配器解析的写法相同 */
const MEDIA_MARKUP = /<(image|video|record)\s+url=["']([^"']*)["']\s*\/>/g;
const MARKUP_KIND: Record<string, MediaKind> = { image: 'image', video: 'video', record: 'audio' };

// tools、hooks 与 contributions 不入激活闸：登记走归属表，提供者上线后自动补挂。
// 会话管理必需：它不在时判据认不出别的会话，目录名与本会话相同的别的会话的媒体会被当成本会话的放行。记忆给媒体判据读历史，
// 缺席时历史为空。触及与权限给本机文件：触及缺席时用不了 path、本机路径的标记不转；权限缺席时回复里的标记拼不出这一轮的授权
// 身份等级、判不了门槛，本机路径的不转。
const uses = {
  tools: optional(tools),
  hooks: optional(hooks),
  /** 登记 /clear 的 image、audio、video 类型 */
  contributions: optional(contributions),
  events,
  logger,
  storage: optional(storage),
  media: optional(media),
  memory: optional(memory),
  sessionManager,
  authority: optional(authority),
  reach: optional(reach),
};
type Caps = BoundOf<typeof uses>;

export default definePlugin({
  name: '@aalis/plugin-image-sender',
  displayName: t('displayName'),
  subsystem: 'tools',
  uses,
  apply: registerImageSender,
});

function registerImageSender(caps: Caps): void {
  const { tools, hooks, events, logger, media, memory, sessionManager, authority } = caps;
  const storage = caps.storage.use;

  /** 调用所在会话最近的历史：记忆不在时为空 */
  async function recentHistory(sessionId: string): Promise<Message[]> {
    if (!memory.present) return [];
    const service = memory.use;
    return service.getFullHistory
      ? service.getFullHistory(sessionId, HISTORY_LIMIT)
      : service.getHistory(sessionId, HISTORY_LIMIT);
  }

  /** 媒体判据要的服务：每次判时按一次调用交给 mediaScopeOf（工具交这次调用，回复里的标记交出站的目标会话） */
  const scopeServices = { sessionManager, history: recentHistory };

  // 参与 memory:clear（/clear 与删除会话）：所选类型含哪种就清本插件在那种会话媒体目录里的子目录，会话级清这个会话的、全局清
  // 各会话的，每种一行结果；存储不在时不清、不出回执。三种都登记，/clear -t 才选得中（别的写入方也登记同名类型，帮助里只列一次）
  for (const [kind, label] of COPY_KINDS)
    caps.contributions.use.contribute('memory:clear-type', { id: kind, label: t(label) });
  hooks.use.middleware('memory:clear', async (data, next) => {
    const sessionId = data.scope === 'all' ? undefined : data.sessionId;
    if (caps.storage.present && (data.scope === 'all' || sessionId)) {
      for (const [kind] of COPY_KINDS) {
        if (data.types && !data.types.includes(kind)) continue;
        const line = { source: 'image-sender', type: kind };
        try {
          const count = await clearSessionMedia(storage, kind, MEDIA_WRITER, sessionId);
          data.results.push({ ...line, success: true, message: t('cleared', { count }) });
        } catch (err) {
          data.results.push({ ...line, success: false, message: t('clearFailed', { error: textOf(err) }) });
        }
      }
    }
    await next();
  });

  /**
   * 本机文件拷进会话媒体：路径接在凭据的当前目录后，按读交判定（call 带的 approveFor 交给它），过了经本机文件视图读，超过上限的
   * 不读，核文件头是 kind 的受支持格式，写进 sessionId 的会话媒体（写入方 send），交回存储地址。判定不许、读不出时抛错
   */
  async function copyLocal(
    call: Parameters<typeof localCall>[1],
    path: string,
    kind: MediaKind,
    sessionId: string,
  ): Promise<{ ok: true; uri: string } | { ok: false; error: string }> {
    const local = await localCall({ reach: caps.reach.use, storage }, call);
    const target = local.credential.at(path);
    const files = await local.open([{ effect: 'read', path: target }]);
    const { size } = await files.stat(target);
    if (size > LOCAL_MAX_BYTES) return { ok: false, error: `文件太大（${size} 字节），本机文件最多发 100 MiB` };
    const bytes = (await files.readFile(target)) as Buffer<ArrayBuffer>;
    const head = bytes.subarray(0, FILE_HEAD_BYTES);
    const rejection = checkMediaHead(head, kind);
    if (rejection) return { ok: false, error: rejection };
    // 核过文件头，认得出格式
    const { ext } = detectMediaFormat(head)!;
    return { ok: true, uri: await writeSessionMedia(storage, { kind, sessionId, writer: MEDIA_WRITER }, bytes, ext) };
  }

  /**
   * 在跑的各轮的输入：agent:turn:before 交来的那一份的引用（插进来的输入会追加到它上面），这一轮结束删掉。回复在这一轮结束
   * 之前出站，按它的回合 id 取回，用那时的输入判回复里的标记
   */
  const turnInputs = new Map<string, readonly TurnInput[]>();
  hooks.use.middleware('agent:turn:before', async (data, next) => {
    turnInputs.set(data.turnId, data.inputs);
    try {
      await next();
    } finally {
      turnInputs.delete(data.turnId);
    }
  });

  // 核对会话媒体能否按 kind 发送：只读文件头，按 kind 核对格式，不符时交回拒发说明。发的是存储地址，送达形态由平台适配器
  // 决定：onebot 读回内容内联，超过内联上限时再核对一次文件头才交宿主路径；预先换成 file:// 的话，适配器落不了盘的大文件只能
  // 原样透传、无从核对
  async function storageMediaRejection(uri: string, kind: MediaKind): Promise<string | undefined> {
    let head: Uint8Array;
    try {
      head = await storage.readFileRange(uri, 0, FILE_HEAD_BYTES);
    } catch (err) {
      if (isStorageNotFound(err)) return `存储资源不存在: ${uri}`;
      throw err;
    }
    return checkMediaHead(head, kind) ?? undefined;
  }

  // ── preview_image ─────────────────────────────────────────────────────────
  // 识别全靠 media：media 在场才挂，离场即撤（follow 在 media 上线 / 换人时各调一次，
  // 返回的退订函数即清理），media 缺席的部署里 agent 看不到这个用不了的工具。
  media.follow(service =>
    tools.use.register({
      definition: {
        type: 'function',
        function: {
          name: 'preview_image',
          description:
            '在真正发送前，先让自己"看见"候选图片的实际内容（vision 模型识别）。' +
            '适用场景：search_images 返回了若干 URL，但标题常常误导/含糊，' +
            '你想从中挑出最符合语境的一张再 send_attachment 发出。' +
            '本工具不发送任何消息，只返回每张图的描述。',
          parameters: {
            type: 'object',
            properties: {
              urls: {
                type: 'array',
                items: { type: 'string' },
                description: `要识别的图片 URL 列表（http/https），最多 ${PREVIEW_MAX_CANDIDATES} 张。`,
              },
              hint: {
                type: 'string',
                description: '可选：给 vision 模型的关注点提示（例如"这张图里有猫吗"）。',
              },
            },
            required: ['urls'],
          },
        },
      },
      policy: { level: 0, confirm: false },
      handler: async (args, callCtx) => {
        const urls = Array.isArray(args.urls) ? (args.urls as unknown[]).map(String) : [];
        const hint = (args.hint as string) || undefined;
        if (urls.length === 0) return JSON.stringify({ error: 'urls 不能为空' });
        if (urls.length > PREVIEW_MAX_CANDIDATES) {
          return JSON.stringify({ error: `最多 ${PREVIEW_MAX_CANDIDATES} 张` });
        }

        // 顺序识别（非并发）：本地视觉模型通常单实例串行处理，并发只会让多个请求
        // 互相排队、共同超时；逐张识别配合宽松超时，命中率远高于并发。
        // detailLevel='casual'：preview 只为"挑图"，短 prompt 短输出即可，不需要 auto 档的详尽路由。
        const results: Array<Record<string, unknown>> = [];
        for (let index = 0; index < urls.length; index++) {
          const trimmed = urls[index].trim();
          if (!isWebUrl(trimmed)) {
            results.push({ index, url: trimmed, ok: false, error: 'url 必须是 http/https' });
            continue;
          }
          // 时限交给识图：到时下载与识图随之停下
          const deadline = AbortSignal.timeout(PREVIEW_TIMEOUT_MS);
          const signal = callCtx.signal ? AbortSignal.any([callCtx.signal, deadline]) : deadline;
          try {
            const desc = await service.describeImage(trimmed, { hint, detailLevel: 'casual', signal });
            const description = (desc ?? '').trim();
            results.push(
              description
                ? { index, url: trimmed, ok: true, description }
                : { index, url: trimmed, ok: false, error: 'vision 返回空' },
            );
          } catch (err) {
            // 这次调用被中止：后面的图不再识别，也不把一串中止的错误当结果交回；只是到点的照旧记超时、接着下一张
            callCtx.signal?.throwIfAborted();
            const error = deadline.aborted ? 'vision 超时' : err instanceof Error ? err.message : String(err);
            results.push({ index, url: trimmed, ok: false, error });
          }
        }

        return JSON.stringify({ ok: true, count: results.length, results });
      },
    }),
  );

  // ── send_attachment ───────────────────────────────────────────────────────
  tools.use.register({
    definition: {
      type: 'function',
      function: {
        name: 'send_attachment',
        description:
          '主动向当前会话发送一个附件（图片 / 语音 / 视频，仅附件本身，不带文字）。\n' +
          '使用场景：用户请求"发个表情包"、"发刚才那张图/那段语音给我"、"在网上找张猫的图"等。\n' +
          'kind 必填，指定附件类型；来源三选一：\n' +
          '  - url：网络资源 URL（http/https）。\n' +
          '  - ref：会话里的媒体引用：工具结果里的 ref，或历史消息里 [图片/音频/视频: ... | ref:xxx] 中完整的 xxx，\n' +
          '    用于"把之前那条媒体重发/转发回去"。\n' +
          '  - path：本机文件：绝对路径，或相对当前目录的路径。\n' +
          'ref 能指向本会话收到或产生的媒体；别的会话的媒体按 owner 给这个会话设的取用范围。\n' +
          '建议流程（图片）：search_images 拿候选 URL →（有 preview_image 时可先看清内容）→ send_attachment 选其一发出。\n' +
          '只有返回 ok:true 才能说已发送；返回 error 时没有成功确认，下载失败可改选另一张图片，不要反复重发同一失效地址。\n' +
          '若想重发自己之前在本会话发过的媒体，先用 memory_recall 按描述检索历史，从命中消息里找到 ref 再传 ref。\n' +
          '注意：本工具不发送任何文字。如需配文，请把文字写在你本轮最终输出的 message 字段里——' +
          '不要在 message 中重复媒体描述。',
        parameters: {
          type: 'object',
          properties: {
            kind: {
              type: 'string',
              enum: ['image', 'audio', 'video'],
              description: '附件类型：image=图片，audio=语音，video=视频。',
            },
            url: { type: 'string', description: '网络资源 URL（http/https）。' },
            ref: {
              type: 'string',
              description: '会话里的媒体引用：工具结果里的 ref，或历史里 [... | ref:xxx] 中完整的 xxx。',
            },
            path: { type: 'string', description: '本机文件：绝对路径，或相对当前目录的路径。' },
          },
          required: ['kind'],
        },
      },
    },
    policy: { level: 'owner', inScope: 0, confirm: false },
    scoped: true,
    handler: async (args, callCtx) => {
      const kind = (args.kind as string)?.trim() as MediaKind;
      if (kind !== 'image' && kind !== 'audio' && kind !== 'video') {
        return JSON.stringify({ error: 'kind 必须是 image / audio / video 之一' });
      }
      const url = (args.url as string)?.trim();
      const ref = (args.ref as string)?.trim().replace(/^ref:/, '');
      const path = args.path as string | undefined;

      /** 要发的：网址，或会话媒体的存储地址（判过、核过文件头的） */
      let data: string;
      let via: 'url' | 'ref' | 'path';
      try {
        if (url) {
          if (!isWebUrl(url)) return JSON.stringify({ error: 'url 必须是 http/https 开头' });
          const verdict = await callCtx.approveFor([]);
          if (!verdict.ok) return JSON.stringify({ error: toSource(verdict.reason) });
          data = url;
          via = 'url';
        } else if (ref) {
          // 网址照旧当 url 用；会话媒体先判后读：判据、读取与附件引用用同一个规整后的地址，别的会话的经取用判定（门槛与出卡由
          // 权限守卫判）
          const uri = mediaRef(ref);
          if (!uri)
            return JSON.stringify({ error: 'ref 要写会话里的媒体引用（工具结果或历史里的 ref）；本机文件用 path' });
          let take: readonly TakeVerdict[] = [];
          if (isStorageUri(uri)) {
            const judged = await mediaScopeOf(callCtx, scopeServices)(uri);
            if (!judged) return JSON.stringify({ error: OUT_OF_SCOPE });
            take = judged;
          }
          const verdict = await callCtx.approveFor(take);
          if (!verdict.ok) return JSON.stringify({ error: toSource(verdict.reason) });
          const rejection = isStorageUri(uri) && (await storageMediaRejection(uri, kind));
          if (rejection) return JSON.stringify({ error: rejection });
          data = uri;
          via = 'ref';
        } else if (path) {
          // 本机文件按读交判定（门槛与出卡由权限守卫判），拷进会话媒体再发
          const copied = await copyLocal(callCtx, path, kind, callCtx.sessionId);
          if (!copied.ok) return JSON.stringify({ error: copied.error });
          data = copied.uri;
          via = 'path';
        } else {
          return JSON.stringify({ error: '必须提供 url / ref / path 之一' });
        }

        // 等待传输确认，不等识图：送达之后由 message-archive 记进会话历史，网址的图在后台补描述。
        // ref 是稳定的地址，平台落盘后改写 data 也不影响记进历史的那一份
        const attachment: MessageAttachment = { kind, data, ref: data };
        const outgoing: OutgoingMessage = {
          sessionId: callCtx.sessionId,
          platform: callCtx.platform,
          content: '',
          attachments: [attachment],
          source: 'agent',
          turnId: callCtx.turnId,
          callId: callCtx.callId,
        };
        await events.use.emit('outbound:message', outgoing);
        if (!outgoing.delivery) return JSON.stringify({ error: '没有目标适配器确认附件发送，请勿声称已发出' });
        const result = await awaitDelivery(outgoing.delivery, callCtx.signal);
        if (!result) return JSON.stringify({ error: '附件仍在发送，结果未确认，请勿重发' });
        if (!result.ok) {
          return JSON.stringify({
            error: result.unconfirmed ? '附件发送结果未知（可能已经送达），请勿重发' : toSource(result.error),
          });
        }

        return JSON.stringify({ ok: true, sent: { kind, via, ref: data } });
      } catch (err) {
        return JSON.stringify({ error: err instanceof Error ? err.message : String(err) });
      }
    },
  });

  logger.use.info('[image-sender] 工具 send_attachment 已注册（preview_image 随 media 在场注册）');

  // ── 带 markup 的正文里的媒体标记：会话媒体与本机路径的转成附件 ─────────────────────────────────────────
  // 适配器只解析带 markup 的正文（她的回复）；onebot 只把网址的标记经受保护下载与文件头核对后内联，其余地址的去掉并报投递失败，
  // 会话媒体与本机文件要靠这里转成附件才发得出。没有可挂审批的工具调用，出不了卡：会话媒体的存储地址过与 send_attachment 同一份
  // 判据，只认在取用范围内的（取用范围按出站的目标会话）；本机路径（绝对，或相对当前目录）按回复所在那一轮签发凭据、按读交判定，
  // 判定放行（没有要问的）且门槛够（见 markupApprove）才读，拷进目标会话的会话媒体。这一轮按回合 id 取回它的输入拼出
  //（originTurnOf）；认不出的（不是回合里的回复）是目标会话里的无主体。转之前与 send_attachment 一样核文件头。
  // 这里只摘掉转成了附件的标记：过不了的、读不出的、不是对应媒体的与别的写法（网址、file://、data URI 等）都留在正文里，去不去掉
  // 由适配器定；摘掉标记后两边的文字拼出的新标记同样留给它，它在解析出的消息段上判。转出的附件与别的附件一样，送达之后记进会话
  // 历史。网关缺席时出站不经这条链，会话媒体与本机路径的标记由适配器去掉、发不出
  hooks.use.middleware('outbound:dispatch', async ({ message }, next) => {
    if (message.markup) await markupToAttachments(message);
    await next();
  });

  async function markupToAttachments(message: OutgoingMessage): Promise<void> {
    const tags = [...message.content.matchAll(MEDIA_MARKUP)];
    if (tags.length === 0) return;
    const turn = turnOf(message);
    const judge = mediaScopeOf(message, scopeServices);
    // 各标记转成的附件：没转成的为 undefined，标记留在正文里
    const converted: Array<MessageAttachment | undefined> = [];
    for (const [, tag, url] of tags) {
      const kind = MARKUP_KIND[tag];
      const data = await markupMedia(url.trim(), kind, message.sessionId, turn, judge);
      converted.push(data === undefined ? undefined : { kind, data });
    }
    let i = 0;
    message.content = message.content.replace(MEDIA_MARKUP, whole => (converted[i++] ? '' : whole));
    message.attachments = [...(message.attachments ?? []), ...converted.filter(att => att !== undefined)];
  }

  /** 出站消息所在的那一轮：按回合 id 取回在跑的那一轮的输入拼出；认不出的是出站目标会话里的无主体 */
  function turnOf(message: OutgoingMessage): Parameters<ReachService['forCall']>[0] {
    const [first, ...rest] = (message.turnId && turnInputs.get(message.turnId)) || [];
    return first
      ? originTurnOf([first.message, ...rest.map(input => input.message)], authority)
      : { sessionId: message.sessionId, actor: { platform: '', userId: '' } };
  }

  /**
   * 回复里一个标记转成的附件的地址，转不成的没有：会话媒体的存储地址要全部在取用范围内、文件头是 kind 的；本机路径（不是网址、
   * 存储地址，也不带别的协议名，盘符路径算）按这一轮判、拷进 sessionId 的会话媒体。判不出、读不出（如读历史出错、根不存在）的
   * 按转不成
   */
  async function markupMedia(
    url: string,
    kind: MediaKind,
    sessionId: string,
    turn: Parameters<ReachService['forCall']>[0],
    judge: ReturnType<typeof mediaScopeOf>,
  ): Promise<string | undefined> {
    try {
      const ref = mediaRef(url);
      if (ref) {
        if (!isStorageUri(ref) || !(await judge(ref))?.every(verdict => verdict.ok && verdict.inRange))
          return undefined;
        return (await storageMediaRejection(ref, kind)) ? undefined : ref;
      }
      if (!url || (!isHostAbsolutePath(url) && /^[a-z][a-z\d+.-]*:/i.test(url))) return undefined;
      const copied = await copyLocal({ ...turn, approveFor: markupApprove(turn.actor) }, url, kind, sessionId);
      return copied.ok ? copied.uri : undefined;
    } catch (err) {
      logger.use.warn(
        `[image-sender] 回复里的媒体标记判不出或读不出，不转成附件: ${err instanceof Error ? err.message : err}`,
      );
      return undefined;
    }
  }

  /**
   * 回复里本机路径的标记的取用判定：出不了卡，要问的一律不许；门槛按发文件遇到本机文件的默认值，都在围栏内时 0 级、否则只有
   * owner，看这一轮的授权身份。权限服务不在时取它抛错，这次判定失败、不转（markupMedia 记下原因）
   */
  function markupApprove(actor: UserIdentity) {
    return async (judgments: readonly Judgment[]): Promise<Verdict> => {
      const inRange = judgments.every(judgment => judgment.ok && judgment.inRange);
      const allowed =
        judgments.every(judgment => judgment.ok && judgment.ask === undefined) &&
        authority.use.meetsLevel(actor, inRange ? 0 : 'owner');
      return allowed ? { ok: true } : { ok: false, reason: t('markupRefused') };
    };
  }
}
