import { afterEach, describe, expect, it } from 'vitest';
import type {} from '../../packages/api-agent/src/index.js';
import { type HookContextMap, hooks } from '../../packages/api-hooks/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { App } from '../../packages/core/src/index.js';
import toolSearch from '../../packages/plugin-tool-search/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { toolRequest } from '../fixtures/tool-call.js';
import { silentLogger } from '../helpers/silent-logger.js';

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

describe('stable tool dispatch', () => {
  it('keeps provider tools fixed and executes only discovered, selected real tools', async () => {
    const app = new App({ logger: silentLogger() });
    apps.push(app);
    await registerHubs(app);
    await app.plugins.register(sessionValuesPlugin({}));
    await app.plugins.register(toolsPlugin);
    await app.plugins.register(toolSearch, { maxDirectTools: 1 });
    const host = app.bind({ hooks, tools });
    const service = host.tools.use;
    let calls = 0;
    for (const name of ['safe_one', 'safe_two'])
      service.register({
        definition: {
          type: 'function',
          function: { name, description: name, parameters: { type: 'object', properties: {} } },
        },
        policy: { level: 0, confirm: false },
        handler: async () => {
          calls++;
          return name;
        },
      });
    const selection = { groups: ['*'], switches: {} };
    const visible = async (messages: HookContextMap['agent:llm:before']['messages']) => {
      const data: HookContextMap['agent:llm:before'] = {
        messages,
        tools: service.getDefinitions({ selection, sessionId: 'one' }),
        acceptsImages: false,
        sessionId: 'one',
      };
      await host.hooks.use.run('agent:llm:before', data, async () => {});
      return data.tools.map(def => def.function.name);
    };
    const names = await visible([]);
    expect(names).toEqual(['search_tools', 'dispatch_tool']);
    const result = await service.execute(
      'search_tools',
      { query: 'safe_one' },
      toolRequest({ sessionId: 'one', selection }),
    );
    const history = [
      {
        role: 'assistant' as const,
        content: null,
        toolCalls: [{ id: 's', type: 'function' as const, function: { name: 'search_tools', arguments: '{}' } }],
      },
      { role: 'tool' as const, content: result.content, toolCallId: 's' },
    ];
    expect(await visible(history)).toEqual(names);
    const second = await service.execute(
      'search_tools',
      { query: 'safe' },
      toolRequest({ sessionId: 'one', selection }),
    );
    const tail = [
      ...history,
      {
        role: 'assistant' as const,
        content: null,
        toolCalls: [{ id: 't', type: 'function' as const, function: { name: 'search_tools', arguments: '{}' } }],
      },
      { role: 'tool' as const, content: second.content, toolCallId: 't' },
    ];
    const view: HookContextMap['agent:llm:before'] = {
      messages: tail,
      tools: service.getDefinitions({ selection, sessionId: 'one' }),
      acceptsImages: false,
      sessionId: 'one',
    };
    await host.hooks.use.run('agent:llm:before', view, async () => {});
    expect(view.messages[1].content).toBe(history[1].content);
    expect(view.messages[1].content).toContain('parameters');
    const latest = JSON.parse(view.messages[3].content ?? '{}') as {
      tools: Array<{ name: string; parameters?: unknown }>;
    };
    expect(latest.tools.find(tool => tool.name === 'safe_one')?.parameters).toBeUndefined();
    expect(latest.tools.find(tool => tool.name === 'safe_two')?.parameters).toBeDefined();
    const third = await service.execute(
      'search_tools',
      { query: 'safe_two' },
      toolRequest({ sessionId: 'one', selection }),
    );
    const prefix = JSON.stringify(tail);
    const thirdHistory = [
      ...tail,
      {
        role: 'assistant' as const,
        content: null,
        toolCalls: [{ id: 'u', type: 'function' as const, function: { name: 'search_tools', arguments: '{}' } }],
      },
      { role: 'tool' as const, content: third.content, toolCallId: 'u' },
    ];
    const thirdView: HookContextMap['agent:llm:before'] = {
      messages: thirdHistory,
      tools: service.getDefinitions({ selection, sessionId: 'one' }),
      acceptsImages: false,
      sessionId: 'one',
    };
    await host.hooks.use.run('agent:llm:before', thirdView, async () => {});
    expect(thirdView.tools.map(def => def.function.name)).toEqual(names);
    expect(JSON.stringify(thirdView.messages.slice(0, tail.length))).toBe(prefix);
    const thirdDetails = JSON.parse(third.content) as { tools: Array<{ parameters?: unknown }> };
    expect(thirdDetails.tools[0].parameters).toBeDefined();
    const context = toolRequest({ sessionId: 'one', selection });
    const before: HookContextMap['agent:tool:before'] = {
      name: 'dispatch_tool',
      args: { name: 'safe_one', args: {} },
      toolCallContext: context,
    };
    await host.hooks.use.run('agent:tool:before', before, async () => {});
    expect(before.name).toBe('safe_one');
    expect((await service.execute(before.name, before.args, context)).content).toBe('safe_one');
    expect(calls).toBe(1);
    service.register({
      definition: {
        type: 'function',
        function: { name: 'restricted', description: 'restricted', parameters: { type: 'object', properties: {} } },
      },
      policy: { level: 2, confirm: true },
      handler: async () => {
        calls++;
        return 'should-not-run';
      },
    });
    await service.execute('search_tools', { query: 'restricted' }, context);
    const restricted: HookContextMap['agent:tool:before'] = {
      name: 'dispatch_tool',
      args: { name: 'restricted', args: {} },
      toolCallContext: context,
    };
    await host.hooks.use.run('agent:tool:before', restricted, async () => {});
    expect(restricted.name).toBe('restricted');
    expect((await service.execute(restricted.name, restricted.args, context)).content).toContain('未安装权限插件');
    expect(calls).toBe(1);
    expect((await service.execute('dispatch_tool', { name: 'safe_one', args: {} }, context)).content).toContain(
      '只能由 agent',
    );
    const denied = toolRequest({ sessionId: 'one', selection: { groups: [], switches: { safe_one: 'off' } } });
    const deniedBefore: HookContextMap['agent:tool:before'] = {
      name: 'dispatch_tool',
      args: { name: 'safe_one', args: {} },
      toolCallContext: denied,
    };
    await host.hooks.use.run('agent:tool:before', deniedBefore, async () => {});
    expect((await service.execute(deniedBefore.name, deniedBefore.args, denied)).content).toContain('未找到');
    expect(calls).toBe(1);
    await expect(
      host.hooks.use.run(
        'agent:tool:before',
        {
          name: 'dispatch_tool',
          args: { name: 'never_found', args: {} },
          toolCallContext: context,
        },
        async () => {},
      ),
    ).rejects.toThrow('尚未在此会话发现');
    const other = toolRequest({ sessionId: 'other', selection });
    await expect(
      host.hooks.use.run(
        'agent:tool:before',
        {
          name: 'dispatch_tool',
          args: { name: 'safe_one', args: {} },
          toolCallContext: other,
        },
        async () => {},
      ),
    ).rejects.toThrow('尚未在此会话发现');
    expect(calls).toBe(1);
  });

  it('一页放不进单条结果的上限时，只有给出的工具算已发现，没给的到下一页连同参数定义给出', async () => {
    const app = new App({ logger: silentLogger() });
    apps.push(app);
    await registerHubs(app);
    await app.plugins.register(sessionValuesPlugin({}));
    await app.plugins.register(toolsPlugin);
    await app.plugins.register(toolSearch, { maxDirectTools: 1 });
    const { hooks: hub, tools: service } = app.bind({ hooks, tools });
    for (const name of ['safe_one', 'safe_two'])
      service.use.register({
        definition: {
          type: 'function',
          function: { name, description: name, parameters: { type: 'object', properties: {} } },
        },
        policy: { level: 0, confirm: false },
        handler: async () => name,
      });
    const context = toolRequest({ sessionId: 'one', selection: { groups: ['*'], switches: {} }, resultMaxTokens: 1 });
    const search = async (offset: number) => {
      const { content } = await service.use.execute('search_tools', { query: 'safe', offset }, context);
      return JSON.parse(content).tools as Array<{ name: string; parameters?: unknown }>;
    };
    const dispatch = (name: string) =>
      hub.use.run(
        'agent:tool:before',
        { name: 'dispatch_tool', args: { name, args: {} }, toolCallContext: context },
        async () => {},
      );

    const [given, ...more] = await search(0);
    expect(more).toEqual([]);
    const rest = given.name === 'safe_one' ? 'safe_two' : 'safe_one';
    await dispatch(given.name);
    await expect(dispatch(rest)).rejects.toThrow('尚未在此会话发现');
    expect(await search(1)).toEqual([
      { name: rest, description: rest, parameters: { type: 'object', properties: {} } },
    ]);
    await dispatch(rest);
  });
});
