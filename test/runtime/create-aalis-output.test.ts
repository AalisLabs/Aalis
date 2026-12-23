import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { describeInstallFailure } from '../../packages/create-aalis/src/cli.js';
import embeddingOllama from '../../packages/plugin-embedding-ollama/src/index.js';
import { describeNpmFailure } from '../../packages/plugin-package-manager/src/index.js';
import webuiServer from '../../packages/plugin-webui-server/src/index.js';
import { defaultsFrom } from '../../packages/schema-config/src/index.js';
import { linesOf, resolveText, toSource } from '../../packages/schema-i18n/src/index.js';
import {
  pluginSettings,
  renderConfig,
  renderEntry,
  renderFiles,
  renderPackageJson,
  renderReadme,
} from '../../packages/template/src/files.js';
import { ollamaSteps, renderNextSteps } from '../../packages/template/src/next-steps.js';
import { defaultPicks, dependencyNames } from '../../packages/template/src/plugins.js';
import { scaffoldPath } from '../fixtures/scaffold-npm.js';

// create-aalis 交给用户的文字：生成的 README、结尾的「下一步」与 npm install 失败时的修法，都要与实际一致。

const run = promisify(execFile);
const cli = fileURLToPath(new URL('../../packages/create-aalis/src/cli.ts', import.meta.url));
const tsx = createRequire(import.meta.url).resolve('tsx');

const WEBUI = '@aalis/plugin-webui-server';
const DEEPSEEK = '@aalis/plugin-llm-deepseek';
const CLAUDE = '@aalis/plugin-llm-anthropic';
const OLLAMA = '@aalis/plugin-llm-ollama';
const OLLAMA_EMBEDDING = '@aalis/plugin-embedding-ollama';
const LOG = '/home/someone/.npm/_logs/2026-10-09T00_00_00_000Z-debug-0.log';
const logLine = `npm error A complete log of this run can be found in: ${LOG}`;
/** 中日韩文字 */
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

describe('生成的 README', () => {
  it('WebUI 地址取 webui-server 的默认监听地址与端口', () => {
    const { host, port } = defaultsFrom(webuiServer.configSchema);
    expect(renderReadme('demo', new Set([WEBUI]), 'zh-CN')).toContain(`http://${host}:${port}`);
    expect(renderReadme('demo', new Set([WEBUI]), 'en')).toContain(`http://${host}:${port}`);
  });

  describe.each(['zh-CN', 'en'] as const)('给了 WebUI 的监听地址（%s）', ui => {
    const readme = (webuiHost?: string) =>
      renderFiles({ projectName: 'demo', versions: new Map(), enabled: new Set([WEBUI]), ui, webuiHost }).find(
        file => file.path === 'README.md',
      )?.text;

    it.each([
      ['192.0.2.1', 'http://192.0.2.1:3000'],
      ['2001:db8::1', 'http://[2001:db8::1]:3000'],
      ['::1', 'http://[::1]:3000'],
      ['localhost', 'http://localhost:3000'],
      ['bot.example', 'http://bot.example:3000'],
    ])('%s：写这个地址', (host, url) => {
      expect(readme(host)).toBe(readme()?.replace('http://127.0.0.1:3000', url));
      expect(readme(host)).toContain(url);
    });

    it.each(['0.0.0.0', '::', '127.0.0.1'])('通配地址与 127.0.0.1 %s：与没给时一样', host => {
      expect(readme(host)).toBe(readme());
    });
  });

  it('装更多插件：写明运行中的实例要重启或在 WebUI 插件区点「重新扫描」才加载；指向文档站的第一次运行与安装排障', () => {
    const readme = renderReadme('demo', new Set([WEBUI]), 'zh-CN');
    expect(readme).toContain('重启');
    expect(readme).toContain('重新扫描');
    expect(readme).not.toContain('自动发现加载');
    expect(readme).toContain('https://aalis.acenyan.com/guide/first-run');
    expect(readme).toContain('https://aalis.acenyan.com/guide/troubleshooting');
    expect(renderReadme('demo', new Set([DEEPSEEK]), 'zh-CN')).not.toContain('重新扫描');
  });

  it('装了 WebUI 服务的项目写明另开终端跑 npm run aalis，没装的不写', () => {
    for (const ui of ['zh-CN', 'en'] as const) {
      expect(renderReadme('demo', new Set([WEBUI]), ui), ui).toContain('`npm run aalis`');
      expect(renderReadme('demo', new Set([WEBUI]), ui), ui).toContain('https://aalis.acenyan.com/guide/terminal');
      expect(renderReadme('demo', new Set([DEEPSEEK]), ui), ui).not.toContain('npm run aalis');
    }
  });
});

