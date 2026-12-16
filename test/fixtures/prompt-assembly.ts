import { assemblePromptContributions as assemble } from '../../packages/plugin-agent/src/prompt-assembly.js';

type Args = Parameters<typeof assemble>;

/** 直接组装贡献时，夹具不单独标记历史消息。 */
export function assemblePromptContributions(
  caps: Args[0],
  data: Omit<Args[1], 'history'>,
  inputs: Args[2],
  opts?: Args[3],
) {
  return assemble(caps, { ...data, history: new Set() }, inputs, opts);
}
