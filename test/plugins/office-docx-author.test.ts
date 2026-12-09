import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { reach } from '../../packages/api-reach/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { type RegisteredTool, tools } from '../../packages/api-tools/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import office from '../../packages/plugin-office/src/index.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { localDeps } from '../fixtures/local-deps.js';
import { registerNetwork } from '../fixtures/network.js';
import { toolContext } from '../fixtures/tool-call.js';
import { readZipEntries } from '../fixtures/zip-entries.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// Word 文档没给作者时，作者写应用的显示名：宿主经 host-paths 给出，不提供时按缺省。工具登记与存储是替身
// ════════════════════════════════════════════════════════════

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

/** 激活 office，建一个文档、不给作者就保存，返回文档属性里的作者；给了 displayName 时宿主提供 host-paths */
async function savedCreator(displayName?: string): Promise<string | undefined> {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  if (displayName !== undefined)
    provideHostPaths(app, join(tmpdir(), 'office-docx-author-unused'), undefined, 'zz', displayName);
  const host = app.bind({ provide });
  const registered = new Map<string, Omit<RegisteredTool, 'pluginName'>>();
  host.provide.use(tools, {
    register(tool: Omit<RegisteredTool, 'pluginName'>) {
      registered.set(tool.definition.function.name, tool);
      return () => {};
    },
    registerGroup: () => () => {},
  } as never);
  let written: Buffer | undefined;
  const deps = localDeps('/w', {
    writeFile: async (path: string, data: string | Buffer) => {
      written = data as Buffer;
      return path;
    },
  });
  host.provide.use(reach, deps.reach);
  host.provide.use(storage, deps.storage as never);
  await registerNetwork(app);
  await app.plugins.register(office, {});
  const call = async (name: string, args: Record<string, unknown>) => {
    const tool = registered.get(name);
    if (!tool) throw new Error(`${name} 没有登记`);
    return (await tool.handler(args, toolContext({ sessionId: 's', selection: undefined }))) as string;
  };
  const { docId } = JSON.parse(await call('doc_create', { filename: 'a.docx' }));
  await call('doc_save', { docId });
  if (!written) throw new Error('doc_save 未写盘');
  const [core] = readZipEntries(written, /^docProps\/core\.xml$/);
  return /<dc:creator>([^<]*)<\/dc:creator>/.exec(core)?.[1];
}

describe('Word 文档的默认作者', () => {
  it('宿主给了显示名：作者写它', async () => {
    expect(await savedCreator('示例应用')).toBe('示例应用');
  });

  it('宿主不提供 host-paths：作者按缺省的显示名', async () => {
    expect(await savedCreator()).toBe('Aalis');
  });
});
