import {
  LIMITS,
  listDestinations,
  type SiteFile,
  sitePathProblem,
  WORK_NAME,
  type WorksSite,
} from '@aalis/api-publish';
import type { BoundWebui } from '@aalis/api-webui';
import type { ProviderEntry } from '@aalis/core';
import { t } from './texts.js';

type Entries = () => readonly ProviderEntry<WorksSite>[];
type Preferred = () => readonly (string | undefined)[];
type Owner = { platform: string; userId: string };
type Batch = {
  owner: string;
  name: string;
  destination: string;
  identity: string;
  expectedVersion: string | null;
  files: Map<string, Buffer[]>;
  sizes: Map<string, number>;
  total: number;
  expires: number;
  busy: boolean;
};
const TTL = 10 * 60_000;
const CHUNK = 512 * 1024;
const MAX_BATCHES = 8;

function ownerKey(owner: Owner): string {
  return `${owner.platform}\0${owner.userId}`;
}
function decode(base64: string): Buffer {
  if (
    base64.length > Math.ceil(CHUNK / 3) * 4 + 4 ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(base64)
  ) {
    throw new Error('文件分片不是有效的 base64，或超过 512 KB');
  }
  const bytes = Buffer.from(base64, 'base64');
  if (bytes.length === 0 || bytes.length > CHUNK) throw new Error('文件分片大小无效');
  return bytes;
}

