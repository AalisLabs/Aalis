import { execFile, spawn } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type RequestListener, type Server } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import {
  askPicks,
  createPrompter,
  ollamaHost,
  type Prompter,
  parseYesNo,
  probeOllama,
  validateNpmName,
} from '../../packages/create-aalis/src/cli.js';
import { parseYesNo as parsePluginYesNo } from '../../packages/create-aalis-plugin/src/cli.js';
import { resolveText, type TextRef } from '../../packages/schema-i18n/src/index.js';
import template from '../../packages/template/src/index.js';
import {
  CHAT_MODELS,
  defaultPicks,
  EMBEDDINGS,
  MEMORY_BACKENDS,
  PLATFORMS,
  VECTORSTORES,
} from '../../packages/template/src/plugins.js';
import { scaffoldPath } from '../fixtures/scaffold-npm.js';

// create-aalis 的提问流程：默认只问对话模型、接入平台与要不要语义记忆；--advanced 另问记忆后端、embedding 与向量库。
// 只问装哪些插件，选了要 key 的也不问 key。默认答案看本机有没有 Ollama。

const run = promisify(execFile);
/** 启动真 CLI 时系统语言固定为中文：LANG 定，清掉会盖过它的 LC_ALL 与 LC_MESSAGES */
const ZH_ENV = {
  ...process.env,
  LANG: 'zh_CN.UTF-8',
  LC_ALL: undefined,
  LC_MESSAGES: undefined,
  PATH: scaffoldPath(),
};
const cli = fileURLToPath(new URL('../../packages/create-aalis/src/cli.ts', import.meta.url));
const tsx = createRequire(import.meta.url).resolve('tsx');

const DEEPSEEK = '@aalis/plugin-llm-deepseek';
const OPENAI = '@aalis/plugin-llm-openai';
const CLAUDE = '@aalis/plugin-llm-anthropic';
const OLLAMA = '@aalis/plugin-llm-ollama';
const OPENAI_EMBEDDING = '@aalis/plugin-embedding-openai';
const OLLAMA_EMBEDDING = '@aalis/plugin-embedding-ollama';
const FLAT = '@aalis/plugin-vectorstore-flat';
const LANCEDB = '@aalis/plugin-vectorstore-lancedb';
const names = (options: ReadonlyArray<{ name: string }>) => options.map(o => o.name);
/** 提问照中文显示 */
const zh = (text: string | TextRef) => (typeof text === 'string' ? text : resolveText(text, ['zh-CN']));

interface Call {
  kind: 'choose' | 'chooseMany' | 'confirm';
  title: string;
  options?: string[];
  def?: unknown;
}

/** 按顺序回答：undefined 取默认；记下问了什么 */
function scripted(replies: unknown[] = []): { prompter: Prompter; calls: Call[] } {
  const calls: Call[] = [];
  const next = () => replies.shift();
  const prompter: Prompter = {
    language: 'zh-CN',
    text: async () => {
      throw new Error('提问流程不问文字');
    },
    choose: async (title, options, def) => {
      calls.push({ kind: 'choose', title: zh(title), options: names(options), def });
      const name = (next() as string | undefined) ?? def;
      return options.find(o => o.name === name)!;
    },
    chooseMany: async (title, options, defs) => {
      calls.push({ kind: 'chooseMany', title: zh(title), options: names(options), def: defs });
      return (next() as string[] | undefined) ?? [...defs];
    },
    order: async () => {
      throw new Error('提问流程不排序');
    },
    confirm: async (title, def) => {
      calls.push({ kind: 'confirm', title: zh(title), def });
      return (next() as boolean | undefined) ?? def;
    },
    close() {},
  };
  return { prompter, calls };
}

