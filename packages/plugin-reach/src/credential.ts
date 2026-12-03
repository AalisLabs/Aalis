// ============================================================
// 触及凭据：按一次工具调用签发，带品牌符号，冻结
//
// 签发时的触及定下场所的主目录；命令在哪执行、判定、存储兜底、沙箱策略与取不取得到子进程环境每次按当时的触及。签发时
// 没有本地效果的，这次调用里一直没有：主目录与本会话临时区是签发时备的。
// ============================================================

import {
  judgeReach,
  REACH_CREDENTIAL,
  type Reach,
  type ReachAskReason,
  type ReachCredential,
  type ReachDecision,
  type ReachRequest,
  sandboxPolicyOf,
} from '@aalis/api-reach';
import { sandboxEnv } from './process-env.js';

interface CredentialDeps {
  /** 操作系统用户的主目录：沙箱里 npm 的用户配置从这里的 .npmrc 去掉 npm 的认证键 */
  userHome: string;
  /** 本实例环境变量名的前缀（api-host-paths 的 envPrefix）：这样开头的不交给沙箱里的命令 */
  instancePrefix: string;
  /** 在场所的主目录下取的 login shell 环境 */
  loginEnv(home: string): Promise<Record<string, string>>;
}

/** current 每次调用都算出这次调用当时的触及；notOwner 是主体不是 owner 时回给模型的缘由 */
export function issueCredential(
  current: () => Reach,
  deps: CredentialDeps,
  notOwner = '这一轮不只有 owner 的话',
): ReachCredential {
  const issued = current();
  const local = issued.exec === 'none' ? undefined : issued;
  const now = local ? current : () => issued;
  const credential: Omit<ReachCredential, typeof REACH_CREDENTIAL> = {
    get exec() {
      return now().exec;
    },
    ...(local && { home: local.home }),
    async require(request) {
      const reach = now();
      const decision = judgeReach(reach, request);
      if (decision.verdict === 'allow') return { allowed: true };
      const noLocal = reach.exec === 'none' && reach.cause === 'tier' ? '这个会话关掉了本机的读写与执行' : notOwner;
      return { allowed: false, message: explain(decision, request, noLocal) };
    },
    allows: (effect, realPath) => judgeReach(now(), { effect, path: realPath }).verdict === 'allow',
    sandboxPolicy: () => sandboxPolicyOf(now()),
    async processEnv(mode) {
      // 取环境要等（login shell 可能要好几秒，沙箱里的那一份还要读写文件）：开头与每次等完各看一次此刻有没有本地效果，
      // 等的期间关掉的不交出环境
      const live = () => {
        if (!local || now().exec === 'none') throw new Error('这次调用没有本地效果，没有子进程环境');
        return local;
      };
      const login = await deps.loginEnv(live().home);
      const env =
        mode === 'host' ? { ...login } : await sandboxEnv(login, live().sessionTmp, deps.userHome, deps.instancePrefix);
      live();
      return env;
    },
  };
  // 品牌不可枚举：展开或 Object.assign 复制出来、改了方法再转交的对象不带它
  return Object.freeze(Object.defineProperty(credential, REACH_CREDENTIAL, { value: true })) as ReachCredential;
}

/** 回给模型的话：要做什么、为什么不行、能不能申请 */
function explain(
  decision: Exclude<ReachDecision, { verdict: 'allow' }>,
  request: ReachRequest,
  noLocal: string,
): string {
  const subject = subjectOf(request);
  if (decision.verdict === 'ask') return `${subject}：${why(decision.reason)}，要 owner 批准，这里没有可用的审批`;
  switch (decision.rule) {
    case 'no-local-effect':
      return `${subject}：${noLocal}，没有本地效果`;
    case 'control-plane':
      return `${subject}：在宿主控制面里，任何档位都不能写；不可申请，不要尝试绕过`;
    case 'deny-read':
      return `${subject}：在拒读清单里；不可申请，不要尝试绕过`;
    case 'boundary-policy':
      return `${subject}：${why(decision.reason)}，越界策略是直接拒绝`;
  }
}

function subjectOf(request: ReachRequest): string {
  switch (request.effect) {
    case 'read':
      return `读 ${request.path}`;
    case 'write':
      return 'path' in request ? `写 ${request.path}` : `写编排定义 ${request.workflow}`;
    case 'exec':
      return request.host ? '在沙箱外执行命令' : '执行命令';
    case 'network':
      return { url: '访问模型给的网址', command: '执行要联网的命令', provider: '联网' }[request.via];
  }
}

function why(reason: ReachAskReason): string {
  switch (reason.kind) {
    case 'boundary':
      return {
        'read-path': '不在这个会话可读的范围里',
        'write-path': '超出了可写范围',
        'host-exec': '要在沙箱外执行',
        network: '这个会话默认不联网',
      }[reason.target];
    case 'landing':
      return '这里会被自动执行或用于持久化';
  }
}