/** 浏览器目录选择页；暂存仅在进程内，按 owner 与随机上传 ID 隔离，十分钟过期。 */
export function createUploadPage(webui: BoundWebui, entries: Entries, preferred: Preferred): void {
  const batches = new Map<string, Batch>();
  const timers = new Map<string, NodeJS.Timeout>();
  const discard = (id: string) => {
    batches.delete(id);
    const timer = timers.get(id);
    if (timer) clearTimeout(timer);
    timers.delete(id);
  };
  const extend = (id: string, batch: Batch) => {
    const prior = timers.get(id);
    if (prior) clearTimeout(prior);
    batch.expires = Date.now() + TTL;
    const timer = setTimeout(() => discard(id), TTL);
    timer.unref();
    timers.set(id, timer);
  };
  const reap = () => {
    const now = Date.now();
    for (const [id, batch] of batches) if (batch.expires < now) discard(id);
  };
  const own = (id: string, owner: Owner) => {
    reap();
    const batch = batches.get(id);
    if (!batch || batch.owner !== ownerKey(owner)) throw new Error('上传已过期或不属于当前用户，请重新选择目录');
    return batch;
  };
  /** 这一批的目的地（按登记 ID）：已不在时没有，只按共用规则判，发布时再核目的地 */
  const siteOf = (batch: Batch) => entries().find(entry => entry.id === batch.destination)?.use;
  const destination = (id: string, identity: string) => {
    const found = entries().filter(entry => entry.id === id);
    const management = found.length === 1 ? found[0].use.management : undefined;
    if (!management || management.identity !== identity) throw new Error('目的地已改变，请重新开始上传');
    return management;
  };
  webui.definePage({
    key: 'works-upload',
    title: t('uploadTitle'),
    icon: 'upload',
    placement: 'plugin',
    frame: { module: import.meta.url },
    sources: {
      destinations: { data: () => listDestinations(entries(), preferred()).filter(item => item.managed) },
      current: {
        input: {
          destination: { type: 'string', label: t('destinationId'), required: true },
          name: { type: 'string', label: t('workName'), required: true },
        },
        async data({ input }) {
          const found = entries().filter(entry => entry.id === input.destination);
          if (found.length !== 1 || !found[0].use.management) throw new Error('目的地不可用');
          return { identity: found[0].use.management.identity, work: await found[0].use.management.get(input.name) };
        },
      },
    },
    actions: {
      begin: {
        label: t('beginLabel'),
        effect: 'write',
        input: {
          name: { type: 'string', label: t('workName'), required: true },
          destination: { type: 'string', label: t('destinationId'), required: true },
          identity: { type: 'string', label: t('destinationIdentity'), required: true },
          version: { type: 'string', label: t('currentVersion') },
        },
        async handler({ input, ctx }) {
          reap();
          if (batches.size >= MAX_BATCHES) throw new Error('待发布上传过多，请稍后重试');
          if (!WORK_NAME.test(input.name)) throw new Error('作品名不合写法');
          const management = destination(input.destination, input.identity);
          const current = await management.get(input.name);
          const expectedVersion = input.version || null;
          if ((current?.version ?? null) !== expectedVersion) throw new Error('作品版本已变化，请刷新后重试');
          const id = crypto.randomUUID();
          const batch: Batch = {
            owner: ownerKey(ctx.caller),
            name: input.name,
            destination: input.destination,
            identity: input.identity,
            expectedVersion,
            files: new Map(),
            sizes: new Map(),
            total: 0,
            expires: Date.now() + TTL,
            busy: false,
          };
          batches.set(id, batch);
          extend(id, batch);
          return id;
        },
      },
      append: {
        label: t('appendLabel'),
        effect: 'write',
        input: {
          uploadId: { type: 'string', label: t('uploadId'), required: true },
          path: { type: 'string', label: t('filePath'), required: true },
          offset: { type: 'number', label: t('offset'), integer: true, min: 0, required: true },
          data: { type: 'textarea', label: t('chunk'), required: true },
        },
        handler({ input, ctx }) {
          const batch = own(input.uploadId, ctx.caller);
          if (batch.busy) throw new Error('上传正在完成');
          const problem = sitePathProblem(input.path, siteOf(batch));
          if (problem) throw new Error(`${input.path}：${problem}`);
          const size = batch.sizes.get(input.path) ?? 0;
          if (size !== input.offset) throw new Error('分片位置不连续，请重新上传');
          if (!batch.files.has(input.path) && batch.files.size >= LIMITS.files) throw new Error('文件数超过上限');
          const bytes = decode(input.data);
          if (batch.total + bytes.length > LIMITS.bytes) throw new Error('文件总量超过上限');
          batch.files.set(input.path, [...(batch.files.get(input.path) ?? []), bytes]);
          batch.sizes.set(input.path, size + bytes.length);
          batch.total += bytes.length;
          extend(input.uploadId, batch);
        },
      },
      empty: {
        label: t('emptyLabel'),
        effect: 'write',
        input: {
          uploadId: { type: 'string', label: t('uploadId'), required: true },
          path: { type: 'string', label: t('filePath'), required: true },
        },
        handler({ input, ctx }) {
          const batch = own(input.uploadId, ctx.caller);
          if (batch.busy) throw new Error('上传正在完成');
          const problem = sitePathProblem(input.path, siteOf(batch));
          if (problem) throw new Error(`${input.path}：${problem}`);
          if (batch.files.has(input.path)) throw new Error('文件已上传，请重新开始');
          if (batch.files.size >= LIMITS.files) throw new Error('文件数超过上限');
          batch.files.set(input.path, []);
          batch.sizes.set(input.path, 0);
          extend(input.uploadId, batch);
        },
      },
      cancelUpload: {
        label: t('cancelLabel'),
        effect: 'write',
        input: { uploadId: { type: 'string', label: t('uploadId'), required: true } },
        handler({ input, ctx }) {
          own(input.uploadId, ctx.caller);
          discard(input.uploadId);
        },
      },
      publish: {
        label: t('publishLabel'),
        effect: 'destructive',
        confirm: t('publishConfirm'),
        input: {
          uploadId: { type: 'string', label: t('uploadId'), required: true },
          destination: { type: 'string', label: t('destinationId'), required: true },
          identity: { type: 'string', label: t('destinationIdentity'), required: true },
          name: { type: 'string', label: t('workName'), required: true },
          version: { type: 'string', label: t('currentVersion') },
        },
        async handler({ input, ctx }) {
          const batch = own(input.uploadId, ctx.caller);
          if (
            batch.destination !== input.destination ||
            batch.identity !== input.identity ||
            batch.name !== input.name ||
            batch.expectedVersion !== (input.version || null)
          )
            throw new Error('确认内容与上传目标不一致');
          if (batch.busy) throw new Error('上传正在完成');
          batch.busy = true;
          try {
            const management = destination(batch.destination, batch.identity);
            const current = await management.get(batch.name);
            if ((current?.version ?? null) !== batch.expectedVersion) throw new Error('作品版本已变化，请重新上传');
            if (!batch.files.has('index.html')) throw new Error('根目录缺少 index.html');
            const files: SiteFile[] = [...batch.files].map(([path, chunks]) => ({
              path,
              bytes: Buffer.concat(chunks),
            }));
            const url = await management.publish(batch.name, files, batch.expectedVersion);
            discard(input.uploadId);
            return t('published', { name: batch.name, url });
          } catch (error) {
            discard(input.uploadId);
            throw error;
          }
        },
      },
    },
  });
}
