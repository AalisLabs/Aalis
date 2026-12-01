import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';

/**
 * 起浏览器的用例各用一个临时目录：profiles 指给系统临时目录（TMPDIR，Windows 上是 TEMP、TMP），用户数据目录建在这里。puppeteer
 * 配置里的临时目录（PUPPETEER_TMP_DIR、.puppeteerrc 的 temporaryDirectory）先去掉：配了的话用户数据目录建在那里，profiles
 * 一直是空的，「不留用户数据目录」的断言守不住。configuration 是真的 puppeteer 的配置，用例可以改；restore 还原环境变量与整份
 * 配置、删掉这个目录
 */
export function chromiumProfiles(
  configuration: Record<string, unknown>,
  prefix: string,
): { root: string; profiles: string; restore(): void } {
  const saved = { ...configuration };
  delete configuration.temporaryDirectory;
  const root = mkdtempSync(join(tmpdir(), prefix));
  const profiles = join(root, 'profiles');
  mkdirSync(profiles);
  for (const key of ['TMPDIR', 'TEMP', 'TMP']) vi.stubEnv(key, profiles);
  return {
    root,
    profiles,
    restore() {
      vi.unstubAllEnvs();
      for (const key of Object.keys(configuration)) delete configuration[key];
      Object.assign(configuration, saved);
      rmSync(root, { recursive: true, force: true });
    },
  };
}
