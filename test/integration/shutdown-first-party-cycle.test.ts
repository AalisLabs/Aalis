import { describe, expect, it } from 'vitest';
import { agent as agentService } from '../../packages/api-agent/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { App, type Logger } from '../../packages/core/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import commandsPlugin from '../../packages/plugin-commands/src/index.js';
import gatewayPlugin from '../../packages/plugin-gateway/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { createMockLLMPlugin } from '../fixtures/mock-llm.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// 第一方插件之间互为 optional 依赖是常态（agent 用 session-manager 解析会话配置，session-manager 用
// agent 中止回合）。关闭的先后只看 required：互为 optional 的同时关、彼此没有先后，也不该在每次正常停机时告警；
// 告警留给 required 依赖互相等的情形。

function recordingLogger(lines: string[]): Logger {
  const logger: Logger = {
    debug() {},
    info() {},
    warn: (...args: unknown[]) => void lines.push(args.map(String).join(' ')),
    error: (...args: unknown[]) => void lines.push(args.map(String).join(' ')),
    child: () => logger,
  };
  return logger;
}

describe('标准第一方组合的关停', () => {
  it('互为 optional 依赖的插件正常停机，不报依赖互相等', async () => {
    const lines: string[] = [];
    const app = new App({ logLevel: 'error', logger: recordingLogger(lines) });
    await registerHubs(app);
    await app.plugin(createMockLLMPlugin({ responses: [{ content: 'ok' }] }));
    await app.plugin(memoryInMemoryPlugin);
    await app.plugin(messageArchivePlugin, { debugLogs: false });
    await app.plugin(gatewayPlugin, {});
    await app.plugin(commandsPlugin, {});
    await app.plugin(sessionManagerPlugin, {});
    await app.plugin(agentPlugin, { systemPrompt: 'test bot', preferredModel: '' });
    await pluginsSettled(app);
    for (const id of ['@aalis/plugin-agent', '@aalis/plugin-session-manager', '@aalis/plugin-gateway']) {
      expect(app.plugins.getPlugin(id)?.state, id).toBe('active');
    }

    await app.stop();

    expect(lines.filter(line => line.includes('互相等'))).toEqual([]);
  });

  it('停机时还在进行的一轮以 aborted 落定，停机等到它', async () => {
    const lines: string[] = [];
    const app = new App({ logLevel: 'error', logger: recordingLogger(lines) });
    await registerHubs(app);
    await app.plugin(createMockLLMPlugin({ latencyMs: 180, responses: [{ content: 'should-not-land' }] }));
    await app.plugin(memoryInMemoryPlugin);
    await app.plugin(messageArchivePlugin, { debugLogs: false });
    await app.plugin(gatewayPlugin, {});
    await app.plugin(commandsPlugin, {});
    await app.plugin(agentPlugin, { systemPrompt: 'test bot', preferredModel: '' });
    await app.plugin(sessionManagerPlugin, {});
    await pluginsSettled(app);
    for (const id of ['@aalis/plugin-agent', '@aalis/plugin-session-manager']) {
      expect(app.plugins.getPlugin(id)?.state, id).toBe('active');
    }

    const host = app.bind({ hooks, agent: agentService });
    const outcomes: string[] = [];
    host.hooks.use.middleware('agent:turn:after', async (data, next) => {
      await next();
      outcomes.push(data.outcome);
    });

    const turn = host.agent.use.handleMessage({
      content: 'in-flight',
      sessionId: 'fp:stop-abort',
      platform: 'test',
      userId: 'u1',
      sessionType: 'private',
    });
    await new Promise<void>(r => setTimeout(r, 40));
    await app.stop();
    const atStop = [...outcomes];
    await turn;

    expect(lines.filter(line => line.includes('互相等'))).toEqual([]);
    expect(atStop, '停机返回时这一轮已经落定').toEqual(['aborted']);
    expect(outcomes).toEqual(['aborted']);
  });
});