function manifest(enabled: Set<string>, ui: 'zh-CN' | 'en') {
  const versions = new Map(dependencyNames(enabled).map(name => [name, '^0.1.0']));
  return JSON.parse(renderPackageJson('demo', versions, ui));
}

describe('生成的 package.json', () => {
  it('终端客户端经 WebUI 服务连实例：装了 WebUI 服务才依赖 @aalis/cli、带调它的 aalis 命令的脚本', () => {
    const withWebui = manifest(new Set([WEBUI]), 'zh-CN');
    expect(withWebui.scripts).toEqual({ start: 'node index.mjs', aalis: 'aalis' });
    expect(withWebui.dependencies['@aalis/cli']).toBe('^0.1.0');
    const without = manifest(new Set([DEEPSEEK]), 'zh-CN');
    expect(without.scripts).toEqual({ start: 'node index.mjs' });
    expect(Object.keys(without.dependencies)).toEqual(['@aalis/core', '@aalis/runtime', DEEPSEEK]);
  });
});

describe('生成的文件跟安装界面的语言', () => {
  const enabled = new Set([WEBUI, DEEPSEEK]);
  const files = (ui: 'zh-CN' | 'en') => ({
    readme: renderReadme('demo', enabled, ui),
    config: renderConfig(pluginSettings(new Set()), ui),
    description: manifest(enabled, ui).description,
    entry: renderEntry(ui),
  });

  it('en：README、配置注释、package.json 描述与入口的注释是英文', () => {
    const en = files('en');
    expect(en.readme).toContain(
      'An AI assistant project based on [Aalis](https://aalis.acenyan.com), generated by create-aalis.',
    );
    expect(en.config).toContain('# Enabled plugins start with their default configuration;');
    expect(en.description).toBe('demo — an AI assistant based on Aalis');
    expect(en.entry).toContain("// Loads the installed @aalis plugins from this directory's node_modules.");
    expect(Object.values(en).filter(text => CJK.test(text))).toEqual([]);
  });

  it('zh-CN：README、配置注释、package.json 描述与入口的注释是中文', () => {
    const zh = files('zh-CN');
    expect(zh.readme).toContain('基于 [Aalis](https://aalis.acenyan.com) 的 AI 助手项目，由 create-aalis 生成。');
    expect(zh.config).toContain('# 启用的插件用默认配置启动；');
    expect(zh.description).toBe('demo —— 基于 Aalis 的 AI 助手');
    expect(zh.entry).toContain('// 从本目录的 node_modules 加载已装的 @aalis 插件。');
  });

  it('入口的启动报错两种语言都是英文，与仓库根的入口同一句', () => {
    for (const ui of ['zh-CN', 'en'] as const) {
      expect(renderEntry(ui), ui).toContain("console.error('Aalis failed to start:', err);");
      expect(renderEntry(ui), ui).not.toContain('启动失败');
    }
  });
});

