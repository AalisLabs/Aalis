import type { UserIdentity } from '@aalis/api-authority';
import {
  LIMITS,
  listDestinations,
  type SiteFile,
  sitePathProblem,
  WORK_NAME,
  type WorksSite,
} from '@aalis/api-publish';
import type { BoundWebui } from '@aalis/api-webui';
import { TextError, type TextRef } from '@aalis/schema-i18n';
import { t } from './texts.js';
import { checkedSite, type Entries, managedSite, type Preferred } from './webui.js';

type Batch = {
  owner: string;
  name: string;
  destination: string;
  identity: string;
  expectedVersion: string | null;
  files: Map<string, { chunks: Buffer[]; size: number }>;
  total: number;
  expires: number;
  /** 批次在发布期间没有空闲计时器。 */
  timer?: NodeJS.Timeout;
};
const TTL = 10 * 60_000;
const CHUNK = 512 * 1024;
const MAX_BATCHES = 8;

const requiredString = (label: TextRef) => ({ type: 'string', label, required: true }) as const;
const destinationField = requiredString(t('destinationId'));
const nameField = requiredString(t('workName'));
const identityField = requiredString(t('destinationIdentity'));
const versionField = { type: 'string', label: t('currentVersion') } as const;
const uploadIdField = requiredString(t('uploadId'));
const pathField = requiredString(t('filePath'));

function ownerKey(owner: UserIdentity): string {
  return `${owner.platform}\0${owner.userId}`;
}
function decode(base64: string): Buffer {
  if (
    base64.length > Math.ceil(CHUNK / 3) * 4 + 4 ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(base64)
  ) {
    throw new TextError(t('badChunk'));
  }
  const bytes = Buffer.from(base64, 'base64');
  if (bytes.length === 0 || bytes.length > CHUNK) throw new TextError(t('badChunkSize'));
  return bytes;
}

