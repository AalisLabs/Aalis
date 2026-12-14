import { describe, expect, it } from 'vitest';
import { parseLocal } from '../../packages/cli/src/commands.js';

// ════════════════════════════════════════════════════════════
// 客户端自己处理的指令：一行以 /new、/resume 或 /continue 这三个词开头才是，其余（别的斜杠指令、只是以它们开头的词）照原样
// 发给实例。/new 与 /continue 不带参数；/resume 不带参数是列出会话，带一个是接回它（编号或会话 id）；多出来的参数写用法
// ════════════════════════════════════════════════════════════

describe('客户端自己处理的指令', () => {
  it.each([
    ['/new', { name: 'new' }],
    ['  /new  ', { name: 'new' }],
    ['/resume', { name: 'resume' }],
    ['/resume 2', { name: 'resume', target: '2' }],
    ['/resume  webui-abc ', { name: 'resume', target: 'webui-abc' }],
    ['/new 帮我写个脚本', { name: 'usage' }],
    ['/new\n第二行', { name: 'usage' }],
    ['/resume 2 3', { name: 'usage' }],
    ['/continue', { name: 'continue' }],
    [' /continue ', { name: 'continue' }],
    ['/continue 接着说', { name: 'usage' }],
  ])('%j', (line, expected) => {
    expect(parseLocal(line)).toEqual(expected);
  });

  it.each([
    '   ',
    '/help',
    '/newer',
    '/resumes 2',
    '/continued',
    '/stop',
    '你好 /new',
    '/session.set llm x',
  ])('%j 不属于本地指令', line => {
    expect(parseLocal(line)).toBeUndefined();
  });
});
