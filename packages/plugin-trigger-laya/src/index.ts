// ============================================================
// @aalis/plugin-trigger-laya — Laya 模型触发（trigger 服务的触发插件）
//
// 经本机 HTTP 问 laya-listener 侧车"这条消息 Aalis 此刻该不该开口"，侧车返回 logit，logit ≥ 阈值即开口。
// 自成一体：是 trigger 服务的胜者时，本插件在 inbound:trigger 相位判定生效范围内的消息（禁言、禁言关键词、
// 点名识别、附件识别、模型判定），没有计数；不是胜者时对每条消息直接放行，什么都不做。生效范围与阈值按会话现读。
// @ 与叫名字不强制开口，开不开口由模型决定；点名只决定开口后的类别、授权主体与兜底。指令接着走的那条（预设了 immediate）
// 已定为点名她，不问模型、直接开口。
// 模型判定不了时兜底：只回点名，其余吞掉并归档，不回退到别的触发插件。判定不可用（侧车熔断、memory 缺席、
// 托管的侧车退出、没有 process 服务）由正常转入时记 error、恢复时记 warn，状态也经 doctor 检查项报告。
// 本插件托管侧车时，生效后首次需要模型判定才启动侧车进程，退出后退避重启，不再生效或停用时关掉（sidecar.ts）。
// 另监听入站归档事件做运行期自检（self-check.ts）。
// ============================================================

import { authority } from '@aalis/api-authority';
import { type CheckResult, doctor } from '@aalis/api-doctor';
import { events } from '@aalis/api-events';
import { flowControl } from '@aalis/api-flow-control';
import { audienceIncludes, INBOUND_PHASE } from '@aalis/api-gateway';
import { hooks } from '@aalis/api-hooks';
import { media } from '@aalis/api-media';
import { memory, recentBefore } from '@aalis/api-memory';
import { messageArchive, speakerOf } from '@aalis/api-message-archive';
import { network } from '@aalis/api-network';
import { persona } from '@aalis/api-persona';
import { processService } from '@aalis/api-process';
import { fromElsewhere, rootSessionOf, sessionManager } from '@aalis/api-session-manager';
import { sessionFields } from '@aalis/api-session-settings';
import {
  archiveSwallowed,
  createBotNames,
  hitsMuteKeyword,
  imageNote,
  imagesPointerOnly,
  isActiveTrigger,
  isAddressed,
  markTriggered,
  type TriggerService,
  trigger,
} from '@aalis/api-trigger';
import type {} from '@aalis/api-webui'; // 加载插件定义的 subsystem 字段声明
import { type BoundOf, config, definePlugin, lifecycle, logger, optional, ownHostConfig, provide } from '@aalis/core';
import { parseConfig } from '@aalis/schema-config';
import { type TextRef, textClauses, textOf, toSource } from '@aalis/schema-i18n';
import {
  arrivalTag,
  buildIncomingContent,
  getMessageName,
  type IncomingMessage,
  type Message,
  WellKnownMetadataKeys,
} from '@aalis/schema-message';
import { toWellFormedText } from '@aalis/util-text-normalize';
import { configSchema, normalizeConfig } from './config.js';
import { createSelfCheck } from './self-check.js';
import { type Sidecar, sidecarTarget, superviseSidecar } from './sidecar.js';
import { t } from './texts.js';

// ----- 元数据 -----

/** 在 trigger 服务里的优先级：低于规则判定 trigger-policy 的 0，两个都启用、没有偏好时由它生效；选哪个用服务偏好 */
const PRIORITY = -10;

// ----- 侧车请求 -----

