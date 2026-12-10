/**
 * 系统工具组 —— 系统信息与环境感知
 *
 * 提供：
 * - system_info: 获取操作系统和运行时环境信息
 * - env_get: 读取环境变量
 * - system_time: 获取当前时间和时区信息
 * - cwd: 查询当前目录与场所的主目录（unix `pwd` 的对应物）
 * - cd:  切换当前目录（unix `cd` 的对应物）：写会话字段，文件工具的相对路径与 exec 都按它
 */

import * as os from 'node:os';
import * as process from 'node:process';
import { localCall } from '@aalis/api-storage';
import type { BoundTools } from '@aalis/api-tools';
import type { LocalDeps } from './local.js';

export function registerSystemTools(tools: BoundTools, config: LocalDeps): void {
  // ==================== system_info ====================
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'system_info',
        description:
          '获取当前系统的详细信息，包括操作系统、CPU、内存、Node.js 版本等。' + '用于了解运行环境以做出合适的决策。',
        parameters: {
          type: 'object',
          properties: {},
          required: [],
          additionalProperties: false,
        },
      },
    },
    policy: { level: 2, confirm: false },
    handler: async () => {
      const cpus = os.cpus();
      const totalMem = os.totalmem();
      const freeMem = os.freemem();

      return JSON.stringify({
        os: {
          platform: os.platform(),
          release: os.release(),
          arch: os.arch(),
          hostname: os.hostname(),
          type: os.type(),
        },
        cpu: {
          model: cpus[0]?.model ?? 'unknown',
          cores: cpus.length,
        },
        memory: {
          total: formatBytes(totalMem),
          free: formatBytes(freeMem),
          used: formatBytes(totalMem - freeMem),
          usagePercent: Math.round(((totalMem - freeMem) / totalMem) * 100),
        },
        runtime: {
          node: process.version,
          v8: process.versions.v8,
          pid: process.pid,
          uptime: `${Math.round(process.uptime())}s`,
        },
        user: {
          name: os.userInfo().username,
          shell: os.userInfo().shell ?? undefined,
        },
      });
    },
  });

  // ==================== env_get ====================
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'env_get',
        description: '读取一个或多个环境变量的值。不会返回敏感的密钥类变量。',
        parameters: {
          type: 'object',
          properties: {
            names: {
              type: 'array',
              description: '要查询的环境变量名列表',
              items: { type: 'string' },
            },
            pattern: {
              type: 'string',
              description: '使用前缀模式匹配环境变量（如 "NODE_" 返回所有 NODE_ 开头的变量）',
            },
          },
          required: [],
          additionalProperties: false,
        },
      },
    },
    policy: { level: 'owner', confirm: false },
    touches: ['local:read'],
    handler: async (args, callCtx) => {
      // 环境变量里有密钥：读之前与读那些读写都要批的位置一样交判定
      const { credential } = await localCall(config, callCtx);
      const verdict = await credential.require([{ effect: 'read', env: true }], callCtx.approveFor);
      if (!verdict.allowed) return JSON.stringify({ error: verdict.message });
      const names = args.names as string[] | undefined;
      const pattern = args.pattern as string | undefined;

      const sensitivePatterns = [
        /key/i,
        /secret/i,
        /password/i,
        /token/i,
        /credential/i,
        /auth/i,
        /private/i,
        /apikey/i,
        /api_key/i,
      ];

      function isSensitive(name: string): boolean {
        return sensitivePatterns.some(p => p.test(name));
      }

      const result: Record<string, string | null> = {};

      if (names && names.length > 0) {
        for (const name of names) {
          if (isSensitive(name)) {
            result[name] = '[REDACTED - 敏感变量]';
          } else {
            result[name] = process.env[name] ?? null;
          }
        }
      } else if (pattern) {
        for (const [key, value] of Object.entries(process.env)) {
          if (key.startsWith(pattern)) {
            result[key] = isSensitive(key) ? '[REDACTED]' : (value ?? null);
          }
        }
      } else {
        return JSON.stringify({ error: '请提供 names 或 pattern 参数' });
      }

      return JSON.stringify({ variables: result });
    },
  });

  // ==================== system_time ====================
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'system_time',
        description: '获取当前系统时间、时区和 Unix 时间戳。',
        parameters: {
          type: 'object',
          properties: {},
          required: [],
          additionalProperties: false,
        },
      },
    },
    policy: { level: 0, confirm: false },
    handler: async () => {
      const now = new Date();
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
      const offsetParts =
        new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'shortOffset' })
          .formatToParts(now)
          .find(p => p.type === 'timeZoneName')?.value ?? '';
      return JSON.stringify({
        iso: now.toISOString(),
        local: now.toLocaleString('en-CA', { hour12: false }).replace(',', ''),
        timezone: tz,
        offset: offsetParts,
        utcOffsetHours: -now.getTimezoneOffset() / 60,
        unix: Math.floor(now.getTime() / 1000),
        unixMs: now.getTime(),
      });
    },
  });

  // ==================== cwd ====================
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'cwd',
        description:
          '查询当前目录与场所的主目录。类似 unix `pwd`。文件工具的相对路径与 exec 都按当前目录；用 cd 切换。',
        parameters: {
          type: 'object',
          properties: {},
          required: [],
          additionalProperties: false,
        },
      },
    },
    policy: { level: 0, confirm: false },
    handler: async (_args, callCtx) => {
      try {
        const { cwd, home } = (await localCall(config, callCtx)).credential;
        if (cwd === undefined) return JSON.stringify({ error: '这个会话没有本地效果，没有当前目录' });
        return JSON.stringify({ cwd, home });
      } catch (err) {
        return JSON.stringify({ error: err instanceof Error ? err.message : String(err) });
      }
    },
  });

  // ==================== cd ====================
  // 按读这个目录交判定，过了写会话字段（落盘，随会话留着）
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'cd',
        description: '切换当前目录（每个会话各一份）。接受绝对路径，或相对当前目录的路径（如 ../other）。',
        parameters: {
          type: 'object',
          properties: {
            target: {
              type: 'string',
              description: '目标目录：绝对路径，或相对当前目录的路径',
            },
          },
          required: ['target'],
          additionalProperties: false,
        },
      },
    },
    policy: { level: 'owner', inScope: 0, confirm: false },
    touches: ['local:read'],
    handler: async (args, callCtx) => {
      try {
        const local = await localCall(config, callCtx);
        const target = local.credential.at(args.target as string);
        const files = await local.open([{ effect: 'read', path: target }]);
        const info = await files.stat(target);
        if (!info.isDirectory) return JSON.stringify({ error: `不是目录：${info.path}` });
        await config.sessions.setCurrentDir(callCtx.sessionId, info.path);
        return JSON.stringify({ previousCwd: local.credential.cwd, cwd: info.path, message: '已切换当前目录' });
      } catch (err) {
        return JSON.stringify({ error: err instanceof Error ? err.message : String(err) });
      }
    },
  });
}

// ===== 辅助函数 =====

function formatBytes(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let value = bytes;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i++;
  }
  return `${value.toFixed(1)} ${units[i]}`;
}
