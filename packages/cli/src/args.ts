// ════════════════════════════════════════════════════════════
// 终端客户端的参数：只认选实例的 `--data`、`--profile`（各有空格与等号两种写法）与帮助 `-h`、`--help`。
// 数据目录的其余规则（环境变量、缺省目录、两个来源冲突、profile 名的写法）归宿主的解析，见 instance.ts
// ════════════════════════════════════════════════════════════

export interface ClientArgs {
  data?: string;
  profile?: string;
  /** `-h` 或 `--help`：打印帮助后退出 */
  help: boolean;
}

/** 参数有误（不认识的参数、参数缺值，以及数据目录的参数与环境变量冲突）：一行报错退出 */
export class ClientArgsError extends Error {
  override name = 'ClientArgsError';
}

/**
 * `--` 跳过：经包管理器的脚本转交时它会原样传进来。别的参数一律报错：带着打错的参数照常连，会连到缺省的实例上。
 * 参数值缺省时取下一个参数，与宿主的启动命令同一个写法
 */
export function parseClientArgs(argv: readonly string[]): ClientArgs {
  const out: ClientArgs = { help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--') continue;
    if (arg === '-h' || arg === '--help') {
      out.help = true;
      continue;
    }
    const m = /^--(data|profile)(?:=(.*))?$/.exec(arg);
    if (!m) {
      throw new ClientArgsError(
        `Unknown argument ${arg.split('=')[0]}: the terminal client takes --data, --profile, --help`,
      );
    }
    const key = m[1] as 'data' | 'profile';
    const value = m[2] ?? argv[++i];
    if (!value) throw new ClientArgsError(`--${key} is missing a value`);
    out[key] = value;
  }
  return out;
}
