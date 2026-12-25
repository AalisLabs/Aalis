// Messages API 的流式应答，照官方文档写的事件，供接入插件的用例当替身的回复

/** 一个流式事件写成 SSE：事件名与 data 里的 type 相同 */
export const frame = (event: Record<string, unknown>) =>
  `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`;
/** 几个流式事件写成的应答 */
export const sseResponse = (events: Array<Record<string, unknown>>) =>
  new Response(events.map(frame).join(''), { headers: { 'content-type': 'text/event-stream' } });

/** 一次回复的一块：流式给的写成逐段的列表 */
export type Block =
  | { type: 'text'; text: string[] }
  | { type: 'thinking'; thinking: string[]; signature: string }
  | { type: 'redacted_thinking'; data: string }
  | { type: 'tool_use'; id: string; name: string; json: string[] }
  | { type: 'fallback'; from: string; to: string };

/** 一次回复的全部事件：message_start、各块的开始、增量与结束、message_delta、message_stop */
export function replyEvents(
  blocks: Block[],
  end: { stop_reason: string; stop_details?: unknown } = { stop_reason: 'end_turn' },
  usage: { input?: number; write?: number; read?: number; output?: number; thinking?: number } = {},
): Array<Record<string, unknown>> {
  const events: Array<Record<string, unknown>> = [
    {
      type: 'message_start',
      message: {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: 'm',
        content: [],
        stop_reason: null,
        usage: {
          input_tokens: usage.input ?? 3,
          cache_creation_input_tokens: usage.write ?? 0,
          cache_read_input_tokens: usage.read ?? 0,
          output_tokens: 1,
        },
      },
    },
  ];
  for (const [index, block] of blocks.entries()) {
    const delta = (d: Record<string, unknown>) => events.push({ type: 'content_block_delta', index, delta: d });
    switch (block.type) {
      case 'text':
        events.push({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } });
        for (const text of block.text) delta({ type: 'text_delta', text });
        break;
      case 'thinking':
        events.push({
          type: 'content_block_start',
          index,
          content_block: { type: 'thinking', thinking: '', signature: '' },
        });
        for (const thinking of block.thinking) delta({ type: 'thinking_delta', thinking });
        delta({ type: 'signature_delta', signature: block.signature });
        break;
      case 'redacted_thinking':
        events.push({ type: 'content_block_start', index, content_block: block });
        break;
      case 'tool_use':
        events.push({
          type: 'content_block_start',
          index,
          content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} },
        });
        for (const partial_json of block.json) delta({ type: 'input_json_delta', partial_json });
        break;
      case 'fallback':
        events.push({
          type: 'content_block_start',
          index,
          content_block: {
            type: 'fallback',
            from: { model: block.from },
            to: { model: block.to },
            trigger: { type: 'refusal', category: 'cyber' },
          },
        });
        break;
    }
    events.push({ type: 'content_block_stop', index });
  }
  events.push(
    {
      type: 'message_delta',
      delta: { stop_reason: end.stop_reason, stop_details: end.stop_details ?? null },
      usage: {
        output_tokens: usage.output ?? 2,
        ...(usage.thinking !== undefined && { output_tokens_details: { thinking_tokens: usage.thinking } }),
      },
    },
    { type: 'message_stop' },
  );
  return events;
}