describe('结尾的「下一步」', () => {
  it('点名装了的要密钥的插件是哪个键、去哪填，Claude 也点名', () => {
    const enabled = new Set([WEBUI, DEEPSEEK, CLAUDE, '@aalis/plugin-embedding-openai']);
    const text = toSource(
      renderNextSteps({
        dir: 'my-bot',
        installed: true,
        enabled,
        ollama: [],
        tier: 'standard',
      }),
    );
    expect(text).toContain('还没填的密钥');
    expect(text).toContain(`${DEEPSEEK} 的 apiKey`);
    expect(text).toContain(`${CLAUDE} 的 apiKey`);
    expect(text).toContain('@aalis/plugin-embedding-openai 的 apiKey');
    expect(text).toContain('WebUI');
    expect(text).toContain('data/aalis.config.yaml');
    expect(text).toContain('cd my-bot');
    expect(text).toContain('npm start');
  });

  it('没装 WebUI 时只指向配置文件；跳过安装时先 npm install；没有要密钥的插件时不列密钥', () => {
    const text = toSource(
      renderNextSteps({
        dir: 'my-bot',
        installed: false,
        enabled: new Set([DEEPSEEK]),
        ollama: [],
        tier: 'minimal',
      }),
    );
    expect(text).toContain('cd my-bot && npm install');
    expect(text).not.toContain('WebUI');
    expect(text).toContain(`${DEEPSEEK} 的 apiKey`);
    const keyless = toSource(
      renderNextSteps({
        dir: 'my-bot',
        installed: true,
        enabled: new Set([OLLAMA]),
        ollama: [],
        tier: 'minimal',
      }),
    );
    expect(keyless).not.toContain('还没填的密钥');
    expect(keyless).not.toContain('apiKey');
  });

  it('full 档：点名的密钥不是全部，另写其余要填的插件启动后在「需要处理」里列出；别的档不写', () => {
    const next = (tier: 'full' | 'standard') =>
      toSource(
        renderNextSteps({
          dir: 'my-bot',
          installed: true,
          enabled: new Set([DEEPSEEK, WEBUI]),
          ollama: [],
          tier,
        }),
      );
    expect(next('full')).toContain(`${DEEPSEEK} 的 apiKey`);
    expect(next('full')).toContain('其余要填凭据、地址或路径的插件');
    expect(next('standard')).not.toContain('其余要填');
  });

  it('Ollama：没有对话模型时先 ollama pull 一个；语义记忆用它时先下载 embedding 模型（与插件的默认模型一致）', () => {
    const { model } = defaultsFrom(embeddingOllama.configSchema);
    const picks = defaultPicks('standard', true);
    expect(picks.chat).toBe(OLLAMA);
    expect(picks.semantic?.embedding).toBe(OLLAMA_EMBEDDING);
    const empty = toSource(ollamaSteps(picks, { models: [], chat: false }));
    expect(empty.join('\n')).toContain('ollama pull <对话模型名>');
    expect(empty.join('\n')).toContain(`ollama pull ${model}`);
    // 只下载了 embedding 模型：语义记忆的有了，对话模型照样要下载
    const chatOnly = ollamaSteps(picks, { models: [`${model}:latest`], chat: false });
    expect([toSource(chatOnly), chatOnly.map(step => resolveText(step, ['en']))]).toEqual([
      ['ollama pull <对话模型名>    # 先下载一个对话模型'],
      ['ollama pull <chat model name>    # pull a chat model first'],
    ]);
    expect(ollamaSteps(picks, { models: ['qwen3:8b', `${model}:latest`], chat: true })).toEqual([]);
    // 没探到 Ollama 却选了它：不知道里面有什么，照样提示
    expect(ollamaSteps(picks, null)).toHaveLength(2);
    expect(ollamaSteps(defaultPicks('standard', false), null)).toEqual([]);
  });
});

