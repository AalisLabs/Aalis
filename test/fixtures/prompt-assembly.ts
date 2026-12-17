import { assemblePromptContributions as assemble } from '../../packages/plugin-agent/src/prompt-assembly.js';

type Args = Parameters<typeof assemble>;

/** 直接组装贡献：不单独标记历史消息；tools 是这一轮给模型的工具名，不给时有各贡献点名叫她调的那两个 */
export function assemblePromptContributions(
  caps: Args[0],
  {
    tools = ['load_skill', 'read_uploaded_file'],
    ...data
  }: Omit<Args[1], 'history' | 'tools'> & { tools?: readonly string[] },
  inputs: Args[2],
  opts?: Args[3],
) {
  const definitions = tools.map(name => ({
    type: 'function' as const,
    function: { name, description: '', parameters: { type: 'object' as const, properties: {} } },
  }));
  return assemble(caps, { ...data, history: new Set(), tools: definitions }, inputs, opts);
}
