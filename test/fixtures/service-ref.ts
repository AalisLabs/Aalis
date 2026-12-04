import { createHash } from 'node:crypto';
import type { BoundDoctor, DoctorService } from '../../packages/api-doctor/src/index.js';
import type { Events } from '../../packages/api-events/src/index.js';
import { type SessionAttachmentsService, sessionAttachmentsUri } from '../../packages/api-media/src/index.js';
import type { LifecycleCap, Logger, ServiceSelection, ServiceView } from '../../packages/core/src/index.js';
import { getMediaRuntime } from '../../packages/plugin-media/src/runtime.js';
import type { MediaServiceCaps } from '../../packages/plugin-media/src/service.js';
import { detectMediaFormat } from '../../packages/util-file-signature/src/index.js';

/** 缺席的业务句柄：访问成员即抛错，与真实句柄选不到提供者时一样（then 不转发，可以 await） */
function absent<P>(): P {
  return new Proxy(
    {},
    {
      get: (_, key) => {
        if (key === 'then' || typeof key === 'symbol') return undefined;
        throw Object.assign(new Error('无提供者'), { name: 'ServiceUnavailableError' });
      },
    },
  ) as P;
}

/** 选择层桩：entries 里第一家是选中的那一家，业务句柄就是实例本身；不传即无提供者 */
export function ref<P>(
  entries: (Omit<ServiceView<P>, 'priority'> & { priority?: number })[] = [],
): ServiceSelection<P> {
  return {
    list: () =>
      entries.map((e, i) => ({
        id: e.contextId,
        label: e.label,
        priority: e.priority ?? 0,
        selected: i === 0,
        basis: i === 0 ? 'rank' : undefined,
        use: e.instance,
      })),
    use: entries[0]?.instance ?? absent<P>(),
    present: entries.length > 0,
    follow: () => () => {},
    watch: () => () => {},
  };
}

/**
 * 会话附件服务的替身：只有 write，地址是 `attachments:/<会话目录>/<种类>.<内容哈希>.<扩展名>`（扩展名按文件头认，认不出是
 * bin），内容写进媒体运行时的存储（用例经 setMediaRuntime 换的那一份），写失败原样抛出
 */
export function mediaRuntimeAttachments(): SessionAttachmentsService {
  return {
    async write(sessionId, file) {
      const hash = createHash('sha256').update(file.bytes).digest('hex').slice(0, 16);
      const uri = `${sessionAttachmentsUri(sessionId)}/${file.kind}.${hash}.${detectMediaFormat(file.bytes)?.ext ?? 'bin'}`;
      await getMediaRuntime().storage.writeFile(uri, Buffer.from(file.bytes));
      return uri;
    },
  } as Partial<SessionAttachmentsService> as SessionAttachmentsService;
}

/**
 * MediaServiceImpl 的能力桩：模型、语音识别与记忆没有提供者；事件只收下发出的、不转给谁；激活一直不中止；会话附件是
 * {@link mediaRuntimeAttachments}
 */
export function emptyMediaCaps(logger: Logger): MediaServiceCaps {
  return {
    logger: fixedRef(logger),
    llm: ref(),
    asr: ref(),
    memory: ref(),
    lifecycle: fixedRef({ signal: new AbortController().signal } as LifecycleCap),
    events: fixedRef({ emit: async () => {} } as unknown as Events),
    attachments: fixedRef(mediaRuntimeAttachments()),
  };
}

/** 只有一家（或缺席）的选择层 */
export function fixedRef<P>(current: P | undefined): ServiceSelection<P> {
  return ref(current === undefined ? [] : [{ instance: current, contextId: 'fixed' }]);
}

/** doctor 选择层替身：没有 doctor，登记的检查项只收下（要验检查项得经真实 App 装上 plugin-doctor） */
export function absentDoctor(): ServiceSelection<BoundDoctor> {
  const bound = Object.assign(Object.create(absent<DoctorService>()) as BoundDoctor, { registerCheck: () => () => {} });
  return { ...ref<BoundDoctor>(), use: bound };
}
