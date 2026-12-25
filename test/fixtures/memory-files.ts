import { join } from 'node:path';
import { type StorageService, storage } from '../../packages/api-storage/src/index.js';
import { type App, provide } from '../../packages/core/src/index.js';
import { webStream } from './web-stream.js';

/** 文件表：键是完整 URI；文本以字符串存，二进制以字节存 */
export type MemoryFiles = Map<string, string | Uint8Array>;

const notFound = (uri: string) => Object.assign(new Error(`ENOENT: ${uri}`), { code: 'ENOENT' });
const sizeOf = (value: string | Uint8Array) =>
  typeof value === 'string' ? Buffer.byteLength(value) : value.byteLength;

/** 内存替身从自己的 readFile 取字节，保留各自的读取记录和时序。 */
export async function memoryReadStream(this: Pick<StorageService, 'readFile' | 'stat'>, uri: string) {
  return { stream: webStream([await this.readFile(uri)]), stat: await this.stat(uri) };
}

/**
 * 内存 storage（不分根，按完整 URI 存）：读写、列目录、stat、按前缀删目录；不存在的一律抛 ENOENT。
 * 目录不单独存，有文件在它下面就算存在。给了数据目录 `dataDir` 时另认 `data:/` 的地址换成本机路径
 * （`<dataDir>/state/...`，与本机存储插件定的位置相同）：给自己按路径打开文件的插件（只追加的记录）用，那些文件落在磁盘上。
 */
export function memoryStorage(files: MemoryFiles, dataDir?: string): StorageService {
  const under = (uri: string) => `${uri.replace(/\/+$/, '')}/`;
  return {
    createReadStream: memoryReadStream,
    // 不给编码时交回纯 Uint8Array（契约只承诺它），不交 Buffer：靠 Buffer 方法的消费方在用例里就会坏
    async readFile(uri: string, encoding?: 'utf-8' | 'utf8') {
      const value = files.get(uri);
      if (value === undefined) throw notFound(uri);
      const bytes = Buffer.from(value);
      return encoding ? bytes.toString(encoding) : new Uint8Array(bytes);
    },
    async writeFile(uri: string, data: string | Uint8Array) {
      files.set(uri, typeof data === 'string' ? data : new Uint8Array(data));
    },
    async stat(uri: string) {
      const value = files.get(uri);
      const name = uri.split('/').pop() ?? '';
      if (value !== undefined) return { name, path: uri, uri, isDirectory: false, size: sizeOf(value) };
      if ([...files.keys()].some(k => k.startsWith(under(uri)))) {
        return { name, path: uri, uri, isDirectory: true, size: 0 };
      }
      throw notFound(uri);
    },
    async list(uri: string) {
      const base = under(uri);
      const entries = new Map<string, { isDirectory: boolean; size: number }>();
      for (const [key, value] of files) {
        if (!key.startsWith(base)) continue;
        const [head, ...rest] = key.slice(base.length).split('/');
        entries.set(
          head,
          rest.length > 0 ? { isDirectory: true, size: 0 } : { isDirectory: false, size: sizeOf(value) },
        );
      }
      if (entries.size === 0) throw notFound(uri);
      return {
        path: uri,
        entries: [...entries].map(([name, e]) => ({
          name,
          path: `${base}${name}`,
          uri: `${base}${name}`,
          isDirectory: e.isDirectory,
          size: e.size,
          mtime: '',
          ext: '',
        })),
      };
    },
    async delete(uri: string) {
      const hits = [...files.keys()].filter(k => k === uri || k.startsWith(under(uri)));
      if (hits.length === 0) throw notFound(uri);
      for (const key of hits) files.delete(key);
    },
    ...(dataDir === undefined
      ? {}
      : {
          async resolveLocalPath(uri: string) {
            if (!uri.startsWith('data:/')) throw new Error(`内存 storage 只给 data 根的本机路径: ${uri}`);
            return join(dataDir, 'state', uri.slice('data:/'.length));
          },
        }),
  } as unknown as StorageService;
}

/** 在根上登记一个空的内存 storage：给把 storage 声明成必需的插件（如管理界面），用例不看它存了什么 */
export function provideMemoryStorage(app: App): void {
  app.bind({ provide }).provide.use(storage, memoryStorage(new Map()));
}