describe('npm install 失败的修法', () => {
  // 类别与插件市场（plugin-package-manager）认的同一套：同一段输出两边认成同一类，修法各写各的
  const cases: Array<[kind: string, stderr: string, advice: string]> = [
    [
      'network',
      [
        'npm error code ENOTFOUND',
        'npm error network request to https://registry.npmjs.org/@aalis%2fcore failed, reason: getaddrinfo ENOTFOUND registry.npmjs.org',
      ].join('\n'),
      '连不上 npm 源（ENOTFOUND）',
    ],
    ['network', 'npm error code ETIMEDOUT\nnpm error network request failed', 'npm config set registry'],
    ['network', 'npm error code ECONNRESET\nnpm error network aborted', 'npm config set registry'],
    [
      'network',
      'npm error code FETCH_ERROR\nnpm error errno FETCH_ERROR\nnpm error network timeout at: https://registry.example.com/@aalis%2fcore',
      '连不上 npm 源（FETCH_ERROR）',
    ],
    [
      'network',
      'npm error code EIDLETIMEOUT\nnpm error Idle timeout reached for host `registry.example.com:443`',
      '连不上 npm 源（EIDLETIMEOUT）',
    ],
    [
      'missing',
      "npm error code E404\nnpm error 404 Not Found - GET https://registry.example.com/@aalis%2fplugin-foo\nnpm error 404  '@aalis/plugin-foo@^0.1.0' is not in this registry.",
      '源上没有这个包或这个版本（E404）',
    ],
    [
      'missing',
      "npm error code ETARGET\nnpm error notarget No matching version found for @aalis/plugin-foo@^0.12.0.\nnpm error notarget In most cases you or one of your dependencies are requesting\nnpm error notarget a package version that doesn't exist.",
      '镜像源时，刚发布的版本可能还没同步',
    ],
    [
      'permission',
      'npm error code EACCES\nnpm error syscall mkdir\nnpm error path /home/someone/.npm/_cacache',
      '不要用 sudo',
    ],
    ['disk', 'npm error code ENOSPC\nnpm error nospc ENOSPC: no space left on device, write', '磁盘空间'],
    [
      'native',
      [
        'npm error code 1',
        'npm error path /home/someone/my-bot/node_modules/some-native',
        'npm error command failed',
        'npm error command sh -c prebuild-install || node-gyp rebuild --release',
        'npm error gyp ERR! find Python',
      ].join('\n'),
      '原生模块 some-native 编译失败',
    ],
    [
      'native',
      [
        'npm ERR! code 1',
        'npm ERR! path /home/someone/my-bot/node_modules/@scope/old-native',
        'npm ERR! command failed',
        'npm ERR! gyp ERR! stack Error: not found: make',
      ].join('\n'),
      '原生模块 @scope/old-native 编译失败',
    ],
    [
      'network',
      'npm warn deprecated prebuild-install@7.1.3: No longer maintained.\nnpm error code ECONNRESET\nnpm error network aborted',
      '连不上 npm 源（ECONNRESET）',
    ],
    [
      'native',
      [
        'npm error code 1',
        'npm error path C:\\Users\\First Last\\my-bot\\node_modules\\@scope\\some-native',
        'npm error command failed',
        'npm error gyp ERR! find VS',
      ].join('\n'),
      '原生模块 @scope/some-native 编译失败',
    ],
    [
      'fileLocked',
      [
        'npm error code EPERM',
        'npm error syscall rename',
        'npm error path C:\\Users\\First Last\\my-bot\\node_modules\\some-native',
      ].join('\n'),
      'C:\\Users\\First Last\\my-bot\\node_modules\\some-native 换不了（EPERM）',
    ],
    ['fileLocked', 'npm error code EBUSY\nnpm error syscall rmdir', '有一个文件 换不了（EBUSY）'],
    [
      'platform',
      'npm error code EBADPLATFORM\nnpm error notsup Unsupported platform for @lancedb/lancedb-darwin-arm64@0.27.1: wanted {"os":"darwin","cpu":"arm64"} (current: {"os":"darwin","cpu":"x64"})',
      '@lancedb/lancedb-darwin-arm64',
    ],
    [
      'browser',
      [
        'npm error code 1',
        'npm error path /home/someone/my-bot/node_modules/puppeteer',
        'npm error command failed',
        'npm error command sh -c node install.mjs',
        'npm error ERROR: Failed to set up chrome v131.0.6778.204! Set "PUPPETEER_SKIP_DOWNLOAD" env variable to skip download.',
        'npm error Error: read ECONNRESET',
      ].join('\n'),
      'PUPPETEER_CHROME_DOWNLOAD_BASE_URL',
    ],
    ['peer', 'npm error code ERESOLVE\nnpm error ERESOLVE unable to resolve dependency tree', '/issues'],
    ['peer', 'npm ERR! code ERESOLVE\nnpm ERR! ERESOLVE could not resolve', '/issues'],
  ];

  it.each(cases)('%s：认出类别，告警不算（同插件市场），给出修法、重试命令与日志位置', (kind, stderr, advice) => {
    const output = `npm warn deprecated x@1.0.0\nnpm warn ERESOLVE overriding peer dependency\n${stderr}\n${logLine}\n`;
    const report = describeInstallFailure(output, 'my-bot');
    expect(linesOf(report)?.[0]).toMatchObject({ params: { reason: { key: `${kind}Reason` } } });
    expect(describeNpmFailure(output).key).toBe(`npm${kind[0].toUpperCase()}${kind.slice(1)}`);
    const text = toSource(report);
    expect(text).toContain(advice);
    expect(text).toContain('cd my-bot && npm install');
    expect(text).toContain(LOG);
  });

  it.each([
    'npm error code EUNKNOWNTHING\nnpm error something odd',
    // npm 收到的不是 JSON（要登录的网络回的网页）也报 FETCH_ERROR：源连得上，不归进网络
    'npm error code FETCH_ERROR\nnpm error errno FETCH_ERROR\nnpm error invalid json response body at https://registry.example.com/@aalis%2fcore reason: Unexpected token',
  ])('认不出的：两边都认不出，照旧给重试命令、日志位置与安装排障页 %#', stderr => {
    const output = `${stderr}\n${logLine}\n`;
    const report = describeInstallFailure(output, 'my-bot');
    expect(linesOf(report)?.[0]).toMatchObject({ params: { reason: { key: 'unknownReason' } } });
    expect(describeNpmFailure(output).key).toBe('npmOther');
    const text = toSource(report);
    expect(text).toContain('cd my-bot && npm install');
    expect(text).toContain(LOG);
    expect(text).toContain('https://aalis.acenyan.com/guide/troubleshooting');
  });

  it('npm 日志的路径里有空格时写全', () => {
    const log = 'C:\\Users\\First Last\\AppData\\Local\\npm-cache\\_logs\\2026-10-09T00_00_00_000Z-debug-0.log';
    const output = `npm error code ENOSPC\n${logLine.replace(LOG, () => log)}\nnpm notice\n`;
    expect(toSource(describeInstallFailure(output, 'my-bot'))).toContain(`npm 的完整日志：${log}\n安装排障：`);
  });

  it.each([
    [
      'npm error code EBADPLATFORM\nnpm error notsup Unsupported platform',
      ['有一个依赖不支持这台机器的系统或 CPU 架构（EBADPLATFORM）。', '  加 --advanced 重新生成，换掉用到它的插件。'],
      [
        'A dependency does not support the operating system or CPU architecture of this machine (EBADPLATFORM).',
        '  Generate again with --advanced and replace the plugin that uses it.',
      ],
    ],
    [
      'npm error code 1\nnpm error command failed\nnpm error gyp ERR! find Python',
      ['有一个原生模块编译失败：本机缺 C/C++ 编译工具。', '  或加 --advanced 重新生成，换掉用到它的插件。'],
      [
        'Building a native module failed: this machine lacks C/C++ build tools.',
        '  Or generate again with --advanced and replace the plugin that uses it.',
      ],
    ],
  ])('认不出是哪个包：说「有一个依赖」「有一个原生模块」，不给跑不通的 npm ls %#', (stderr, zh, en) => {
    const text = describeInstallFailure(`${stderr}\n${logLine}\n`, 'my-bot');
    for (const line of zh) expect(toSource(text)).toContain(line);
    for (const line of en) expect(resolveText(text, ['en'])).toContain(line);
    expect(toSource(text)).not.toContain('npm ls');
  });

  it('修法按显示语言：英文整段', () => {
    const output = `npm error code ENOSPC\nnpm error nospc ENOSPC: no space left on device, write\n${logLine}\n`;
    expect(resolveText(describeInstallFailure(output, 'my-bot'), ['en'])).toBe(
      [
        'npm install failed: Not enough disk space (ENOSPC).',
        '  Free up some space and install again.',
        'Retry: cd my-bot && npm install',
        `Full npm log: ${LOG}`,
        'Install troubleshooting: https://aalis.acenyan.com/guide/troubleshooting',
      ].join('\n'),
    );
  });
});

