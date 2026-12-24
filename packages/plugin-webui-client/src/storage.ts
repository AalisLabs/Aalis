// 浏览器存储：界面偏好（栏的收起、外观的选择）与本标签页的界面状态只经这里读写，值是 JSON。偏好存在本浏览器（localStorage）；
// 本标签页的（tab，sessionStorage）整页重载之后还在，关掉标签页就没了，别的标签页看不到。图片存进 IndexedDB：localStorage
// 只收字符串，各项加起来只有几 MB。
// 隐私模式与部分封装会禁用存储，读写失败一律按没存过处理，页面照常可用。
// 键都加前缀 aalis.；首帧主题脚本（public/theme.js）在打包的脚本之前执行，直接读 aalis.appearance。

const PREFIX = 'aalis.';

/** 存在哪：本浏览器，或本标签页 */
type Place = 'local' | 'tab';

const storageOf = (place: Place): Storage => (place === 'tab' ? sessionStorage : localStorage);

/** 读出存过的值；没存过、存坏了、存储不可用时为 undefined。取出的值由调用方按形状校验 */
export function readStored(key: string, place: Place = 'local'): unknown {
  try {
    const raw = storageOf(place).getItem(PREFIX + key);
    return raw === null ? undefined : JSON.parse(raw);
  } catch {
    return undefined;
  }
}

/** 存一个值；value 为 undefined 时删掉 */
export function writeStored(key: string, value: unknown, place: Place = 'local'): void {
  try {
    if (value === undefined) storageOf(place).removeItem(PREFIX + key);
    else storageOf(place).setItem(PREFIX + key, JSON.stringify(value));
  } catch {
    // 存不了只是下次打开时不记得，这次照常生效
  }
}

const RECORDS = 'records';

/** 在 IndexedDB 的记录表上做一步，写进去了才算做完；存储不可用、存不下时抛错 */
async function onRecords(mode: IDBTransactionMode, step: (records: IDBObjectStore) => IDBRequest): Promise<unknown> {
  const opening = indexedDB.open('aalis');
  opening.onupgradeneeded = () => opening.result.createObjectStore(RECORDS);
  const database = await new Promise<IDBDatabase>((resolve, reject) => {
    opening.onsuccess = () => resolve(opening.result);
    opening.onerror = () => reject(opening.error);
  });
  try {
    return await new Promise((resolve, reject) => {
      const transaction = database.transaction(RECORDS, mode);
      const request = step(transaction.objectStore(RECORDS));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = () => reject(transaction.error);
    });
  } finally {
    database.close();
  }
}

/** 读出存过的图片，规矩同 {@link readStored} */
export const readRecord = (key: string): Promise<unknown> =>
  onRecords('readonly', records => records.get(key)).catch(() => undefined);

/** 存一张图片，交回存下了没有；value 为 undefined 时删掉。图片大，存不下不是稀罕事，由调用方说出来 */
export const writeRecord = (key: string, value: Blob | undefined): Promise<boolean> =>
  onRecords('readwrite', records => (value ? records.put(value, key) : records.delete(key))).then(
    () => true,
    () => false,
  );
