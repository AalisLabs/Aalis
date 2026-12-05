import { DATA_DIR_NAME, envPrefix, type HostPaths } from '@aalis/api-host-paths';

/**
 * `--help` 打印的用法。还没连上实例、取不到界面语言，与宿主自己的提示一样用英文；命令名、环境变量名与显示名取自应用名
 */
export function helpText({ name, displayName }: Pick<HostPaths, 'name' | 'displayName'>): string {
  const env = envPrefix(name);
  return [
    `Usage: ${name} [--data <dir> | --profile <name>]`,
    '',
    `Connects this terminal to the ${displayName} instance running on a data directory.`,
    `Start ${displayName} first; the terminal connects through its WebUI server.`,
    '',
    'Options:',
    `  --data <dir>      data directory of the instance (default: ${DATA_DIR_NAME}/ in the deployment directory; env ${env}DATA)`,
    `  --profile <name>  use ${DATA_DIR_NAME}-<name>/ in the deployment directory (env ${env}PROFILE)`,
    '  -h, --help        print this help and exit',
    '',
    `In the terminal, /help lists the commands of ${displayName} and Ctrl+G shows the keys.`,
    '/new starts another session; /resume lists your sessions, and /resume <number or id> returns to one.',
    "/continue resumes the current session's interrupted turn.",
    `Ctrl+C leaves the terminal; ${displayName} keeps running.`,
    '',
  ].join('\n');
}