describe('默认流程的提问', () => {
  it('对话模型四选一：DeepSeek、OpenAI、Claude 与本机的 Ollama', () => {
    expect(names(CHAT_MODELS)).toEqual([DEEPSEEK, OPENAI, CLAUDE, OLLAMA]);
    expect(CHAT_MODELS.find(o => o.name === CLAUDE)?.label).toBe('Claude');
  });

  it('没探到 Ollama：问对话模型（默认 DeepSeek）、平台（默认 WebUI）、语义记忆（默认不要）', async () => {
    const { prompter, calls } = scripted();
    const picks = await askPicks(prompter, template, {
      tier: 'standard',
      advanced: false,
      ollama: false,
      lancedb: true,
    });
    expect(calls.map(c => c.kind)).toEqual(['choose', 'chooseMany', 'confirm']);
    expect(calls[0]).toMatchObject({ options: names(CHAT_MODELS), def: DEEPSEEK });
    expect(calls[1]).toMatchObject({
      options: names(PLATFORMS),
      def: ['@aalis/plugin-webui-server'],
    });
    expect(calls[2].def).toBe(false);
    expect(picks).toEqual(defaultPicks('standard', false));
  });

  it.each([
    DEEPSEEK,
    OPENAI,
    CLAUDE,
  ])('选了要 key 的 %s 不问 key；答「要」语义记忆又没有 Ollama 时用 OpenAI Embedding，同样不问 key', async chat => {
    const { prompter, calls } = scripted([chat, undefined, true]);
    const picks = await askPicks(prompter, template, {
      tier: 'standard',
      advanced: false,
      ollama: false,
      lancedb: true,
    });
    expect(calls.map(c => c.kind)).toEqual(['choose', 'chooseMany', 'confirm']);
    expect(picks.chat).toBe(chat);
    expect(picks.semantic).toEqual({ embedding: OPENAI_EMBEDDING, vectorstore: FLAT });
  });

  it('探到 Ollama：对话模型默认它，语义记忆默认要并用 Ollama Embedding', async () => {
    const { prompter, calls } = scripted();
    const picks = await askPicks(prompter, template, {
      tier: 'standard',
      advanced: false,
      ollama: true,
      lancedb: true,
    });
    expect(calls.map(c => c.kind)).toEqual(['choose', 'chooseMany', 'confirm']);
    expect(calls[0].def).toBe(OLLAMA);
    expect(calls[2].def).toBe(true);
    expect(picks).toEqual(defaultPicks('standard', true));
    expect(picks.semantic).toEqual({ embedding: OLLAMA_EMBEDDING, vectorstore: FLAT });
  });

  it.each([
    [true, DEEPSEEK],
    [false, OLLAMA],
  ] as const)('探测结果为 %s、对话模型为 %s，任一指向本机模型时语义记忆默认用本机模型', async (ollama, chat) => {
    const { prompter, calls } = scripted([chat, undefined, true]);
    const picks = await askPicks(prompter, template, { tier: 'standard', advanced: false, ollama, lancedb: true });
    expect(calls.map(c => c.kind)).toEqual(['choose', 'chooseMany', 'confirm']);
    expect(picks.semantic).toEqual({ embedding: OLLAMA_EMBEDDING, vectorstore: FLAT });
  });
});

describe('--advanced 的提问', () => {
  it('standard：多问记忆后端、embedding 与向量库，不问 key；没有 LanceDB 预编译件的平台不列它', async () => {
    const { prompter, calls } = scripted([undefined, undefined, undefined, true]);
    const picks = await askPicks(prompter, template, {
      tier: 'standard',
      advanced: true,
      ollama: false,
      lancedb: false,
    });
    expect(calls.map(c => c.kind)).toEqual(['choose', 'chooseMany', 'choose', 'confirm', 'choose', 'choose']);
    expect(calls[2]).toMatchObject({ options: names(MEMORY_BACKENDS), def: '@aalis/plugin-memory-sqlite' });
    expect(calls[4]).toMatchObject({ options: names(EMBEDDINGS), def: OPENAI_EMBEDDING });
    expect(calls[5]).toMatchObject({ options: [FLAT], def: FLAT });
    expect(picks.semantic).toEqual({ embedding: OPENAI_EMBEDDING, vectorstore: FLAT });
  });

  it('有预编译件的平台列出 LanceDB，选了就装它；embedding 照选的装', async () => {
    const { prompter, calls } = scripted([undefined, undefined, undefined, true, OLLAMA_EMBEDDING, LANCEDB]);
    const picks = await askPicks(prompter, template, {
      tier: 'standard',
      advanced: true,
      ollama: false,
      lancedb: true,
    });
    expect(calls[5].options).toEqual(names(VECTORSTORES));
    expect(picks.semantic).toEqual({ embedding: OLLAMA_EMBEDDING, vectorstore: LANCEDB });
  });

  it('minimal：问对话模型、平台与记忆后端，不问语义记忆', async () => {
    const { prompter, calls } = scripted([undefined, undefined, '@aalis/plugin-memory-inmemory']);
    const picks = await askPicks(prompter, template, { tier: 'minimal', advanced: true, ollama: true, lancedb: true });
    expect(calls.map(c => c.kind)).toEqual(['choose', 'chooseMany', 'choose']);
    expect(picks).toEqual({ ...defaultPicks('minimal', true), memory: '@aalis/plugin-memory-inmemory' });
    expect(picks.semantic).toBeUndefined();
  });
});

