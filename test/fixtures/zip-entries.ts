import { inflateRawSync } from 'node:zlib';

/** 从 zip 里取出文件名匹配的条目（经中央目录定位，只处理 store / deflate 两种压缩方式） */
export function readZipBuffers(zip: Buffer, match: RegExp): Buffer[] {
  const eocd = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = zip.readUInt16LE(eocd + 10);
  let p = zip.readUInt32LE(eocd + 16);
  const out: Buffer[] = [];
  for (let i = 0; i < count; i++) {
    const method = zip.readUInt16LE(p + 10);
    const size = zip.readUInt32LE(p + 20);
    const nameLen = zip.readUInt16LE(p + 28);
    const extraLen = zip.readUInt16LE(p + 30);
    const commentLen = zip.readUInt16LE(p + 32);
    const local = zip.readUInt32LE(p + 42);
    const name = zip.toString('utf8', p + 46, p + 46 + nameLen);
    if (match.test(name)) {
      const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
      const raw = zip.subarray(start, start + size);
      out.push(method === 8 ? inflateRawSync(raw) : raw);
    }
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

export function readZipEntries(zip: Buffer, match: RegExp): string[] {
  return readZipBuffers(zip, match).map(bytes => bytes.toString('utf8'));
}
