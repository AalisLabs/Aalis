import { expect, it } from 'vitest';
import type { ChatModelRequest } from '../../packages/api-llm/src/index.js';
import { ResponsesClient } from '../../packages/plugin-llm-openai-account/src/responses.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 带回的输出条目里没有解析不了的参数：一次回复没写完就停下（response.incomplete）时，最后那次函数调用的参数可能断在半路，写进
// replay 的换成 {}，与 agent 换掉 toolCalls 里的一致；写全的参数与别的条目原样带回。账号与网络是替身，不发真实请求
// ════════════════════════════════════════════════════════════

it.each([
  ['写到一半', '{"text":"很长'],
  ['一个字没写', ''],
])('最后那次函数调用的参数%s：交出的 toolCalls 照原样，带回下一次请求的换成 {}，别的条目原样', async (_, cut) => {
  const bodies: Array<{ input: unknown[] }> = [];
  const call = (n: number, args: string, status: string) => ({
    type: 'function_call',
    id: `fc_${n}`,
    call_id: `call_${n}`,
    name: 'write_note',
    arguments: args,
    status,
  });
  const reasoning = { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'enc' };
  const written = call(1, '{ "text": "短" }', 'completed');
  const output = [reasoning, written, call(2, cut, 'incomplete')];
  const event = {
    type: 'response.incomplete',
    response: { output, incomplete_details: { reason: 'max_output_tokens' } },
  };
  const signal = new AbortController().signal;
  const client = new ResponsesClient(
    { signal, token: async () => ({ token: 'zz-token', clientId: 'zz-client' }) } as never,
    {
      fetchFixed: async (_url: unknown, init: { body: string }) => {
        bodies.push(JSON.parse(init.body));
        return new Response(`data: ${JSON.stringify(event)}\n\n`);
      },
    } as never,
    silentLogger(),
    signal,
    () => ({ timeout: 60 }),
  );
  const ask: ChatModelRequest = { messages: [{ role: 'user', content: '记下来' }] };

  const reply = await client.chat('m', ask, undefined);
  expect(reply.toolCalls?.map(tc => tc.function.arguments)).toEqual(['{ "text": "短" }', cut]);

  const replayed = { role: 'assistant' as const, content: '', replay: reply.replay };
  await client.chat('m', { messages: [...ask.messages, replayed] }, undefined);
  expect(bodies[1].input.slice(1)).toEqual([reasoning, written, call(2, '{}', 'incomplete')]);
});