describe('终端提问', () => {
  /** 伪终端：输入流，以及写到终端上的全部文字 */
  function terminal() {
    const input = new PassThrough();
    const output = new PassThrough();
    let shown = '';
    output.on('data', chunk => {
      shown += String(chunk);
    });
    const prompter = createPrompter(input, output, 'zh-CN');
    /** 敲一行字：等提问流程处理完再敲下一行 */
    const type = async (line: string) => {
      input.write(`${line}\r`);
      await new Promise(resolve => setImmediate(resolve));
    };
    return { prompter, input, type, shown: () => shown };
  }

  it('文字：回车取默认，输入照常显示；校验不过说明原因后重问', async () => {
    const t = terminal();
    const def = t.prompter.text('项目目录名', 'my-aalis-bot', validateNpmName);
    await t.type('');
    expect(await def).toBe('my-aalis-bot');
    const typed = t.prompter.text('项目目录名', 'my-aalis-bot', validateNpmName);
    await t.type('My Bot');
    expect(t.shown()).toContain('  注意：名称不能含空格。');
    await t.type('my-bot');
    expect(await typed).toBe('my-bot');
    expect(t.shown()).toContain('my-bot');
    t.prompter.close();
  });

  it('单选：回车取默认；坏输入说明原因后重问', async () => {
    const t = terminal();
    const first = t.prompter.choose('对话模型', CHAT_MODELS, DEEPSEEK);
    await t.type('');
    expect((await first).name).toBe(DEEPSEEK);
    const second = t.prompter.choose('对话模型', CHAT_MODELS, DEEPSEEK);
    await t.type('1,2');
    expect(t.shown()).toContain('  注意：这是单选');
    await t.type('3');
    expect((await second).name).toBe(CLAUDE);
    t.prompter.close();
  });

  it('单选只输入分隔符时重新提问', async () => {
    const t = terminal();
    const chosen = t.prompter.choose('对话模型', CHAT_MODELS, DEEPSEEK);
    await t.type(',,');
    await t.type('2');
    expect(await chosen).toEqual(CHAT_MODELS[1]);
    t.prompter.close();
  });

  it('多选只输入分隔符时说明原因并重问，直接回车仍取默认平台', async () => {
    const t = terminal();
    const platforms = t.prompter.chooseMany('接入平台', PLATFORMS, [PLATFORMS[0].name]);
    await t.type(', , ,');
    await t.type('');
    expect(await platforms).toEqual([PLATFORMS[0].name]);
    expect(t.shown()).toContain('无法识别「, , ,」');
    t.prompter.close();
  });

  it('两问之间按 Ctrl+C，下一问按取消结束', async () => {
    const t = terminal();
    const first = t.prompter.confirm('继续', true);
    await t.type('');
    expect(await first).toBe(true);
    t.input.write('\x03');
    await expect(t.prompter.confirm('确认', true)).rejects.toMatchObject({ name: 'AbortError' });
    t.prompter.close();
  });

  it('多选与是否：回车取默认，序号与 y/n 照输入', async () => {
    const t = terminal();
    const platforms = t.prompter.chooseMany('接入平台', PLATFORMS, ['@aalis/plugin-webui-server']);
    await t.type('2 1');
    expect(await platforms).toEqual(['@aalis/plugin-adapter-onebot', '@aalis/plugin-webui-server']);
    const yes = t.prompter.confirm('要长期语义记忆吗', false);
    await t.type('maybe');
    expect(t.shown()).toContain('  注意：请输入 y 或 n。');
    await t.type('y');
    expect(await yes).toBe(true);
    t.prompter.close();
  });

  it('排序：回车照原顺序；输入的序号排到前面，没输入的照原顺序接在后面；坏输入说明原因后重问', async () => {
    const t = terminal();
    const languages = [
      { name: 'zh-CN', label: '中文（中国）' },
      { name: 'en', label: 'English' },
      { name: 'ja', label: '日本語' },
    ];
    const kept = t.prompter.order('语言列表', languages);
    await t.type('');
    expect(await kept).toEqual(['zh-CN', 'en', 'ja']);
    expect(t.shown()).toContain('按优先顺序输入序号，没输入的照原顺序接在后面（回车 = 照原顺序）：');
    const moved = t.prompter.order('语言列表', languages);
    await t.type('3,3');
    expect(t.shown()).toContain('  注意：序号 3 重复了。');
    await t.type('3');
    expect(await moved).toEqual(['ja', 'zh-CN', 'en']);
    t.prompter.close();
  });

  it('提问自己的说明按终端的显示语言', async () => {
    const t = terminal();
    t.prompter.language = 'en';
    const chosen = t.prompter.choose('Chat model', CHAT_MODELS, DEEPSEEK);
    await t.type('1,2');
    await t.type('');
    expect((await chosen).name).toBe(DEEPSEEK);
    expect(t.shown()).toContain(
      'Chat model:\n  1. DeepSeek\n  2. OpenAI\n  3. Claude\n  4. Ollama (runs locally, no key needed)\n',
    );
    expect(t.shown()).toContain('Choose one (number; Enter = 1): ');
    expect(t.shown()).toContain('  Note: This is a single choice; enter just one number.');
    t.prompter.close();
  });

  it('是否的判定与插件脚手架一致', () => {
    for (const answer of ['', 'y', 'YES', 'n', 'no', 'maybe', '1', '0']) {
      for (const def of [true, false]) expect(parseYesNo(answer, def), answer).toBe(parsePluginYesNo(answer, def));
    }
  });
});

