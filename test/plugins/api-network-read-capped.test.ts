import { Buffer } from 'node:buffer';
import { expect, it } from 'vitest';
import { readCapped } from '../../packages/api-network/src/index.js';

// ════════════════════════════════════════════════════════════
// readCapped：边读边计地读完应答的正文。超过上限就断开、交回 undefined，断开失败不改这个结论；没有正文是零字节；
// 读的途中出错原样抛出。应答是内存里的流，不联网
// ════════════════════════════════════════════════════════════

/** 依次给出 chunks、给完收尾的应答；cancel 是断开时调的 */
function answer(chunks: Uint8Array[], cancel?: () => void): Response {
  const rest = [...chunks];
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        const next = rest.shift();
        if (next) controller.enqueue(next);
        else controller.close();
      },
      cancel,
    }),
  );
}

it('正好等于上限：按先后拼好交回，不断开', async () => {
  let cancelled = false;
  const res = answer([new Uint8Array([1, 2]), new Uint8Array([3, 4])], () => {
    cancelled = true;
  });
  expect(await readCapped(res, 4)).toEqual(Buffer.from([1, 2, 3, 4]));
  expect(cancelled).toBe(false);
});

it('多一个字节：断开，交回 undefined', async () => {
  let cancelled = false;
  // 后面跟着空块：流还没完，断开看得到；多出来的只有一个字节
  const res = answer([new Uint8Array(4), new Uint8Array(1), new Uint8Array(0), new Uint8Array(0)], () => {
    cancelled = true;
  });
  expect(await readCapped(res, 4)).toBeUndefined();
  expect(cancelled).toBe(true);
});

it('没有正文：零字节', async () => {
  expect(await readCapped(new Response(null, { status: 204 }), 4)).toEqual(Buffer.alloc(0));
});

it('读到一半对方断开：抛出断开的原因，不把读到的一截当成全部', async () => {
  let sent = false;
  const res = new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent) controller.error(new Error('zz-断流'));
        else controller.enqueue(new Uint8Array(1));
        sent = true;
      },
    }),
  );
  await expect(readCapped(res, 4)).rejects.toThrow('zz-断流');
});

it('超过上限而断开失败：照样交回 undefined', async () => {
  const res = answer([new Uint8Array(5)], () => {
    throw new Error('zz-断不开');
  });
  expect(await readCapped(res, 4)).toBeUndefined();
});
