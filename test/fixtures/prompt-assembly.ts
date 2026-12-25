import { assemblePromptContributions as assemble } from '../../packages/plugin-agent/src/prompt-assembly.js';
import { isDirectiveBlock } from '../../packages/schema-message/src/index.js';

type Args = Parameters<typeof assemble>;

/**
 * 直接组装贡献。最后一条对话是这一轮的输入，没有对话时是最后的指令块；它与它之后的算这一轮开头写的，之前的对话算历史。
 * tools 是这一轮给模型的工具名，不给时有各贡献点名叫她调的那两个
 */
export function assemblePromptContributions(
  caps: Args[0],
  {
    tools = ['load_skill', 'read_uploaded_file'],
    ...data
  }: Omit<Args[1], 'history' | 'opening' | 'tools'> & { tools?: readonly string[] },
  inputs: Args[2],
  opts?: Args[3],
) {
  const definitions = tools.map(name => ({
    type: 'function' as const,
    function: { name, description: '', parameters: { type: 'object' as const, properties: {} } },
  }));
  const { messages } = data;
  const at = messages.findLastIndex(m => m.role !== 'system' || isDirectiveBlock(m));
  const history = new Set(messages.slice(0, Math.max(0, at)).filter(m => m.role !== 'system'));
  return assemble(
    caps,
    { ...data, history, opening: new Set(at < 0 ? [] : messages.slice(at)), tools: definitions },
    inputs,
    opts,
  );
}