describe('Ollama 的地址与探测', () => {
  it.each([
    [undefined, undefined],
    ['', undefined],
    ['127.0.0.1:11435', 'http://127.0.0.1:11435'],
    ['0.0.0.0', 'http://0.0.0.0:11434'],
    ['ollama.lan', 'http://ollama.lan:11434'],
    ['http://ollama.lan:9000/', 'http://ollama.lan:9000'],
    ['http://ollama.lan', 'http://ollama.lan'],
    ['https://ollama.example.com/ollama', 'https://ollama.example.com/ollama'],
    ['[::1]:8080', 'http://[::1]:8080'],
    ['[::1]', 'http://[::1]:11434'],
    ['::1', 'http://[::1]:11434'],
    [':11434', 'http://127.0.0.1:11434'],
    ['http://:8080', 'http://127.0.0.1:8080'],
    ['127.0.0.1:', 'http://127.0.0.1:11434'],
    ['ollama.lan:http', 'http://ollama.lan:11434'],
    ['ollama.lan:0', 'http://ollama.lan:0'],
    ['ollama.lan:65535', 'http://ollama.lan:65535'],
    ['ollama.lan:65536', 'http://ollama.lan:11434'],
    ['http://ollama.lan:70000', 'http://ollama.lan'],
    ['HTTP://ollama.lan', 'http://ollama.lan:11434'],
    ['https://ollama.lan:-1/x', 'https://ollama.lan/x'],
    ['ollama.com', 'https://ollama.com'],
    [' "127.0.0.1:11435" ', 'http://127.0.0.1:11435'],
    ["'https://ollama.example.com/ollama/'", 'https://ollama.example.com/ollama'],
  ])('OLLAMA_HOST=%j → %j（与 Ollama 自己的解析一致）', (raw, expected) => {
    expect(ollamaHost(raw)).toBe(expected);
  });

  it.each(['a b', 'a:b:c', '[ollama.lan]', 'ollama.lan:+8080'])('拼不成地址的 OLLAMA_HOST %j 写明怎么改', raw => {
    expect(() => ollamaHost(raw)).toThrow('OLLAMA_HOST');
  });

  const servers: Server[] = [];
  afterEach(async () => {
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
  async function serve(handler: RequestListener): Promise<string> {
    const server = createServer(handler);
    servers.push(server);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('未监听 TCP');
    return `http://127.0.0.1:${address.port}`;
  }

  /** 假 Ollama：/api/tags 列 tags 里的模型，/api/show 按 capabilities 答（没写的模型回 404） */
  function fakeOllama(capabilities: Record<string, string[]>, tags = Object.keys(capabilities)) {
    return serve((request, response) => {
      response.setHeader('content-type', 'application/json');
      if (request.url === '/api/tags') {
        response.end(JSON.stringify({ models: tags.map(name => ({ name })) }));
        return;
      }
      expect(request.url).toBe('/api/show');
      let body = '';
      request.on('data', chunk => {
        body += chunk;
      });
      request.on('end', () => {
        const caps = capabilities[(JSON.parse(body) as { model: string }).model];
        response.statusCode = caps ? 200 : 404;
        response.end(JSON.stringify(caps ? { capabilities: caps } : { error: 'model not found' }));
      });
    });
  }

  it('探到时给出已有的模型与有没有对话模型；回应不像 Ollama 的不算', async () => {
    const ollama = await fakeOllama({ 'qwen3:8b': ['completion', 'tools'], 'nomic-embed-text:latest': ['embedding'] });
    expect(await probeOllama(ollama)).toEqual({
      base: ollama,
      models: ['qwen3:8b', 'nomic-embed-text:latest'],
      chat: true,
    });
    const other = await serve((_request, response) => {
      response.statusCode = 404;
      response.end('not found');
    });
    expect(await probeOllama(other)).toBeNull();
  });

  it('有没有对话模型与 Ollama 对话模型插件同一判据：只有嵌入模型不算；查不到能力的照对话模型算；一个模型都没有不算', async () => {
    const embeddingOnly = await fakeOllama({
      'nomic-embed-text:latest': ['embedding'],
      'qwen3-embedding:4b': ['embedding'],
    });
    expect((await probeOllama(embeddingOnly))?.chat).toBe(false);
    const unknown = await fakeOllama({ 'nomic-embed-text:latest': ['embedding'] }, [
      'nomic-embed-text:latest',
      'mystery:1b',
    ]);
    expect((await probeOllama(unknown))?.chat).toBe(true);
    const empty = await fakeOllama({});
    expect(await probeOllama(empty)).toEqual({ base: empty, models: [], chat: false });
  });

  it('一直不回应的地址在 1 秒左右放弃', async () => {
    const silent = await serve(() => {});
    const started = Date.now();
    expect(await probeOllama(silent)).toBeNull();
    expect(Date.now() - started).toBeLessThan(1500);
  });
});

describe('create-aalis --yes', () => {
  let dir: string;
  const servers: Server[] = [];
  afterEach(async () => {
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
    await rm(dir, { recursive: true, force: true });
  });
  async function serve(handler: RequestListener): Promise<number> {
    const server = createServer(handler);
    servers.push(server);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('未监听 TCP');
    return address.port;
  }

  /** 真 CLI 跑一遍 --yes，返回生成的依赖、配置与终端输出 */
  async function create(ollamaHostValue: string, ...args: string[]) {
    dir = await mkdtemp(join(tmpdir(), 'aalis-yes-'));
    const registry = await serve((request, response) => {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(request.url?.startsWith('/-/v1/search') ? { objects: [] } : { version: '0.17.0' }));
    });
    const { stdout } = await run(
      process.execPath,
      ['--import', tsx, cli, 'my-bot', '--yes', '--no-install', '--registry', `http://127.0.0.1:${registry}`, ...args],
      { cwd: dir, timeout: 10_000, env: { ...ZH_ENV, OLLAMA_HOST: ollamaHostValue } },
    );
    const pkg = JSON.parse(await readFile(join(dir, 'my-bot', 'package.json'), 'utf-8'));
    const config = parse(await readFile(join(dir, 'my-bot', 'data', 'aalis.config.yaml'), 'utf-8'));
    return { deps: Object.keys(pkg.dependencies), config, stdout };
  }

  it('没探到 Ollama：对话模型是 DeepSeek，不装语义记忆，配置里留它的 apiKey', async () => {
    // 没人监听的端口：不碰本机真的 Ollama
    const { deps, config } = await create('127.0.0.1:9');
    expect(deps).toContain(DEEPSEEK);
    expect(deps).not.toContain(OLLAMA);
    expect(deps).not.toContain('@aalis/plugin-memory-vector');
    expect(deps).not.toContain('@aalis/plugin-websearch-serper');
    expect(config.plugins[DEEPSEEK]).toEqual({ apiKey: '' });
  });

  it('探到 Ollama：对话模型与语义记忆都用它，OLLAMA_HOST 写进两个 Ollama 插件的 baseUrl', async () => {
    const port = await serve((_request, response) => {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ models: [{ name: 'qwen3:8b' }] }));
    });
    const { deps, config, stdout } = await create(`127.0.0.1:${port}`);
    expect(stdout).toContain('探到 Ollama');
    for (const name of [OLLAMA, OLLAMA_EMBEDDING, '@aalis/plugin-memory-vector', FLAT]) expect(deps).toContain(name);
    expect(deps).not.toContain(DEEPSEEK);
    expect(config.plugins[OLLAMA]).toEqual({ baseUrl: `http://127.0.0.1:${port}` });
    expect(config.plugins[OLLAMA_EMBEDDING]).toEqual({ baseUrl: `http://127.0.0.1:${port}` });
  });
  it('--webui-host 0.0.0.0：写进 WebUI 服务的配置，同时打开网络服务监听本机以外地址的开关', async () => {
    const { config } = await create('127.0.0.1:9', '--webui-host', '0.0.0.0');
    expect(config.plugins['@aalis/plugin-webui-server']).toEqual({ host: '0.0.0.0', autoOpen: false });
    expect(config.plugins['@aalis/plugin-network']).toEqual({ inbound: { listenBeyondLoopback: true } });
  });

  it.each([
    ['--webui-host', '0.0.0.0:3000', '--webui-host 的值「0.0.0.0:3000」不是主机名或 IP 地址'],
    ['--registry', 'registry.example.com', '--registry 的值「registry.example.com」不是源的地址'],
    ['--registry', 'https://someone:secret@registry.example.com', '--registry 的地址里不要带用户名和口令'],
  ])('%s 写成 %s：下载模板之前就退出，写明写法', async (flag, value, problem) => {
    await expect(create('127.0.0.1:9', flag, value)).rejects.toMatchObject({
      code: 1,
      stdout: '',
      stderr: expect.stringContaining(problem),
    });
    expect(await readdir(dir)).toEqual([]);
  });

  it('--channel beta：依赖按这个渠道写，各包取 beta、rc 与正式版里最高的', async () => {
    dir = await mkdtemp(join(tmpdir(), 'aalis-yes-'));
    const tags: Record<string, string | undefined> = { latest: '0.23.3', beta: '0.24.0-beta.2' };
    const registry = await serve((request, response) => {
      const version = tags[request.url?.split('/').at(-1) ?? ''];
      response.statusCode = version ? 200 : 404;
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(version ? { version } : { error: 'version not found' }));
    });
    const registryUrl = `http://127.0.0.1:${registry}`;
    const args = ['my-bot', '--tier', 'bare', '--no-install', '--channel', 'beta', '--registry', registryUrl];
    const { stdout } = await run(process.execPath, ['--import', tsx, cli, ...args], {
      cwd: dir,
      timeout: 10_000,
      env: { ...ZH_ENV, OLLAMA_HOST: '127.0.0.1:9' },
    });
    const pkg = JSON.parse(await readFile(join(dir, 'my-bot', 'package.json'), 'utf-8'));
    expect(pkg.dependencies).toEqual({ '@aalis/core': '0.24.0-beta.2', '@aalis/runtime': '0.24.0-beta.2' });
    expect(stdout, '各包都按渠道定下了版本，不提示').not.toContain('渠道定下版本');
  });

  it('探到的 Ollama 里只有嵌入模型：写明先下载一个对话模型，「下一步」里有 ollama pull', async () => {
    const port = await serve((request, response) => {
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify(
          request.url === '/api/tags'
            ? { models: [{ name: 'nomic-embed-text:latest' }] }
            : { capabilities: ['embedding'] },
        ),
      );
    });
    const { stdout } = await create(`127.0.0.1:${port}`);
    expect(stdout).toContain('里面还没有对话模型，启动前先 ollama pull 一个对话模型');
    expect(stdout).toContain('ollama pull <对话模型名>');
  });
});

