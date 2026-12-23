import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// ════════════════════════════════════════════════════════════
// 资源配对绊线：把「拿到资源立刻登记清理」的纪律从文档变成机器检查。
//
// 背景：门面注册（on/provide/…）的清理是自动的；作者自管资源（定时器、
// watcher）的释放登记靠纪律——这是唯一无法被注册表看见的泄漏类别
// （记录只能点名"注册过的"，从未登记的资源任何枚举都列不出）。
// 本绊线是文件级启发式：出现获取词而无配对词即红。误报进白名单并写明理由。
//
// 词汇表刻意窄（宁漏勿噪）：只收"泄漏之王"级的模式。扩词前先确认
// 配对词能唯一辨识，别把 `.close()` 这类到处都是的词当证据。
//
// 2026-09 扩两条「外部调用配对」：fetch 须带 abort、子进程须带 timeout。两条都对着
// 真实事故证明过非装饰（embedding-openai / asr-openai / maimai 的 fetch 无超时钉住整轮；
// whisper 子进程无 timeout 则 spawn 不武装 killTree、永不 settle）。
// 白名单按「规则 + 文件」而非仅文件：白掉一个文件的 fetch 不该让它对 setInterval 也盲。
// ════════════════════════════════════════════════════════════

const PACKAGES = join(__dirname, '../../packages');

/** 误报白名单：`规则id 包名/相对路径` → 理由。新增必须写理由。 */
const WHITELIST = new Map<string, string>([
  // fetch：浏览器端代码，与不是调用的字样
  ['fetch plugin-webui-server/auth.ts', '登录页模板串内的浏览器端 JS'],
  ['fetch plugin-webui-server/client-switch-page.ts', '页面模板串内的浏览器端 JS'],
  ['fetch plugin-network/egress.ts', '网络服务替调用方连固定服务：时限由调用方经 init.signal 给（契约写明），不另设'],
  // spawn：契约、实现方、以及寿命由外部决定的进程
  ['spawn api-process/index.ts', '契约声明，无实现'],
  ['spawn api-sandbox/index.ts', '起的进程句柄交回调用方，随调用方给的中止信号停'],
  ['spawn plugin-sandbox-os/linux.ts', '沙箱里的转发起的命令，随沙箱停'],
  ['spawn plugin-sandbox-os/located.ts', '起的进程句柄交回调用方，随调用方给的与本插件的中止信号停'],
  ['spawn plugin-sandbox-os/gate.ts', '挂好、核对之前停住的当场杀掉；放行的句柄交回调用方，随它给的中止信号停'],
  ['spawn plugin-sandbox-os/windows.ts', '问各个卷挂在哪与起组件，都随调用方给的与本插件的中止信号停'],
  ['spawn plugin-process-local/index.ts', 'ProcessService 实现方，timeout 的武装逻辑在此'],
  ['spawn runtime/restart.ts', '进程自重生与回滚安装：寿命由用户/外部决定，不设超时'],
  [
    'spawn create-aalis/cli.ts',
    '脚手架在终端前台跑 npm install：装项目依赖时输出直通终端，用户看着进度；取模板包时写明正在下载。两处都按 Ctrl+C 中止，耗时随网络与包量变，没有合理上限',
  ],
  ['spawn plugin-asr-whisper-cpp/index.ts', '时限经中止信号给（AbortSignal.timeout），到时由进程服务按进程组停掉'],
  ['spawn plugin-webui-server/auth.ts', '以 detached 方式启动浏览器，fire-and-forget 不等其结束'],
  [
    'spawn plugin-trigger-laya/sidecar.ts',
    '常驻侧车：寿命由托管方管（启动超时后 SIGKILL，停止时先 SIGTERM、超时再 SIGKILL），不设整体超时',
  ],
  // 声明可转后台的工具（RegisteredTool.background）：等多久由工具执行器的让出时限管（对话回合里到时转后台、回合照常往下走，
  // 不在对话回合里的调用到时被中止），停只认执行器给这次调用的中止信号，不另设「到时就杀」的超时
  ['spawn plugin-draw/gif.ts', 'draw_animation 声明可转后台，两遍 ffmpeg 编码随执行器给这次调用的中止信号停'],
]);

