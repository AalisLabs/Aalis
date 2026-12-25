import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const PACKAGES = join(dirname(fileURLToPath(import.meta.url)), '../../packages');

interface Manifest {
  name?: string;
  dependencies?: Record<string, string>;
}

function dirs(): string[] {
  return readdirSync(PACKAGES).filter(dir => existsSync(join(PACKAGES, dir, 'package.json')));
}

function readManifest(dir: string): Manifest {
  return JSON.parse(readFileSync(join(PACKAGES, dir, 'package.json'), 'utf8')) as Manifest;
}

function readIndex(dir: string): string | undefined {
  const fp = join(PACKAGES, dir, 'src', 'index.ts');
  return existsSync(fp) ? readFileSync(fp, 'utf8') : undefined;
}

function parseFloor(spec: string): [number, number, number] | undefined {
  const m = spec.match(/(?:workspace:)?>=(\d+)\.(\d+)\.(\d+)/);
  if (!m) return undefined;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function gte(a: [number, number, number], b: [number, number, number]): boolean {
  for (let i = 0; i < 3; i++) {
    if (a[i] > b[i]) return true;
    if (a[i] < b[i]) return false;
  }
  return true;
}

describe('发布声明（2026-11-14 一节）', () => {
  it.each([
    // agent 服务不再带登记方法，提供者按删掉之后的契约实现
    ['plugin-agent', '@aalis/api-agent', [0, 13, 0] as [number, number, number]],
    // 指令构造器不再有别名
    ['plugin-commands', '@aalis/api-commands', [0, 10, 0] as [number, number, number]],
    // 提供者的登记签名带位次参数，契约从这一版起才有
    ['plugin-tools', '@aalis/api-tools', [0, 14, 0] as [number, number, number]],
    // 服务端与客户端按协议号对版本，协议号在契约包里
    ['plugin-session-server', '@aalis/api-session-protocol', [0, 3, 0] as [number, number, number]],
    ['cli', '@aalis/api-session-protocol', [0, 3, 0] as [number, number, number]],
    // 配置文档顶层不再有名称这一项，核心键的表从这一版起才是这个形状（宿主配置的类型在 core 里，随 core 的版本走）
    ['runtime', '@aalis/schema-config', [0, 17, 0] as [number, number, number]],
  ])('%s 对 %s 的依赖下限跟上本批改形的契约', (dir, name, floor) => {
    const parsed = parseFloor(readManifest(dir).dependencies?.[name] ?? '');
    expect(parsed && gte(parsed, floor), `${dir} 的 ${name}`).toBe(true);
  });
});

describe('发布声明（2026-11-13 一节）', () => {
  it.each([
    // 提供者实现的登记签名带位次参数，契约从这一版起才有
    ['plugin-hooks', '@aalis/api-hooks', [0, 4, 0] as [number, number, number]],
    // 管理事件 server.closing 的类型从这一版起才有
    ['plugin-webui-server', '@aalis/api-webui', [0, 15, 0] as [number, number, number]],
  ])('%s 对 %s 的依赖下限跟上本批改形的契约', (dir, name, floor) => {
    const parsed = parseFloor(readManifest(dir).dependencies?.[name] ?? '');
    expect(parsed && gte(parsed, floor), `${dir} 的 ${name}`).toBe(true);
  });
});

describe('发布声明（2026-10-11 一节）', () => {
  it('契约包 src/index.ts 不再导出 useXxxService helper', () => {
    const bad: string[] = [];
    for (const dir of dirs().filter(d => d.startsWith('api-'))) {
      const src = readIndex(dir);
      if (src === undefined) continue;
      if (
        /export\s+(?:async\s+)?function\s+use\w+Service\b/.test(src) ||
        /export\s+const\s+use\w+Service\b/.test(src)
      ) {
        bad.push(dir);
      }
    }
    expect(bad).toEqual([]);
  });

  it('第一方插件 src/index.ts 是 default definePlugin，没有具名 inject / provides / apply', () => {
    const bad: string[] = [];
    for (const dir of dirs().filter(d => d.startsWith('plugin-'))) {
      const src = readIndex(dir);
      if (src === undefined) continue;
      if (/^export const inject\b/m.test(src)) bad.push(`${dir}: export const inject`);
      if (/^export const provides\b/m.test(src)) bad.push(`${dir}: export const provides`);
      if (/^export (?:async )?function apply\b/m.test(src)) bad.push(`${dir}: export function apply`);
      if (!/\bexport\s+default\s+definePlugin\b/.test(src)) bad.push(`${dir}: 缺 export default definePlugin`);
    }
    expect(bad).toEqual([]);
  });

  it('plugin-todo-list 把 api-memory 放在 dependencies', () => {
    expect(readManifest('plugin-todo-list').dependencies?.['@aalis/api-memory']).toBeTruthy();
  });

  it.each([
    ['@aalis/schema-config', [0, 14, 0] as [number, number, number]],
    ['@aalis/api-llm', [0, 13, 0] as [number, number, number]],
  ])('dependencies 里的 %s 满足配置类型契约最低版本', (name, floor) => {
    const bad: string[] = [];
    let n = 0;
    for (const dir of dirs()) {
      const spec = readManifest(dir).dependencies?.[name];
      if (spec === undefined) continue;
      n += 1;
      const parsed = parseFloor(spec);
      if (!parsed || !gte(parsed, floor)) bad.push(`${dir} = ${spec}`);
    }
    expect(n, `应扫到 ${name} 消费方`).toBeGreaterThan(0);
    expect(bad).toEqual([]);
  });

  it('@aalis/schema-config 导出 removeExtraFields', () => {
    const src = readIndex('schema-config');
    expect(src, 'packages/schema-config/src/index.ts 须存在').toBeTruthy();
    expect(/export function removeExtraFields/.test(src ?? ''), src).toBe(true);
  });
});