describe('提问时按 Ctrl+C', () => {
  const projectArgs = ['--no-install'];
  const advancedArgs = ['demo', '--advanced', '--lang', 'zh-CN', ...projectArgs];
  /** 装模板包时一直不退出的 npm */
  const STUCK = scaffoldPath({ template: 'exec sleep 60' });
  const plugin = fileURLToPath(new URL('../../packages/create-aalis-plugin/src/cli.ts', import.meta.url));
  let dir: string;
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it.each([
    ['项目脚手架第一问', cli, ['安装界面的语言'], projectArgs, '\x03'],
    ['项目脚手架答完最后一问的同一批输入', cli, ['模板档'], advancedArgs, '1\r\x03'],
    ['下载模板包', cli, ['正在下载模板'], advancedArgs, '\x03', STUCK],
    ['等待插件目录', cli, ['模板档'], advancedArgs, '4\r'],
    ['插件脚手架询问包名', plugin, ['包名'], [], '\x03'],
    [
      '插件脚手架答完最后一问的同一批输入',
      plugin,
      ['显示名', '注册 AI 工具', '注册斜杠指令', '提供 WebUI 页面', '声明可按会话设的配置项'],
      ['demo', '--lang', 'zh-CN'],
      '\r\x03',
    ],
  ] as const)('%s时取消，退出码 130，不打堆栈、不生成文件', async (_when, entry, prompts, args, keys, PATH = ZH_ENV.PATH) => {
    dir = await mkdtemp(join(tmpdir(), 'aalis-cancel-'));
    // 预加载把 stdin 标成终端：提问照终端模式读键，Ctrl+C 经管道送进去
    const preload = join(dir, 'tty.mjs');
    await writeFile(
      preload,
      `
      import { strictEqual } from 'node:assert';
      Object.defineProperty(process.stdin, 'isTTY', { value: true });
      process.stdin.setRawMode = value => { process.stdin.isRaw = value; };
      process.on('exit', () => strictEqual(process.stdin.isRaw, false));
      globalThis.fetch = async url => {
        if (url.includes('/-/v1/search')) process.stdin.emit('data', Buffer.from([3]));
        return Response.json({ total: 0, objects: [] });
      };
    `,
    );
    const child = spawn(process.execPath, ['--import', preload, '--import', tsx, entry, ...args], {
      cwd: dir,
      timeout: 5000,
      env: { ...ZH_ENV, PATH, OLLAMA_HOST: '127.0.0.1:9' },
    });
    let out = '';
    let err = '';
    let next = 0;
    child.stdout.on('data', chunk => {
      out += String(chunk);
      if (next < prompts.length && out.includes(prompts[next])) {
        out = '';
        next++;
        child.stdin.write(next === prompts.length ? keys : '\r');
      }
    });
    child.stderr.on('data', chunk => {
      err += String(chunk);
    });
    const code = await new Promise(resolve => child.on('close', resolve));
    expect(code).toBe(130);
    if (entry === cli) {
      expect(err).toContain('已取消');
      expect(err).not.toContain('AbortError');
    } else expect(err).toBe('');
    expect(await readdir(dir)).toEqual(['tty.mjs']);
  });
});