interface Rule {
  id: string;
  name: string;
  /** 命中即视为"获取了资源" */
  acquire: RegExp;
  /** 同文件出现任一即视为"有配对释放" */
  release: RegExp;
}

const RULES: Rule[] = [
  {
    id: 'interval',
    name: 'setInterval 需配对 clearInterval 或 onDispose',
    acquire: /\bsetInterval\s*\(/,
    release: /\bclearInterval\b|\bonDispose\b/,
  },
  {
    // 本仓惯例是 `import { watch as fsWatch }` 别名调用——正则必须双收，
    // 否则规则对真实 watcher 全盲（曾实测 0 命中的假绿灯）。
    id: 'watch',
    name: 'fs.watch/watchFile/fsWatch 需配对 close/unwatchFile 或 onDispose',
    acquire: /\bfs\.watch(File)?\s*\(|\bwatchFile\s*\(|\bfsWatch\s*\(/,
    release: /\.close\(\)|\bunwatchFile\b|\bonDispose\b/,
  },
  {
    // 调用方与工具执行面都没有外层超时：一个不带 signal 的 fetch 就能把整轮对话一直阻塞。
    id: 'fetch',
    name: 'fetch 需配对 AbortSignal/AbortController/signal:',
    acquire: /\bfetch\s*\(/,
    release: /\bAbortSignal\b|\bAbortController\b|\bsignal\s*:/,
  },
  {
    // LocalProcessService.spawn 只在 opts.timeout > 0 时才武装 killTree；不传则子进程不退 wait() 永不 settle。
    id: 'spawn',
    name: 'execFile/spawn 需配对 timeout:',
    acquire: /\b(execFile|spawn)\s*\(/,
    release: /\btimeout\s*:/,
  },
];

function* walk(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === 'node_modules' || name === 'dist') continue;
      yield* walk(full);
    } else if (/\.(ts|tsx)$/.test(name) && !name.endsWith('.d.ts')) {
      yield full;
    }
  }
}

describe('自管资源配对绊线（作者纪律的机器化）', () => {
  it('packages/*/src 下的资源获取都有同文件配对释放（或在白名单说明理由）', () => {
    const violations: string[] = [];
    for (const pkg of readdirSync(PACKAGES)) {
      const src = join(PACKAGES, pkg, 'src');
      let entries: string[];
      try {
        entries = [...walk(src)];
      } catch {
        continue; // 无 src 目录的包
      }
      for (const file of entries) {
        const rel = `${pkg}/${file.slice(src.length + 1)}`;
        const content = readFileSync(file, 'utf-8');
        for (const rule of RULES) {
          if (WHITELIST.has(`${rule.id} ${rel}`)) continue;
          if (rule.acquire.test(content) && !rule.release.test(content)) {
            violations.push(`${rel} —— ${rule.name}`);
          }
        }
      }
    }
    expect(
      violations,
      `发现未配对的自管资源（拿到资源必须同文件登记释放，见 docs/guide/third-party-plugin.md 生命周期节；` +
        `确属误报则加入本文件 WHITELIST 并写理由）:\n${violations.join('\n')}`,
    ).toEqual([]);
  });

  it('白名单条目都还命中它的规则：规则 id 存在、文件在、有获取词而没有配对词（防僵尸白名单与拼错 id）', () => {
    const rules = new Map(RULES.map(rule => [rule.id, rule]));
    const stale = [...WHITELIST.keys()].filter(key => {
      const rule = rules.get(key.slice(0, key.indexOf(' ')));
      const [pkg, ...rest] = key.slice(key.indexOf(' ') + 1).split('/');
      const file = join(PACKAGES, pkg, 'src', ...rest);
      if (!rule || !existsSync(file)) return true;
      const content = readFileSync(file, 'utf-8');
      return !rule.acquire.test(content) || rule.release.test(content);
    });
    expect(stale).toEqual([]);
  });
});
