import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { config, logger, type PluginDefinition } from '../../packages/core/src/index.js';
import { lifecycle, provide, services } from '../../packages/kernel/src/composition/builtins.js';
import { dependencies, type Uses } from '../../packages/kernel/src/composition/descriptors.js';
import { asText, toSource } from '../../packages/schema-i18n/src/index.js';

// ════════════════════════════════════════════════════════════
// manifest 双源核对：package.json 的 aalis.service 里的 required /
// optional 与插件 default 导出的定义的 uses 必须一致——前者喂市场展示
// 与依赖预检，后者是运行时真相。手工双源不核对就会漂移（漂移=元数据
// 说谎，下游按谎言行动）。
//
// 核对源是 definePlugin 的产物：uses 经 core 自己的 dependencies 展开
// （optional() 包装也走同一套归一化，不在测试里猜结构）。aalis.service
// 的 provides 在代码里没有对照物（插件提供什么看它运行时的登记），
// 不在这里核对。
//
// 定义的 name 等于包名：运行时发现插件时两者不一致的拒载。
//
// package.json 顶层的 displayName 是市场与「开始使用」在装前给包写的显示
// 名，与定义的 displayName 同为一个名字的两处：核对它等于定义显示名的原文
// （文字对象取 source）。
// ════════════════════════════════════════════════════════════

const PACKAGES = join(__dirname, '../../packages');

/** 声明表里 required（或 optional）依赖的服务名 */
const depNames = (uses: Uses, required: boolean): string[] =>
  dependencies(uses)
    .filter(dep => dep.required === required)
    .map(dep => dep.descriptor.name);

/**
 * 内核内置的三项与 core 提供的 config、logger 的描述符集合，和第三方共同参与依赖声明。增删必须同步更新本清单。
 * plugins 是宿主管理面的普通服务；events / hooks / contributions / host-config / plugin-source
 * 由插件或宿主提供，都不在此列。
 */
const CORE_SERVICE_NAMES = ['config', 'lifecycle', 'logger', 'provide', 'services'] as const;

function names(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  return [...list].map(String).sort();
}

function isDefinition(value: unknown): value is PluginDefinition {
  return typeof value === 'object' && value !== null && typeof (value as PluginDefinition).apply === 'function';
}

describe('manifest 双源核对', () => {
  it('核心服务均进入与第三方相同的 required / optional 提取', () => {
    const fromModule = [config, lifecycle, logger, provide, services].map(d => d.name).sort();
    expect([...CORE_SERVICE_NAMES].sort()).toEqual(fromModule);
    expect(depNames({ config, lifecycle, logger, provide, services }, true).sort()).toEqual(fromModule);
  });

  it('全部 aalis-plugin 包的定义名是包名，aalis.service 与 default 定义的 uses 一致，显示名与定义的显示名原文一致', async () => {
    const drifts: string[] = [];
    let audited = 0;
    for (const pkg of readdirSync(PACKAGES)) {
      const pkgJsonPath = join(PACKAGES, pkg, 'package.json');
      if (!existsSync(pkgJsonPath)) continue;
      const meta = JSON.parse(readFileSync(pkgJsonPath, 'utf-8')) as {
        name?: string;
        keywords?: string[];
        displayName?: unknown;
        aalis?: { service?: { required?: string[]; optional?: string[] } };
      };
      if (!meta.keywords?.includes('aalis-plugin')) continue;
      const entry = join(PACKAGES, pkg, 'src/index.ts');
      if (!existsSync(entry)) continue;
      audited++;
      let ns: { default?: unknown };
      try {
        ns = (await import(entry)) as { default?: unknown };
      } catch (err) {
        drifts.push(`${pkg}: 源码导入失败，核对无法进行：${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      if (!isDefinition(ns.default)) {
        drifts.push(`${pkg}: default 导出不是插件定义（须 export default definePlugin({ … })）`);
        continue;
      }
      const def = ns.default;
      if (def.name !== meta.name) drifts.push(`${pkg}.name: package.json=${meta.name} 代码=${def.name}`);
      const uses = (def.uses ?? {}) as Uses;
      const svc = meta.aalis?.service ?? {};
      const pairs: Array<[string, string[], string[]]> = [
        ['required', names(svc.required), names(depNames(uses, true))],
        ['optional', names(svc.optional), names(depNames(uses, false))],
      ];
      for (const [field, manifest, code] of pairs) {
        if (JSON.stringify(manifest) !== JSON.stringify(code)) {
          drifts.push(`${pkg}.${field}: package.json=[${manifest.join(',')}] 代码=[${code.join(',')}]`);
        }
      }
      const shown = asText(def.displayName);
      const displayName = shown === undefined ? undefined : toSource(shown);
      if (meta.displayName !== displayName) {
        drifts.push(
          `${pkg}.displayName: package.json=${JSON.stringify(meta.displayName)} 代码=${JSON.stringify(displayName)}`,
        );
      }
    }
    expect(audited).toBeGreaterThan(50); // 防自僵：现扫描面 60 包，塌方要出声
    expect(
      drifts,
      `双源漂移：定义的 name 是包名，aalis.service（市场/预检读它）与 default 定义的 uses（运行时真相）必须一致，` +
        `displayName 与定义的显示名原文一致。\n` +
        `修法=以代码为准更新 package.json（或反之，若代码漏声明）：\n${drifts.join('\n')}`,
    ).toEqual([]);
  }, 120_000);
});
