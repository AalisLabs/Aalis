import { describe, expect, it } from 'vitest';
import ollamaPlugin from '../../packages/plugin-llm-ollama/src/index.js';
import type { Message } from '../../packages/schema-message/src/index.js';
import { providerFixture } from '../fixtures/llm-provider.js';

// ════════════════════════════════════════════════════════════
// 本地模型的模板多半把各处的 system 合成一段写在最前面，llama3.1、mistral 这几种还只在最后一条是 user（或工具结果）时才写出
// 「轮到助手」，mistral 连 system 与工具定义也只写在最后那条 user 里。所以开头之外的 system 写成 user 的一段，首尾各一行标签。
// 三条请求路径（整段、流式、带音频走的兼容接口）都核请求体。fetch 用替身，不连本机的 Ollama。
// ════════════════════════════════════════════════════════════

const { start, sendBoth } = providerFixture();

type Sent = { path: string; messages: Array<{ role: string; content: unknown }> };

async function boot() {
  const sent: Sent[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname: path } = new URL(String(input));
    if (path === '/api/tags') return Response.json({ models: [{ name: 'zz-m:1' }] });
    if (path === '/api/show') return Response.json({ capabilities: ['completion', 'audio'] });
    const body = JSON.parse(String(init?.body)) as { stream?: boolean; messages: Sent['messages'] };
    sent.push({ path, messages: body.messages });
    if (path !== '/api/chat')
      return Response.json({ choices: [{ message: { content: '好' }, finish_reason: 'stop' }] });
    const done = { message: { role: 'assistant', content: '好' }, done: true };
    return body.stream ? new Response(`${JSON.stringify(done)}\n`) : Response.json(done);
  }) as typeof fetch;
  const { model } = await start(ollamaPlugin, { baseUrl: 'https://example.invalid' });
  return { model: model('zz-m:1'), sent };
}

const shape = ({ messages }: Sent) => messages.map(({ role, content }) => [role, content]);

const HEAD: Message[] = [
  { role: 'system', content: '人设' },
  { role: 'system', content: '知识' },
];
const MATERIAL: Message = { role: 'system', content: '现在是晚上', metadata: { injector: 'zz/time' } };

describe('plugin-llm-ollama：开头之外的 system 写成 user 的一段', () => {
  it('输入之后的材料：开头的两条照旧，材料首尾带标签；整段与流式一样', async () => {
    const { model, sent } = await boot();
    await sendBoth(model, {
      messages: [
        ...HEAD,
        { role: 'user', content: '早' },
        { role: 'assistant', content: '早上好' },
        { role: 'user', content: '晚上呢' },
        MATERIAL,
      ],
    });
    expect(sent.map(s => s.path)).toEqual(['/api/chat', '/api/chat']);
    for (const each of sent) {
      expect(shape(each)).toEqual([
        ['system', '人设'],
        ['system', '知识'],
        ['user', '早'],
        ['assistant', '早上好'],
        ['user', '晚上呢'],
        ['user', '[系统提示]\n现在是晚上\n[系统提示结束]'],
      ]);
    }
  });

  it('没有历史的指令轮（子代理的第一轮）：指令块与它之后的材料是 user，不并进开头', async () => {
    const { model, sent } = await boot();
    const task: Message = {
      role: 'system',
      content: '任务：查一下',
      metadata: { injector: 'cross-session-delegation' },
    };
    await model.chat({ messages: [...HEAD, task, MATERIAL] });
    expect(shape(sent[0])).toEqual([
      ['system', '人设'],
      ['system', '知识'],
      ['user', '[系统提示]\n任务：查一下\n[系统提示结束]'],
      ['user', '[系统提示]\n现在是晚上\n[系统提示结束]'],
    ]);
  });

  it('历史里的平台通知先归一成带种类标签的 system，同样写成 user；空白的不写', async () => {
    const { model, sent } = await boot();
    await model.chat({
      messages: [
        ...HEAD,
        { role: 'user', content: '早' },
        { role: 'notice', content: '有人撤回了一条' },
        { role: 'system', content: ' ' },
        { role: 'user', content: '晚上呢' },
      ],
    });
    expect(shape(sent[0]).slice(2)).toEqual([
      ['user', '早'],
      ['user', '[系统提示]\n[系统通知] 有人撤回了一条\n[系统提示结束]'],
      ['user', '晚上呢'],
    ]);
  });

  it('只有开头的 system、没有别的：照旧', async () => {
    const { model, sent } = await boot();
    await model.chat({ messages: HEAD });
    expect(shape(sent[0])).toEqual([
      ['system', '人设'],
      ['system', '知识'],
    ]);
  });

  it('带音频的一轮走兼容接口：同一个写法', async () => {
    const { model, sent } = await boot();
    await model.chat({
      messages: [...HEAD, { role: 'user', content: '听听', audios: ['data:audio/wav;base64,AAAA'] }, MATERIAL],
    });
    expect(sent[0].path).toBe('/v1/chat/completions');
    expect(shape(sent[0]).slice(0, 2)).toEqual([
      ['system', '人设'],
      ['system', '知识'],
    ]);
    expect(shape(sent[0])[3]).toEqual(['user', '[系统提示]\n现在是晚上\n[系统提示结束]']);
  });
});
