import { Buffer } from 'node:buffer';
import { afterEach, describe, expect, it } from 'vitest';
import { llm } from '../../packages/api-llm/src/index.js';
import { media as mediaService } from '../../packages/api-media/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { processService } from '../../packages/api-process/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { App, definePlugin, provide } from '../../packages/core/src/index.js';
import media from '../../packages/plugin-media/src/index.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { visionLLM } from '../fixtures/service-ref.js';
import { sessionTableManager } from '../fixtures/session-table.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 识图的提示只带这条消息、引用与最近前文，不带发送者的用户画像：识图如实描述图，结合画像理解是她的事（她读到描述时
// 本来就有这个人的画像）；直接读画像的存储还绕过了画像自己的规则，过期不再注入的近况也会带上。识图替身截下交给它的上下文
// ════════════════════════════════════════════════════════════

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

describe('plugin-media: 识图不带发送者画像', () => {
  it('识图提示不带发送者的画像（最近前文照带，配置用默认）', async () => {
    const app = new App({ logger: silentLogger() });
    apps.push(app);
    await registerHubs(app);
    const host = app.bind({ provide, memory, media: mediaService });
    host.provide.use(processService, {} as never);
    host.provide.use(sessionManager, sessionTableManager([]));
    host.provide.use(storage, {
      async readFile(uri: string) {
        throw Object.assign(new Error(`ENOENT: ${uri}`), { code: 'ENOENT' });
      },
      async writeFile() {},
      async delete() {},
    } as never);
    await registerNetwork(app);
    await app.plugins.register(memoryInMemory);
    const prompts: string[] = [];
    const eye = visionLLM('zz/vision', req => {
      prompts.push(String(req.messages[0].content));
      return '<描述>';
    });
    await app.plugins.register(
      definePlugin({
        name: 'zz',
        uses: { provide },
        apply({ provide }) {
          provide.use(llm, eye.instance, { entryId: eye.contextId });
        },
      }),
    );
    await app.plugins.register(media, { visionModel: { provider: 'zz', model: 'vision' } });
    if (app.plugins.getPlugin(media.name)?.state !== 'active') throw new Error('plugin-media 未激活');
    await host.memory.use.saveMetadata('user:profile', 'onebot:u1', {
      facts: [{ id: 'f1', text: '<画像事实>', temporality: 'permanent', observedAt: 1, updatedAt: 1 }],
      updatedAt: 1,
    });
    await host.memory.use.saveMessage('onebot:g1', { role: 'user', content: '<前文>', timestamp: 1 });

    await host.media.use.processMessage({
      content: '看这个',
      sessionId: 'onebot:g1',
      platform: 'onebot',
      userId: 'u1',
      attachments: [{ kind: 'image', data: `data:image/png;base64,${Buffer.from('png-sender').toString('base64')}` }],
    });

    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('<前文>');
    expect(prompts[0]).not.toContain('<画像事实>');
    expect(prompts[0]).not.toContain('发送者画像');
  });

  it('配置里没有 senderContext', () => {
    expect((media.configSchema as unknown as Record<string, unknown>).senderContext).toBeUndefined();
  });
});
