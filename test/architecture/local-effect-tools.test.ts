import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// ════════════════════════════════════════════════════════════
// 碰本机的第一方工具都经触及的判定。扫定义了工具的第一方插件（packages/plugin-*/src 里出现 `type: 'function'` 的，执行器
// plugin-tools 除外）的源码，认四类写法：经触及签发凭据或交判定（reach）、按本机路径读写文件（fs）、起进程（process）、
// 改插件配置（config）。命中的文件逐个登记理由，多了少了都红：新加的碰本机的写法要先写明它经不经判定、为什么。
//
// 交判定的工具声明碰的范围（touches）：执行器不在处理函数之前过守卫，判定交来时才过（没声明的会过两次）；声明了 touches 而不交
// 判定的，守卫一次都不过。所以声明了 touches 的插件正好是交判定的这些；各插件里哪些工具声明了碰哪些范围、门槛写没写由
// test/plugins/tool-policy-guard 启动插件核。已登记的文件里新加一个碰本机却不交判定的工具，这里抓不到，靠各工具自己的用例。
//
// 另：`_approval`（调用里写的原因与出沙箱的申请，执行器给要问的工具与起命令的工具补进参数表）只在执行器、工具契约与权限契约、
// 权限插件里出现，第一方工具的参数不撞它；用户工具校验 tool.yaml 时拒用它当参数名，触及插件给模型的环境说明写碰到受保护的路径
// 怎么申请，也提到它。
// ════════════════════════════════════════════════════════════

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');

type Kind = 'reach' | 'fs' | 'process' | 'config';

