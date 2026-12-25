import { Readable } from 'node:stream';
import { ReadableStream as WebStream } from 'node:stream/web';

/**
 * 存储交出的读流（标准流）替身：给要交出的各块，或给一条 Node 读流（用例留着它看关没关）。有人读才向来源要下一块；
 * 给各块时读掉的量只取决于读它的一方，Node 读流自己另有缓冲。
 */
export function webStream(source: Readable | Iterable<unknown> | AsyncIterable<unknown>): ReadableStream<Uint8Array> {
  if (!(source instanceof Readable)) return WebStream.from(source) as ReadableStream<Uint8Array>;
  const chunks = source[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const { value, done } = await chunks.next();
        if (done) controller.close();
        else controller.enqueue(value);
      },
      // 来源一直不给下一块时也关得掉
      cancel: () => void source.destroy(),
    },
    { highWaterMark: 0 },
  );
}
