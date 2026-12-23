import type { UserIdentity } from '@aalis/api-authority';
import { LIMITS, listDestinations, sitePathProblem, type WorksSite } from '@aalis/api-publish';
import type { BoundWebui } from '@aalis/api-webui';
import type { ProviderEntry } from '@aalis/core';
import { TextError, type TextRef, textLines } from '@aalis/schema-i18n';
import type { DraftBuild } from './drafts.js';
import { t } from './texts.js';
import { type Entries, type Preferred, siteEntry } from './webui.js';

type Batch = {
  owner: string;
  build: DraftBuild;
  /** 要传的文件：路径 → 清单里的大小与已收到的字节数 */
  files: Map<string, { size: number; received: number }>;
  expires: number;
  timer: NodeJS.Timeout;
};
const TTL = 10 * 60_000;
const CHUNK = 512 * 1024;
const MAX_BATCHES = 8;

const requiredString = (label: TextRef) => ({ type: 'string', label, required: true }) as const;
const destinationField = requiredString(t('destinationId'));
const nameField = requiredString(t('workName'));
const uploadIdField = requiredString(t('uploadId'));
const pathField = requiredString(t('filePath'));
/** 选好的文件：路径 → 字节数 */
const filesField = { type: 'map', label: t('fileListLabel'), required: true } as const;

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

/** 选好的这些文件发到 site 时不收的，一行一条；都收时为 undefined */
function fileProblems(files: Record<string, string>, site: WorksSite): TextRef | undefined {
  const paths = Object.keys(files);
  const sizes = Object.values(files).map(Number);
  if (paths.length > LIMITS.files) return t('tooManyFiles', { max: LIMITS.files });
  if (sizes.some(size => !Number.isInteger(size) || size < 0)) return t('badSize');
  const problems = paths.flatMap(path => {
    const problem = sitePathProblem(path, site);
    return problem === undefined ? [] : [t('pathProblem', { path, problem })];
  });
  if (!paths.includes('index.html')) problems.push(t('missingIndex'));
  if (sizes.reduce((sum, size) => sum + size, 0) > LIMITS.bytes)
    problems.push(t('tooLarge', { max: LIMITS.bytes / 1024 / 1024 }));
  return problems.length > 0 ? textLines(problems) : undefined;
}

/**
 * 浏览器目录选择页：选的文件夹传完就是一份稿子，预览与发布都在作品管理页。文件边传边写进稿子，没传完的不算稿子；
 * 按人与随机上传 ID 隔开，空闲十分钟丢掉
 */
export function createUploadPage(
  webui: BoundWebui,
  entries: Entries,
  preferred: Preferred,
  beginDraft: (entry: ProviderEntry<WorksSite>, name: string, people: readonly UserIdentity[]) => Promise<DraftBuild>,
): () => Promise<void> {
  let closed = false;
  const batches = new Map<string, Batch>();
  /** 传完了、正在存成稿子的 */
  const saving = new Set<Promise<unknown>>();
  /** 从登记里取下：之后的请求找不到它 */
  const take = (id: string, batch: Batch) => {
    clearTimeout(batch.timer);
    batches.delete(id);
    return batch.build;
  };
  /** 存成稿子，交回作品名；存不成的不留 */
  const save = async (batch: Batch) => {
    try {
      for (const [path, { size }] of batch.files) if (size === 0) await batch.build.add(path, Buffer.alloc(0));
      return (await batch.build.commit()).name;
    } catch (err) {
      await batch.build.discard();
      throw err;
    }
  };
  const extend = (batch: Batch) => {
    batch.timer.refresh();
    batch.expires = Date.now() + TTL;
  };
  const reap = () => {
    const now = Date.now();
    for (const [id, batch] of batches) if (batch.expires < now) void take(id, batch).discard();
  };
  const own = (id: string, owner: UserIdentity) => {
    reap();
    const batch = batches.get(id);
    if (!batch || batch.owner !== ownerKey(owner)) throw new TextError(t('uploadGone'));
    return batch;
  };
  const destination = (id: string) => {
    const entry = siteEntry(entries, id);
    if (!entry) throw new TextError(t('destinationUnavailable'));
    return entry;
  };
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
        data: async ({ input }) => ({ work: await destination(input.destination).use.management.get(input.name) }),
      },
    },
    actions: {
      check: {
        label: t('checkLabel'),
        effect: 'read',
        input: { destination: destinationField, files: filesField },
        handler: ({ input }) => fileProblems(input.files, destination(input.destination).use),
      },
      begin: {
        label: t('beginLabel'),
        effect: 'write',
        input: { name: nameField, destination: destinationField, files: filesField },
        async handler({ input, ctx }) {
          const entry = destination(input.destination);
          const problems = fileProblems(input.files, entry.use);
          if (problems) throw new TextError(problems);
          const build = await beginDraft(entry, input.name, [ctx.caller]);
          reap();
          if (closed) throw new TextError(t('uploadClosed'));
          if (batches.size >= MAX_BATCHES) throw new TextError(t('tooManyUploads'));
          const id = crypto.randomUUID();
          const batch: Batch = {
            owner: ownerKey(ctx.caller),
            build,
            files: new Map(
              Object.entries(input.files).map(([path, size]) => [path, { size: Number(size), received: 0 }]),
            ),
            timer: setTimeout(() => void take(id, batch).discard(), TTL).unref(),
            expires: Date.now() + TTL,
          };
          batches.set(id, batch);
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
        async handler({ input, ctx }) {
          const batch = own(input.uploadId, ctx.caller);
          const bytes = decode(input.data);
          const file = batch.files.get(input.path);
          if (!file || file.received !== input.offset || input.offset + bytes.length > file.size)
            throw new TextError(t('badOffset'));
          file.received += bytes.length;
          extend(batch);
          await batch.build.add(input.path, bytes);
        },
      },
      finish: {
        label: t('finishLabel'),
        effect: 'write',
        input: { uploadId: uploadIdField },
        async handler({ input, ctx }) {
          const batch = own(input.uploadId, ctx.caller);
          if ([...batch.files.values()].some(file => file.received < file.size))
            throw new TextError(t('uploadIncomplete'));
          take(input.uploadId, batch);
          const saved = save(batch);
          saving.add(saved);
          try {
            return t('uploadSaved', { name: await saved });
          } finally {
            saving.delete(saved);
          }
        },
      },
      cancelUpload: {
        label: t('cancelLabel'),
        effect: 'write',
        input: { uploadId: uploadIdField },
        handler({ input, ctx }) {
          return take(input.uploadId, own(input.uploadId, ctx.caller)).discard();
        },
      },
    },
  });
  return async () => {
    closed = true;
    await Promise.all([...batches].map(([id, batch]) => take(id, batch).discard()));
    // 等在存的存完：插件再起来时，没有 draft.json 的会被当成剩下的删掉
    await Promise.allSettled(saving);
  };
}