/** 浏览器目录选择页；暂存仅在进程内，按 owner 与随机上传 ID 隔离，确认发布前空闲十分钟过期。 */
export function createUploadPage(webui: BoundWebui, entries: Entries, preferred: Preferred): () => void {
  let closed = false;
  const batches = new Map<string, Batch>();
  const discard = (id: string, batch: Batch) => {
    clearTimeout(batch.timer);
    batches.delete(id);
  };
  const extend = (batch: Batch) => {
    batch.timer!.refresh();
    batch.expires = Date.now() + TTL;
  };
  const reap = () => {
    const now = Date.now();
    for (const [id, batch] of batches) if (batch.timer && batch.expires < now) discard(id, batch);
  };
  const own = (id: string, owner: UserIdentity) => {
    reap();
    const batch = batches.get(id);
    if (!batch || batch.owner !== ownerKey(owner)) throw new TextError(t('uploadGone'));
    if (!batch.timer) throw new TextError(t('uploadFinishing'));
    return batch;
  };
  const checkPath = (path: string, site?: WorksSite) => {
    const problem = sitePathProblem(path, site);
    if (problem) throw new TextError(t('pathProblem', { path, problem }));
  };
  const writable = (input: { uploadId: string; path: string }, owner: UserIdentity) => {
    const batch = own(input.uploadId, owner);
    checkPath(input.path, entries().find(entry => entry.id === batch.destination)?.use);
    return batch;
  };
  const destination = (id: string, identity: string) =>
    checkedSite(entries, id, identity, () => new TextError(t('destinationReplaced')));
  webui.definePage({
    key: 'works-upload',
    title: t('uploadTitle'),
    icon: 'upload',
    placement: 'plugin',
    frame: { module: import.meta.url },
    sources: {
      destinations: { data: () => listDestinations(entries(), preferred()) },
      current: {
        input: { destination: destinationField, name: nameField },
        async data({ input }) {
          const target = managedSite(entries, input.destination);
          if (!target) throw new TextError(t('destinationUnavailable'));
          return { identity: target.management.identity, work: await target.management.get(input.name) };
        },
      },
    },
    actions: {
      begin: {
        label: t('beginLabel'),
        effect: 'write',
        input: { name: nameField, destination: destinationField, identity: identityField, version: versionField },
        async handler({ input, ctx }) {
          if (!WORK_NAME.test(input.name)) throw new TextError(t('badWorkName'));
          const { management } = destination(input.destination, input.identity);
          const current = await management.get(input.name);
          const expectedVersion = input.version || null;
          if ((current?.version ?? null) !== expectedVersion) throw new TextError(t('versionChangedReload'));
          if (closed) throw new TextError(t('uploadClosed'));
          reap();
          if (batches.size >= MAX_BATCHES) throw new TextError(t('tooManyUploads'));
          const id = crypto.randomUUID();
          batches.set(id, {
            owner: ownerKey(ctx.caller),
            name: input.name,
            destination: input.destination,
            identity: input.identity,
            expectedVersion,
            files: new Map(),
            total: 0,
            timer: setTimeout(() => batches.delete(id), TTL).unref(),
            expires: Date.now() + TTL,
          });
          return id;
        },
      },
      append: {
        label: t('appendLabel'),
        effect: 'write',
        input: {
          uploadId: uploadIdField,
          path: pathField,
          offset: { type: 'number', label: t('offset'), integer: true, min: 0, required: true },
          data: { type: 'textarea', label: t('chunk'), required: true },
        },
        handler({ input, ctx }) {
          const batch = writable(input, ctx.caller);
          const file = batch.files.get(input.path);
          if ((file?.size ?? 0) !== input.offset) throw new TextError(t('badOffset'));
          if (!file && batch.files.size >= LIMITS.files) throw new TextError(t('tooManyFiles', { max: LIMITS.files }));
          const bytes = decode(input.data);
          if (batch.total + bytes.length > LIMITS.bytes)
            throw new TextError(t('tooLarge', { max: LIMITS.bytes / 1024 / 1024 }));
          if (file) {
            file.chunks.push(bytes);
            file.size += bytes.length;
          } else batch.files.set(input.path, { chunks: [bytes], size: bytes.length });
          batch.total += bytes.length;
          extend(batch);
        },
      },
      empty: {
        label: t('emptyLabel'),
        effect: 'write',
        input: { uploadId: uploadIdField, path: pathField },
        handler({ input, ctx }) {
          const batch = writable(input, ctx.caller);
          if (batch.files.has(input.path)) throw new TextError(t('fileRepeated'));
          if (batch.files.size >= LIMITS.files) throw new TextError(t('tooManyFiles', { max: LIMITS.files }));
          batch.files.set(input.path, { chunks: [], size: 0 });
          extend(batch);
        },
      },
      cancelUpload: {
        label: t('cancelLabel'),
        effect: 'write',
        input: { uploadId: uploadIdField },
        handler({ input, ctx }) {
          const batch = own(input.uploadId, ctx.caller);
          discard(input.uploadId, batch);
        },
      },
      publish: {
        label: t('publishLabel'),
        effect: 'destructive',
        confirm: t('publishConfirm'),
        input: {
          uploadId: uploadIdField,
          destination: destinationField,
          identity: identityField,
          name: nameField,
          version: versionField,
        },
        async handler({ input, ctx }) {
          const batch = own(input.uploadId, ctx.caller);
          if (
            batch.destination !== input.destination ||
            batch.identity !== input.identity ||
            batch.name !== input.name ||
            batch.expectedVersion !== (input.version || null)
          )
            throw new TextError(t('confirmMismatch'));
          clearTimeout(batch.timer);
          delete batch.timer;
          try {
            const current = await destination(batch.destination, batch.identity).management.get(batch.name);
            if (!batches.has(input.uploadId)) throw new TextError(t('uploadExpired'));
            const { site, management } = destination(batch.destination, batch.identity);
            if ((current?.version ?? null) !== batch.expectedVersion) throw new TextError(t('versionChangedReupload'));
            if (!batch.files.has('index.html')) throw new TextError(t('missingIndex'));
            const files: SiteFile[] = [...batch.files].map(([path, { chunks, size }]) => {
              checkPath(path, site);
              return { path, bytes: Buffer.concat(chunks, size) };
            });
            const { url } = await management.publish(batch.name, files, batch.expectedVersion);
            return t('published', { name: batch.name, url });
          } finally {
            batches.delete(input.uploadId);
          }
        },
      },
    },
  });
  return () => {
    closed = true;
    for (const [id, batch] of batches) discard(id, batch);
  };
}