/** 连续失败这么多次后熔断，判定转为不可用 */
const CIRCUIT_FAILURES = 3;
/** 熔断时长：期间不发请求，直接兜底 */
const CIRCUIT_OPEN_MS = 30_000;
/** 请求体上限（字节）：侧车契约，见 models/listener-sidecar/README.md「接口」节（laya_listener.py 的 MAX_BODY），超过回 413 */
const MAX_BODY_BYTES = 1 << 20;
/** selfNames 的个数与单个名字长度上限：侧车契约（laya_listener.py 的 MAX_SELF_NAMES / MAX_SELF_NAME_LEN），超过回 400 */
const MAX_SELF_NAMES = 32;
const MAX_SELF_NAME_LENGTH = 32;

/** 侧车窗口的一行（`POST /v1/score` 的 rows 项） */
interface LayaRow {
  role: Message['role'];
  content: string;
  userId?: string;
  nick?: string;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v ? v : undefined;
}

const finite = (value: unknown): value is number => Number.isFinite(value);

/**
 * 进侧车窗口的行：user / assistant 且正文是字符串。先过滤再取行，与侧车渲染回归 replay_data.py 的取法一致：只有工具调用的
 * assistant 行以空串落库，照常计入窗口，到侧车渲染时才丢弃；正文不是字符串的行只在这里滤掉
 */
