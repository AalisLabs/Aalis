import type { CommandService } from '../../packages/api-commands/src/index.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';

/** 一条指令怎么做：交回 'next' 的接着当普通的话往下走 */
type Run = (message: IncomingMessage) => unknown;

/**
 * 替指令服务：网关在指令相位走到底之后问它这一条是什么，认得出的由它执行。on 登记正文是 content 的（或判为真的）指令，queued 为真的
 * 排队，后登记的先认；交回撤回它的函数。没有登记的，斜杠开头的认不出，别的是普通的话
 */
export function fakeCommands() {
  const entries: Array<{ matches(content: string): boolean; run: Run; queued: boolean }> = [];
  const find = (content: string) => entries.find(entry => entry.matches(content));
  const on = (content: string | ((content: string) => boolean), run: Run, { queued = false } = {}) => {
    const matches = typeof content === 'string' ? (said: string) => said === content : content;
    const entry = { matches, run, queued };
    entries.unshift(entry);
    return () => void entries.splice(entries.indexOf(entry), 1);
  };
  const service: Pick<CommandService, 'recognize' | 'execute'> = {
    recognize: ({ content }) => {
      const found = find(content);
      if (found) return found.queued ? 'queued' : 'immediate';
      return content.startsWith('/') ? 'unknown' : 'talk';
    },
    execute: async message => (await find(message.content)?.run(message)) !== 'next',
  };
  return { on, service: service as CommandService };
}
