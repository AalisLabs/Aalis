import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ClientArgsError } from '../../packages/cli/src/args.js';
import { locateInstance, readRunFile } from '../../packages/cli/src/instance.js';

// ════════════════════════════════════════════════════════════
// 找实例：数据目录按宿主的规则定（取 runtime 的 resolveDataDir 与 derivePaths），运行文件是它 run 目录下的 webui.json；
// 读运行文件时核对形状，没有文件时是实例没在运行。
// ════════════════════════════════════════════════════════════

const APP = join(tmpdir(), 'aalis-cli-deploy');

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const locate = (input: Partial<Parameters<typeof locateInstance>[0]>) =>
  locateInstance({ name: 'aalis', appDir: APP, args: {}, env: {}, ...input });

describe('定数据目录', () => {
  it('缺省是部署目录下的 data/，运行文件在它的 run/ 下', async () => {
    expect(await locate({})).toEqual({ data: join(APP, 'data'), runFile: join(APP, 'data', 'run', 'webui.json') });
  });

  it('--data 优先于环境变量，相对路径按传进来的 cwd 解析', async () => {
    const env = { AALIS_DATA: join(APP, 'from-env') };
    expect((await locate({ env })).data).toBe(join(APP, 'from-env'));
    expect((await locate({ env, args: { data: 'rel' }, cwd: APP })).data).toBe(join(APP, 'rel'));
  });

  it('profile 选部署目录下的 data-<名>/，环境变量名按应用名', async () => {
    expect((await locate({ args: { profile: 'dev' } })).data).toBe(join(APP, 'data-dev'));
    expect((await locate({ name: 'demo', env: { DEMO_PROFILE: 'qa' } })).data).toBe(join(APP, 'data-qa'));
  });

  it('参数与环境变量有误时抛 ClientArgsError，说明取宿主的原文', async () => {
    const both = locate({ args: { data: join(APP, 'x'), profile: 'dev' } });
    await expect(both).rejects.toBeInstanceOf(ClientArgsError);
    await expect(both).rejects.toThrow('Both --data and --profile are set');
    await expect(locate({ args: { profile: '../x' } })).rejects.toThrow('Invalid profile name');
  });
});

describe('读运行文件', () => {
  const runFile = (content?: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'aalis-cli-run-'));
    dirs.push(dir);
    const file = join(dir, 'webui.json');
    if (content !== undefined) writeFileSync(file, content);
    return file;
  };

  it('没有运行文件时为 undefined', async () => {
    expect(await readRunFile(runFile())).toBeUndefined();
  });

  it('交回地址与 Cookie 串，别的键不管', async () => {
    const file = runFile('{"url":"http://127.0.0.1:4321/","cookie":"aalis_webui_token=t","pid":1}\n');
    expect(await readRunFile(file)).toEqual({ url: 'http://127.0.0.1:4321/', cookie: 'aalis_webui_token=t' });
  });

  it.each([
    ['不是 JSON', 'not json', 'The run file is not JSON'],
    ['不是对象', '[]', 'The run file has no http url'],
    ['缺 cookie', '{"url":"http://127.0.0.1:4321/"}', 'The run file has no cookie'],
    ['cookie 为空', '{"url":"http://127.0.0.1:4321/","cookie":""}', 'The run file has no cookie'],
    ['地址不是网址', '{"url":"nowhere","cookie":"c=1"}', 'The run file has no http url'],
    ['地址是数组', '{"url":["http://127.0.0.1/"],"cookie":"c=1"}', 'The run file has no http url'],
    ['地址不是 http', '{"url":"file:///etc/passwd","cookie":"c=1"}', 'The run file has no http url'],
  ])('%s时抛错，写明哪里不对与文件', async (_case, content, message) => {
    const file = runFile(content);
    await expect(readRunFile(file)).rejects.toThrow(`${message}: ${file}`);
  });
});