describe('create-aalis 装依赖失败', () => {
  // 装项目依赖时只往 stderr 写一段断网的报错，退出码 1
  const offline = scaffoldPath({
    project: `printf 'npm error code ENOTFOUND\\nnpm error network getaddrinfo ENOTFOUND registry.npmjs.org\\n${logLine}\\n' >&2\nexit 1`,
  });
  let dir: string;
  let registry: Server;
  afterEach(async () => {
    registry.closeAllConnections();
    await new Promise<void>(resolve => registry.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });

  it('npm 的报错照常显示在终端，随后写明是哪一类、怎么修，退出码 1', async () => {
    dir = mkdtempSync(join(tmpdir(), 'aalis-install-fail-'));
    registry = createServer((request, response) => {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(request.url?.startsWith('/-/v1/search') ? { objects: [] } : { version: '0.17.0' }));
    });
    await new Promise<void>(resolve => registry.listen(0, '127.0.0.1', resolve));
    const address = registry.address();
    if (!address || typeof address === 'string') throw new Error('未监听 TCP');
    const failure = await run(
      process.execPath,
      ['--import', tsx, cli, 'my-bot', '--yes', '--registry', `http://127.0.0.1:${address.port}`],
      {
        cwd: dir,
        timeout: 10_000,
        // 系统语言固定为中文：LANG 定，清掉会盖过它的 LC_ALL 与 LC_MESSAGES
        env: {
          ...process.env,
          LANG: 'zh_CN.UTF-8',
          LC_ALL: undefined,
          LC_MESSAGES: undefined,
          PATH: offline,
          OLLAMA_HOST: '127.0.0.1:9',
        },
      },
    ).then(
      () => undefined,
      (error: { code?: number; stderr?: string }) => error,
    );
    expect(failure?.code).toBe(1);
    expect(failure?.stderr).toContain('npm error code ENOTFOUND');
    expect(failure?.stderr).toContain('连不上 npm 源（ENOTFOUND）');
    expect(failure?.stderr).toContain('npm config set registry');
    expect(failure?.stderr).toContain(LOG);
    expect(existsSync(join(dir, 'my-bot', 'package.json')), '项目文件已经生成，重试只要再装一次').toBe(true);
  });
});