const PATTERNS: Record<Kind, RegExp> = {
  reach: /\bapproveFor\b|\blocalCall\(|\b(?:takeAttachments|readImages)\(/,
  fs: /\.local\(|\bresolveLocalPath\(|from 'node:fs(?:\/promises)?'/,
  process: /from 'node:child_process'|\.spawn\(|\.execFile\(|\bprepareCommand\(/,
  config: /\b(?:applyPluginConfig|setPluginConfig|setPluginEnabled)\(/,
};

/** 命中的文件（相对 packages/）：命中的几类与理由 */
const REGISTERED: Record<string, { kinds: Kind[]; why: string }> = {
  'plugin-checkpoint/src/index.ts': {
    kinds: ['fs'],
    why: 'resolveLocalPath 取数据目录 tmp 的真实路径，它下面的改动不记',
  },
  'plugin-checkpoint/src/service.ts': {
    kinds: ['fs'],
    why: '网页的回滚与撤销按回滚方交来的触及凭据开本机文件视图写回，不是模型调的工具；file_restore 的写入用工具那边交过判定的凭据开视图',
  },
  'plugin-checkpoint/src/tools.ts': {
    kinds: ['reach'],
    why: 'file_versions、file_restore 经 localCall 交判定：按给的路径读；看内容、恢复另按读留下旧版本的会话判，旧版本当时在读不得的别处的不给，恢复另加写',
  },
  'plugin-custom-skills/src/index.ts': {
    kinds: ['reach', 'fs'],
    why: '写技能的工具经 localCall 按要写的每个文件（删除、提升按整个文件夹）交判定，过了经本机文件视图写；resolveLocalPath 取全局技能目录的本机路径，交给技能注册表',
  },
  'plugin-custom-tools/src/index.ts': {
    kinds: ['reach', 'fs', 'process'],
    why: '用户工具与 exec 同：经 prepareCommand 按档位交判定，在沙箱里或本机起命令；写工具的工具经 localCall 按要写的每个文件（删除、提升按整个文件夹）交判定，过了经本机文件视图写；resolveLocalPath 取全局工具目录的本机路径',
  },
  'plugin-draw/src/gif.ts': {
    kinds: ['process'],
    why: '合成动图的 ffmpeg 是插件自己定的命令与参数，输入输出在它自己建的临时目录里，不收模型给的命令或本机路径',
  },
  'plugin-draw/src/index.ts': {
    kinds: ['reach'],
    why: 'draw_image、draw_animation 引用别的会话的图按读别的会话交判定，不碰本机',
  },
  'plugin-file-reader/src/index.ts': {
    kinds: ['reach', 'process'],
    why: 'read_uploaded_file 读别的会话收到的文件按读别的会话交判定；取 PDF 文字的 node 子进程是插件自己定的命令与参数，PDF 的字节经标准输入交，不收模型给的命令或本机路径',
  },
  'plugin-image-generation/src/index.ts': {
    kinds: ['reach'],
    why: 'generate_image 引用别的会话的图按读别的会话交判定，不碰本机',
  },
  'plugin-image-generation/src/prepare.ts': {
    kinds: ['process'],
    why: '交给图像服务之前重编码的 ffmpeg 是插件自己定的命令与参数，输入输出在它自己建的临时目录里，不收模型给的命令或本机路径',
  },
  'plugin-image-sender/src/index.ts': {
    kinds: ['reach'],
    why: 'send_attachment 的 path 与回复里写本机路径的媒体标记按读交判定；会话里的媒体按读别的会话交判定',
  },
  'plugin-mcp-client/src/index.ts': {
    kinds: ['reach', 'config'],
    why: 'mcp_set_server_enabled 改插件配置之前按写主配置文件交判定',
  },
  'plugin-media/src/ffmpeg.ts': {
    kinds: ['fs', 'process'],
    why: '抽帧、转码的 ffmpeg 是插件自己定的命令与参数，输入是会话附件或它自己的临时文件；存储地址经 resolveLocalPath 取本机路径只读给 ffmpeg，取用判定由交来地址的一方做（看图与转写工具过附件判据）',
  },
  'plugin-media/src/tools.ts': {
    kinds: ['reach'],
    why: 'analyze_image 和 transcribe_audio 的 path 按读交判定，会话里的媒体按读别的会话交判定',
  },
  'plugin-memory-history/src/index.ts': {
    kinds: ['reach'],
    why: 'recent_messages 取别的会话的消息按读别的会话交判定，不碰本机',
  },
  'plugin-memory-vector/src/index.ts': {
    kinds: ['reach'],
    why: 'memory_recall 取别的会话的记忆按读别的会话交判定，不碰本机',
  },
  'plugin-office/src/utils.ts': {
    kinds: ['reach'],
    why: '各格式的保存与插入本机图片经这里的 localCall 交判定，过了经本机文件视图读写',
  },
  'plugin-office/src/tools/pdf.ts': {
    kinds: ['reach', 'fs', 'process'],
    why: 'pdf_convert 的转换（soffice，插件自己定的命令）经 prepareCommand 按档位进沙箱或在本机起，命令本身、出沙箱的申请、输入按读、输出目录按写一起交判定；准了经本机文件视图取输入的真实路径、建输出目录',
  },
  'plugin-prompt-budget/src/index.ts': {
    kinds: ['reach'],
    why: 'prompt_budget_info 查别的会话的 token 用量按读别的会话交判定，不碰本机',
  },
  'plugin-publish-review/src/index.ts': {
    kinds: ['reach', 'fs'],
    why: 'site_publish、site_update 要发的文件夹经 localCall 按读交判定（更新另加作品的判定），过了经本机文件视图列目录、读文件；文件夹在范围内时每个要发的文件也要在范围内、不用问',
  },
  'plugin-scheduler/src/index.ts': {
    kinds: ['reach'],
    why: '建任务对目标会话交操作的判定；删、停、恢复任务交任务的判定（建它的那一轮的人都是主人），不碰本机',
  },
  'plugin-skills/src/index.ts': {
    kinds: ['fs'],
    why: '技能来源交来的目录仅供读取，按本会话启用的技能清单逐字匹配附属文件，核对真实路径与普通文件类型',
  },
  'plugin-subagent/src/subagents.ts': {
    kinds: ['reach'],
    why: 'session_send 对目标会话交读与操作两项判定，session_notify_idle 交读的判定，不碰本机',
  },
  'plugin-subagent/src/workflow/index.ts': {
    kinds: ['reach', 'fs'],
    why: 'workflow_define、workflow_remove 写、删工作流定义之前按定义文件的真实路径交判定；resolveLocalPath 取那个路径',
  },
  'plugin-tool-browser/src/index.ts': {
    kinds: ['process'],
    why: '下载浏览器的子进程是插件自己定的命令；截图写进会话附件，不收本机路径',
  },
  'plugin-tool-math/src/tools/symbolic.ts': {
    kinds: ['process'],
    why: 'math_symbolic 的 node 子进程是插件自己定的命令与参数，模型给的表达式经标准输入交给它算，不收命令或本机路径',
  },
  'plugin-tool-onebot/src/index.ts': {
    kinds: ['reach'],
    why:
      '取别的会话里的消息、转发、历史与群文件等按读别的会话交判定，撤回自己发的消息交读与操作两项；按群号或 QQ 号对窗口做事、' +
      '查资料的工具把那个窗口的聊天地址交会话管理，按操作或读判；都不碰本机',
  },
  'plugin-tool-session/src/index.ts': {
    kinds: ['reach'],
    why: '读历史与搜原话的工具取别的会话的按读别的会话交判定，不碰本机',
  },
  'plugin-tool-system/src/diff.ts': {
    kinds: ['process'],
    why: '/diff 用发指令的人的身份经触及签发凭据，经 prepareCommand 交判定（执行命令），按档位在沙箱里或本机起 git；判定要问的当面问发指令的 owner',
  },
  'plugin-tool-system/src/tools/file.ts': {
    kinds: ['reach'],
    why: '文件工具与 file_take 要碰的目标经 localCall 交判定，过了经本机文件视图读写',
  },
  'plugin-tool-system/src/tools/http.ts': {
    kinds: ['reach'],
    why: 'http_download 的保存位置按写交判定',
  },
  'plugin-tool-system/src/tools/shell.ts': {
    kinds: ['reach', 'process'],
    why: 'exec 经 prepareCommand 交判定（命令本身与出沙箱的申请），按档位与申请在沙箱里或本机起命令',
  },
  'plugin-tool-system/src/tools/system.ts': {
    kinds: ['reach'],
    why: 'env_get 按读环境变量交判定，cd 按读目标目录交判定；cwd 只读凭据',
  },
  'plugin-user-relation/src/tools.ts': {
    kinds: ['reach'],
    why: '读图的工具取别的会话来的事件、实体、边与人按读别的会话交判定，不碰本机',
  },
};

/** 准许写出 `_approval` 的包：工具契约定义常量，权限契约的说明与触及给模型的环境说明提到它；别处一律经常量引用 */
const APPROVAL_PACKAGES = new Set(['api-authority', 'api-tools', 'plugin-reach']);

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(entry.name) && !entry.name.endsWith('.d.ts') ? [path] : [];
  });
}

/** packages/<包>/src 下的源码：相对 packages/ 的路径与内容 */
function packageSources(pkg: string): Array<{ file: string; text: string }> {
  const src = join(ROOT, 'packages', pkg, 'src');
  if (!existsSync(src)) return [];
  return sourceFiles(src).map(path => ({
    file: relative(join(ROOT, 'packages'), path).split('\\').join('/'),
    text: readFileSync(path, 'utf8'),
  }));
}

const PACKAGES = readdirSync(join(ROOT, 'packages'));

/** 定义了工具的第一方插件（执行器除外） */
const TOOL_PLUGINS = PACKAGES.filter(
  pkg =>
    pkg.startsWith('plugin-') &&
    pkg !== 'plugin-tools' &&
    packageSources(pkg).some(({ text }) => text.includes("type: 'function'")),
);

const kindsOf = (text: string) => (Object.keys(PATTERNS) as Kind[]).filter(kind => PATTERNS[kind].test(text));

describe('碰本机的第一方工具', () => {
  it('定义了工具的插件里命中四类写法的文件都登记了理由，登记表里没有不再命中的', () => {
    const found: Record<string, Kind[]> = {};
    for (const pkg of TOOL_PLUGINS) {
      for (const { file, text } of packageSources(pkg)) {
        const kinds = kindsOf(text);
        if (kinds.length > 0) found[file] = kinds;
      }
    }
    const registered = Object.fromEntries(Object.entries(REGISTERED).map(([file, { kinds }]) => [file, kinds]));
    expect(found).toEqual(registered);
    for (const [file, { why }] of Object.entries(REGISTERED)) expect(why.length, file).toBeGreaterThan(0);
  });

  it('声明了 touches 的插件正好是交判定的那些', () => {
    const packageOf = (file: string) => file.split('/')[0];
    const judging = new Set(
      Object.entries(REGISTERED)
        .filter(([, { kinds }]) => kinds.includes('reach'))
        .map(([file]) => packageOf(file)),
    );
    const touching = new Set(
      TOOL_PLUGINS.filter(pkg => packageSources(pkg).some(({ text }) => /\btouches: \[/.test(text))),
    );
    expect(touching).toEqual(judging);
  });

  it('`_approval` 只在工具契约、权限契约与触及的环境说明里写出，别处经工具契约的常量引用', () => {
    const found = new Set(PACKAGES.filter(pkg => packageSources(pkg).some(({ text }) => text.includes('_approval'))));
    expect(found).toEqual(APPROVAL_PACKAGES);
  });

  it('四类写法的认法', () => {
    expect(kindsOf('const verdict = await callCtx.approveFor([judgment]);')).toEqual(['reach']);
    expect(kindsOf('const local = await localCall(config, callCtx);')).toEqual(['reach']);
    expect(kindsOf('const [uri] = await takeAttachments([ref], callCtx, services, refusal);')).toEqual(['reach']);
    expect(kindsOf('const images = await readImages(refs, callCtx, services);')).toEqual(['reach']);
    expect(kindsOf("import { readFile } from 'node:fs/promises';")).toEqual(['fs']);
    expect(kindsOf('const files = storage.use.local(credential);')).toEqual(['fs']);
    expect(kindsOf("await storage.resolveLocalPath(uri, 'write');")).toEqual(['fs']);
    expect(kindsOf("import { spawn } from 'node:child_process';")).toEqual(['process']);
    expect(kindsOf("await proc.execFile('ffmpeg', args);")).toEqual(['process']);
    expect(kindsOf('const child = proc.spawn(cmd, args);')).toEqual(['process']);
    expect(kindsOf('const start = await prepareCommand(services, command);')).toEqual(['process']);
    expect(kindsOf('await host.setPluginConfig(name, next);')).toEqual(['config']);
    expect(kindsOf('const approveForAll = 1;')).toEqual([]);
    expect(kindsOf('// 起进程不 import node:child_process')).toEqual([]);
  });
});