const isRow = (m: Message): m is Message & { role: 'user' | 'assistant'; content: string } =>
  (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string';

/** 窗口的行 → 侧车的行：nick 取 metadata.nickname，缺失回落 name（归档时为 userId） */
const toRow = (m: Message & { role: 'user' | 'assistant'; content: string }): LayaRow => ({
  role: m.role,
  content: m.content,
  userId: str(m.metadata?.[WellKnownMetadataKeys.UserId]),
  nick: str(m.metadata?.[WellKnownMetadataKeys.Nickname]) ?? m.name,
});

/** 侧车错误响应体 `{"error": "<code>"}` 里的错误码（只含码，不含消息内容） */
function errorCode(text: string): string {
  try {
    const code = (JSON.parse(text) as { error?: unknown }).error;
    return typeof code === 'string' ? ` ${code}` : '';
  } catch {
    return '';
  }
}

// ----- 诊断：带图消息判定时有没有图片内容 -----

/** 诊断项看最近这么多条计入的带图消息（口径见 imagesPointerOnly） */
const IMAGE_WINDOW = 20;
/** 其中图片只有指针的达到这么多条，生效时诊断项报 warn */
const POINTER_ONLY_WARN = 10;

/** 一次判定：模型给出的，或兜底（speak = 是否被点名）及原因 */
type Verdict =
  | { speak: boolean; fallback: string }
  | { speak: boolean; logit: number; threshold: number; version: string };

// ----- 入口 -----

const uses = {
  logger,
  config,
  events,
  hooks,
  provide,
  /** 本插件的实例 id：登记 trigger 的条目 id，判断生效者时与选中的那一条比 */
  lifecycle,
  /** 本插件自己提供 trigger，只能声明成 optional（required 会把激活闸架在自己的产出上）；经它判断本插件是否生效 */
  trigger: optional(trigger),
  // 缺席时不设禁言：关键词照样吞掉本条，但不会写入禁言期
  flowControl: optional(flowControl),
  // 名字检测与发给侧车的 selfNames 取在用的人设的名字、昵称；缺席时只用 triggerNames
  persona: optional(persona),
  // 消息不带机器人账号时取房间建档时记下的，也用来判从别的平台往房间里插话、当前消息的发送者前缀（与存档同一规则）；
  // 缺席时不带账号的消息按兜底
  sessionManager: optional(sessionManager),
  // 当前消息的发送者前缀判谁是 owner（与存档同一规则）；缺席时没有人是 owner
  authority: optional(authority),
  /** 按会话读生效范围与阈值；缺席时取插件配置里的值 */
  sessionFields: optional(sessionFields),
  /** 按会话字段的全局层：宿主配置文档里本实例的那一段 */
  document: optional(ownHostConfig),
  // 被吞掉的消息由本插件归档。必需：提供者被停用、卸载、重启或随停机关闭、又没有别的提供者时，本插件先被拿下，这时在判的那条按后备判定吞掉后照样归档
  messageArchive,
  // 连判定侧车（endpoint）按本实例的出口走，侧车在本机回环上时直连。必需：它不在时发不了判定请求
  network,
  // 缺席时不等附件识别，cur 里缺附件描述
  media: optional(media),
  // 缺席时判定不可用：没有历史窗口无从判定，按兜底只回点名
  memory: optional(memory),
  // 缺席时不报诊断项
  doctor: optional(doctor),
  // 托管侧车时由它启动侧车进程；缺席时无法启动，判定按兜底只回点名
  process: optional(processService),
};
type Caps = BoundOf<typeof uses>;

export default definePlugin({
  name: '@aalis/plugin-trigger-laya',
  displayName: t('displayName'),
  subsystem: 'scheduler',
  configSchema,
  uses,
  apply: run,
});

function run(caps: Caps): void {
  const { logger } = caps;
  const cfg = normalizeConfig(parseConfig(configSchema, caps.config.use, logger.use));
  const fields = caps.sessionFields.use.fields(configSchema, caps);
  const url = `${cfg.endpoint}/v1/score`;

  // 本插件在 trigger 服务里的实例：服务选中的是它（条目 id 即本插件的实例 id）时本插件生效，否则对每条消息直接放行
  const self: TriggerService = { label: t('triggerLabel') };
  const selfId = caps.lifecycle.use.id;
  caps.provide.use(trigger, self, { priority: PRIORITY, label: self.label });
  const winner = () => caps.trigger.list().find(p => p.selected);
  /** 名字表：别名与在用的人设按会话取的名字、昵称；人设读名字出错时只剩别名 */
  const botNames = createBotNames(caps.persona, logger.use, '[laya]');

  // ----- 可用性：熔断与告警 -----

  let failures = 0;
  let openUntil = 0;
  /** 判定不可用的原因（侧车熔断、memory 缺席、启动不了侧车、托管的侧车退出或没能启动侧车进程），诊断项写出它；undefined = 可用 */
  let down: TextRef | undefined;
  let downSince = 0;

  /** 转为不可用：由正常转入时记一条 error，之后只更新原因 */
  function goDown(reason: TextRef): void {
    if (down === undefined) {
      downSince = Date.now();
      logger.use.error(
        `[laya] 判定不可用（${toSource(reason)}），已转为只回点名（按 triggerOnAt / triggerOnPoke / 名字识别），其余消息吞掉并归档`,
      );
    }
    down = reason;
  }

  /**
   * 计一次失败：连续第 3 次起熔断（到期后再失败即重新熔断）。转入熔断即判定不可用，一次故障只记一条 error，
   * 之后的并发失败与重新熔断记 debug，恢复由 healthy() 记
   */
  function fail(why: string | TextRef): void {
    failures++;
    logger.use.debug(`[laya] 侧车请求失败: ${toSource(why)}`);
    if (failures < CIRCUIT_FAILURES) return;
    openUntil = Date.now() + CIRCUIT_OPEN_MS;
    // 失败计数在侧车正常作答时清零（成功的判定与 422 / 413），恰好等于门限的那次是转入熔断。判定不可用期间
    // 回过 422 / 413 又累计到门限的，仍是同一次故障：goDown 只在由可用转入时记 error
    if (failures === CIRCUIT_FAILURES) {
      goDown(t('circuitOpen', { count: failures, why, seconds: CIRCUIT_OPEN_MS / 1000 }));
    } else {
      logger.use.debug(
        `[laya] 侧车连续 ${failures} 次失败（最近一次: ${toSource(why)}），再熔断 ${CIRCUIT_OPEN_MS / 1000}s`,
      );
    }
  }

  /** 一次成功的判定：失败计数清零；不可用过则记恢复 */
  function healthy(): void {
    failures = 0;
    if (down === undefined) return;
    logger.use.warn(
      `[laya] 判定恢复（不可用 ${Math.round((Date.now() - downSince) / 1000)}s，最后原因: ${toSource(down)}）`,
    );
    down = undefined;
  }

  /** 处于熔断期：不发请求，直接兜底 */
  function circuitOpen(): boolean {
    return failures >= CIRCUIT_FAILURES && Date.now() < openUntil;
  }

  // ----- 托管侧车 -----

  /** 托管的目标；undefined = 侧车由外部启动 */
  const target = cfg.externalSidecar ? undefined : sidecarTarget(cfg.sidecarDir, cfg.endpoint);
  const managed = target && !('problem' in target) ? target : undefined;
  /** 由本插件启动侧车却启动不了的原因（没填目录、写法不对）：不连侧车地址上别的侧车，一律按后备判定，算判定不可用 */
  const unmanageable = target && 'problem' in target ? target.problem : undefined;
  /** 正在托管的侧车，首次需要判定前或停掉后为 undefined */
  let sidecar: Sidecar | undefined;
  let requestSidecar: (() => void) | undefined;

  if (managed) {
    let chain = Promise.resolve();
    /** 串行启停，旧进程停完才启动新进程 */
    const reconcile = (action: () => void | Promise<void>) => {
      chain = chain.then(action).catch(err => logger.use.warn(`[laya] 启停侧车出错: ${err}`));
    };
    caps.trigger.follow(() => {
      if (winner()?.id !== selfId) return;
      let wanted = false;
      requestSidecar = () => {
        if (wanted) return;
        wanted = true;
        reconcile(() => {
          if (wanted) {
            sidecar = superviseSidecar({
              process: caps.process,
              dir: managed.dir,
              port: managed.port,
              parentPid: process.pid,
              probe: async signal => !('error' in (await probe(signal))),
              log: logger.use,
              onExit: (reason, newRound) => {
                // 失败计数属于退出了的那个进程，作废；新一轮故障（就绪后稳定运行过才退出）另记一条 error
                failures = 0;
                if (newRound) down = undefined;
                else if (down !== undefined) logger.use.debug(`[laya] ${toSource(reason)}`);
                goDown(reason);
              },
            });
          }
        });
      };
      return () => {
        // 同步撤下旧侧车和排队的启动请求。等进程退出期间可能再次切换，follow 要能跟随每次选择
        requestSidecar = undefined;
        wanted = false;
        if (sidecar) {
          const stopping = sidecar;
          sidecar = undefined;
          reconcile(() => stopping.stop());
        }
      };
    });
    caps.lifecycle.use.onDispose(() => chain);
  }

  /** 近期计入的带图消息（imagesPointerOnly）：图片是否都只有指针，最多 IMAGE_WINDOW 条，先进先出 */
  const recentImages: boolean[] = [];

  /** 已告警过的不带机器人账号的消息类别（平台:类型名）：这类消息每条都兜底，每类只告警一次 */
  const unsupported = new Set<string>();

  // 运行期自检：发请求前记下 cur，这条消息归档后与归档正文比对（归档事件带的 incoming 是拷贝，按键关联）
  const selfCheck = createSelfCheck(line => logger.use.info(line));
  caps.events.use.on('inbound:message:archived', ({ sessionId, incoming, archivedMessage }) =>
    selfCheck.settle(sessionId, incoming.messageId, archivedMessage.content ?? ''),
  );

  /**
   * 问侧车；判定不了时兜底（speak = 是否被点名），不抛错之外的异常由调用处兜住。names 是点名识别用的
   * 名字表，作为 selfNames 发给侧车：侧车渲染时把正文里的这些名字换成模型认识的 bot 代号
   */
  async function judge(
    message: IncomingMessage,
    addressed: boolean,
    names: readonly string[],
    threshold?: number,
  ): Promise<Verdict> {
    const fallback = (why: string): Verdict => ({ speak: addressed, fallback: why });
    // 侧车按机器人账号认出窗口里哪些是她自己说的：取消息上收到它的账号；消息不带（适配器没填）时取房间建档时记下的
    // （子会话取根会话的），都没有的判定不了
    const sm = caps.sessionManager.present ? caps.sessionManager.use : undefined;
    const selfId =
      message.selfId ??
      (sm && rootSessionOf(sm.getSession(message.sessionId), id => sm.getSession(id))?.originChat?.selfId);
    if (!selfId) {
      const kind = `${message.platform}:${message.sessionType ?? ''}`;
      if (!unsupported.has(kind)) {
        unsupported.add(kind);
        logger.use.warn(
          `[laya] ${kind} 的消息不带机器人账号，所在会话也没有记下（适配器没有填 selfId），这类消息一律按后备判定只回点名；` +
            '要让它们照常回复，把它们移出生效范围，或切到 trigger-policy',
        );
      }
      return fallback('没有机器人账号');
    }
    if (!caps.memory.present) {
      goDown(t('noMemory'));
      return fallback('memory 缺席');
    }
    const mem = caps.memory.use;
    if (circuitOpen()) return fallback('侧车熔断中');
    // 只在判定时记：启动时插件逐个登记，本插件可能短暂被选中，那时不判定消息
    if (unmanageable) {
      goDown(t('notManaged', { problem: unmanageable }));
      return fallback('启动不了侧车');
    }
    if (managed && !sidecar) {
      requestSidecar?.();
      return fallback('侧车启动中');
    }
    // 托管的侧车没就绪：不发请求。首次启动是正常过程，不算不可用；重启中的原因已在退出时记下
    const state = sidecar?.state;
    if (state?.kind === 'starting') return fallback(state.restarts === 0 ? '侧车启动中' : '侧车重启中');
    if (state?.kind === 'waiting') return fallback('侧车重启中');

    const sid = message.sessionId;
    // 窗口是这一条之前最近 historyRows 条 user / assistant 且正文是字符串的行：这一条一到就记进了聊天记录的，截到它之前
    // （它本身与判定期间之后到的话已在历史里）
    const history = await recentBefore(mem, sid, { before: message.recordedAt, limit: cfg.historyRows, keep: isRow });
    // 当前消息与归档用同一个 buildIncomingContent 拼、说话人按同一个 speakerOf 给。带附件的先等这句的识别落定（识别完或失败；一条
    // 消息的识别由媒体服务限时，出错由它记告警），看了内容再判；识别一到就已开始，这里命中同一次。两边仍可能不一致（识别出错、文件描述
    // 晚写入等），由运行期自检计数
    if (caps.media.present && message.attachments?.length) {
      await caps.media.use.processMessage(message).catch(() => {});
    }
    // 描述没写回的（识别出错、媒体服务不在）不计入：前者由自检汇总的「缺附件描述」反映
    const pointerOnly = imagesPointerOnly(message);
    if (pointerOnly !== undefined) {
      recentImages.push(pointerOnly);
      if (recentImages.length > IMAGE_WINDOW) recentImages.shift();
    }
    // 等历史、附件或响应时侧车可能已退出，迟到的结果不参与下一进程的熔断计数。
    if (sidecar?.state !== state) return fallback('侧车重启中');
    if (circuitOpen()) return fallback('侧车熔断中');
    const cur = buildIncomingContent(
      message,
      speakerOf(message, { sessionManager: sm, authority: caps.authority.present ? caps.authority.use : undefined }),
    );
    // 字符串里的孤代理换成 U+FFFD：侧车的分词器不接受孤代理（整条回 422 bad_text 只能兜底，更早的侧车回 500，
    // 计入熔断）；历史行经库往返后本来也是 U+FFFD。自检记的仍是换之前的 cur，与归档事件带的原文同一口径
    const body = JSON.stringify(
      {
        rows: history.map(toRow),
        cur,
        curUserId: message.userId,
        // 与历史行同一口径：昵称缺失时回落 userId（归档时的 name），训练导出同样如此
        curNick: str(message.nickname) ?? getMessageName(message.userId),
        replyTo: message.replyTo ? { userId: message.replyTo.userId, nickname: message.replyTo.nickname } : null,
        selfId,
        // 超过侧车上限的名字不发（截断后的名字会误换正文），超出个数的取前面的：别名在前，人设按服务解析顺序
        selfNames: names.filter(n => [...n].length <= MAX_SELF_NAME_LENGTH).slice(0, MAX_SELF_NAMES),
      },
      (_key, value: unknown) => (typeof value === 'string' ? toWellFormedText(value) : value),
    );
    // 超过侧车上限不发请求、不计失败：侧车不读体就回 413 并关连接，一部分请求在客户端表现为连接错误而非 413。
    // 不截断行来压体积：侧车的发言人编号与截断都基于完整窗口，改窗口会偏离训练口径。窗口里的大行要滚出
    // 窗口才恢复，期间这个会话每条都走兜底，记 info 让用户看得到
    const bytes = Buffer.byteLength(body);
    if (bytes > MAX_BODY_BYTES) {
      logger.use.info(
        `[laya] 请求体 ${bytes} 字节超过侧车上限 ${MAX_BODY_BYTES}，本条按后备判定只回点名 | session=${sid}`,
      );
      return fallback('请求体超限');
    }
    // 确实要发请求才记：在此之前兜底与超限的判定不参与自检
    selfCheck.record(message, cur);

    // 发请求并读完响应体，整体落在同一个超时窗口内（只限响应头的话，迟迟不发体的对端会绕过超时）；本插件停用、停机时同样停下
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), cfg.timeoutMs);
    let status: number;
    let text: string;
    try {
      const res = await caps.network.use.fetchFixed(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        signal: AbortSignal.any([controller.signal, caps.lifecycle.use.signal]),
      });
      status = res.status;
      text = await res.text();
    } catch (err) {
      // 停用、停机时中止不是侧车的故障：不计失败
      if (caps.lifecycle.use.signal.aborted) return fallback('已中止');
      if (sidecar?.state !== state) return fallback('侧车重启中');
      fail(controller.signal.aborted ? t('timeout', { ms: cfg.timeoutMs }) : textOf(err));
      return fallback('侧车请求失败');
    } finally {
      clearTimeout(timer);
    }

    if (sidecar?.state !== state) return fallback('侧车重启中');
    // 422：这条消息不适合交给模型（系统通知、空消息等）；413：请求体超限（发前已按上限判过，这里兜底）。
    // 侧车本身正常，不计失败，失败计数清零；这条没有经过推理，不算成功的判定，不清除判定不可用
    if (status === 422 || status === 413) {
      failures = 0;
      return fallback(`侧车 ${status}${errorCode(text)}`);
    }
    if (status < 200 || status >= 300) {
      fail(`HTTP ${status}${errorCode(text)}`);
      return fallback('侧车请求失败');
    }
    let parsed: { logit?: unknown; threshold?: unknown; version?: unknown };
    try {
      parsed = JSON.parse(text) ?? {};
    } catch {
      fail(t('notJson'));
      return fallback('侧车请求失败');
    }
    const logit = parsed.logit;
    const cutoff = threshold ?? parsed.threshold;
    if (!finite(logit)) {
      fail(t('badLogit'));
      return fallback('侧车请求失败');
    }
    if (!finite(cutoff)) {
      fail(t('badThreshold'));
      return fallback('侧车请求失败');
    }
    healthy();
    return { speak: logit >= cutoff, logit, threshold: cutoff, version: str(parsed.version) ?? '?' };
  }

  // ===== inbound:trigger 相位：要不要开口 =====
  // 由 plugin-gateway 在 inbound:command 之后、inbound:flow 之前触发。放行的消息写好 triggerType，
  // 交给 flow 相位做节流硬闸（immediate 穿透冷却与限速）。
  caps.hooks.use.middleware(INBOUND_PHASE.TRIGGER, async (data, next) => {
    // 不是生效的触发插件：什么都不做（不请求、不识别、不归档），交给生效者或往下走
    if (!isActiveTrigger(data, caps.trigger, selfId)) return next();
    const { message, chat } = data;
    // 内部注入（闲置触发、定时任务、workflow）都带 source（网关不给聊天窗口），不经判定、不改 triggerType；从别的平台往
    // 房间里插话（owner 从 WebUI 往群里发）同样直接放行
    if (!chat || fromElsewhere(message, caps.sessionManager)) return next();

    // 生效范围外直接放行；必须在禁言关键词之前，否则群聊的关键词会作用到私聊等范围外的会话
    const sid = message.sessionId;
    const { audience, threshold } = fields.get(sid, { platform: message.platform });
    if (!audienceIncludes(audience, chat.multiParty)) return next();

    const flow = caps.flowControl.present ? caps.flowControl.use : undefined;
    // 禁言期：放行给 flow 相位吞掉并归档；不再识别禁言关键词，避免缩短平台禁言
    if (flow?.isMuted(sid)) return next();

    // 禁言关键词：设置自禁言，吞掉本条
    if (hitsMuteKeyword(message, cfg.muteKeywords)) {
      logger.use.info(`[laya] mute 关键词命中 → swallow + setMuted(${cfg.muteTimeSeconds}s): ${sid}`);
      flow?.setMuted(sid, cfg.muteTimeSeconds, message.platform);
      await archiveSwallowed(message, caps.messageArchive, logger.use, '[laya]');
      return; // swallow
    }

    // 预设了 immediate 的（指令服务的接着走）已定为点名她，要她开口：不问模型
    if (message.triggerType === 'immediate') return next();

    const names = botNames(cfg.triggerNames, message);
    const addressed = isAddressed(message, names, cfg);

    const started = Date.now();
    let verdict: Verdict;
    try {
      verdict = await judge(message, addressed, names, threshold);
    } catch (err) {
      // 取历史失败等意外：本条兜底，不计侧车失败
      logger.use.warn(`[laya] 判定异常，本条按后备判定只回点名: ${err}`);
      verdict = { speak: addressed, fallback: '判定异常' };
    }
    // 判定日志：不含正文与昵称，带到达序号；带图的写明图当时有描述还是只有引用
    const detail =
      'fallback' in verdict
        ? `后备判定=${verdict.fallback}`
        : `logit=${verdict.logit.toFixed(3)} | 阈值=${verdict.threshold} | 版本=${verdict.version}`;
    logger.use.debug(
      `[laya] 判定${arrivalTag(message)} | session=${sid} | speak=${verdict.speak} | addressed=${addressed} | ${detail}` +
        `${imageNote(message)} | 耗时=${Date.now() - started}ms`,
    );

    if (!verdict.speak) {
      await archiveSwallowed(message, caps.messageArchive, logger.use, '[laya]');
      return; // swallow
    }
    markTriggered(message, addressed);
    await next();
  });

  // ----- 诊断：侧车状态 -----

  /** 探一次侧车的 /health，超时同单次请求；signal 中止时随之停下（这时的 error 是中止原因） */
  async function probe(signal: AbortSignal): Promise<{ version: string } | { error: string }> {
    try {
      const res = await caps.network.use.fetchFixed(`${cfg.endpoint}/health`, {
        signal: AbortSignal.any([AbortSignal.timeout(cfg.timeoutMs), signal]),
      });
      const text = await res.text();
      if (!res.ok) return { error: `HTTP ${res.status}${errorCode(text)}` };
      const health = JSON.parse(text);
      if (health?.ok !== true) return { error: 'health.ok !== true' };
      return { version: str(health.version) ?? '?' };
    } catch (err) {
      return { error: `${err}` };
    }
  }

  caps.doctor.use.registerCheck({
    id: 'trigger.laya',
    category: 'service',
    async run(): Promise<CheckResult> {
      const current = winner();
      const detail = `endpoint=${cfg.endpoint}${managed ? `; sidecarDir=${managed.dir}` : ''}`;
      const result = (level: CheckResult['level'], message: TextRef): CheckResult => ({
        id: 'trigger.laya',
        category: 'service',
        level,
        message,
        detail,
      });
      // 不生效时不判定、不启动侧车进程，侧车在不在都不影响回复：不检查
      if (current?.id !== selfId) {
        return result('ok', current ? t('inactive', { label: current.use.label }) : t('inactiveNone'));
      }
      if (managed && !sidecar) return result('ok', t('active', { parts: t('onDemand') }));
      // 当前判定不了的原因（报 error）与要留意的情况（报 warn）
      const problems: TextRef[] = [];
      const notes: TextRef[] = [];
      const state = sidecar?.state;
      let online: TextRef | undefined;
      if (unmanageable) problems.push(t('notManaged', { problem: unmanageable }));
      else if (state?.kind === 'starting' || state?.kind === 'waiting') {
        const now = Date.now();
        if (state.kind === 'waiting') {
          const wait = Math.max(0, Math.ceil((state.until - now) / 1000));
          problems.push(t('restarting', { reason: state.reason, wait, count: state.restarts }));
        } else if (state.restarts > 0) {
          problems.push(t('restartingFor', { seconds: Math.round((now - state.since) / 1000), count: state.restarts }));
        } else {
          notes.push(t('starting', { seconds: Math.round((now - state.since) / 1000) }));
        }
      } else {
        const health = await probe(caps.lifecycle.use.signal);
        // 停用、停机时中止不是连不上：抛中止原因
        caps.lifecycle.use.signal.throwIfAborted();
        if ('error' in health) problems.push(t('unreachable', { error: health.error }));
        else online = t(state?.kind === 'ready' ? 'onlineManaged' : 'online', { version: health.version });
        if (state?.kind === 'external') notes.push(t('external'));
      }
      // down 在别处会被改写：取成常量，下面借 stale 收窄类型才成立
      const reason = down;
      if (!caps.memory.present) problems.push(t('memoryAbsent'));
      if (reason !== undefined && circuitOpen()) problems.push(t('unavailable', { reason }));
      const parts =
        problems.length > 0 ? [t('fallbackNote', { problems: textClauses(problems) })] : online ? [online] : [];
      parts.push(...notes);
      // down 只由成功的判定清除（422 / 413 不算）：眼下没有故障，但还没有请求确认恢复。探活正常不代表
      // /v1/score 正常，照实报成上次的故障
      const stale = problems.length === 0 && reason !== undefined;
      if (stale) parts.push(t('stale', { reason }));
      // 近期带图消息大多只有图片指针：模型判定带图消息时不知道图里是什么
      const pointerOnlyCount = recentImages.filter(Boolean).length;
      const blind = pointerOnlyCount >= POINTER_ONLY_WARN;
      if (blind) parts.push(t('blind', { total: recentImages.length, count: pointerOnlyCount }));
      // 判定不了会让群里只回点名，报 error；其余要留意的报 warn
      const level = problems.length > 0 ? 'error' : notes.length > 0 || stale || blind ? 'warn' : 'ok';
      return result(level, t('active', { parts: textClauses(parts) }));
    },
  });

  // 启动日志写全局层；按会话设的另在各层
  const global = fields.get();
  logger.use.info(
    `[laya] 已启用 (生效范围=${global.audience}, 阈值=${global.threshold ?? '侧车'}, endpoint=${cfg.endpoint}, ` +
      `侧车=${managed ? `托管 ${managed.dir}` : cfg.externalSidecar ? '外部启动' : '启动不了'})`,
  );
}
