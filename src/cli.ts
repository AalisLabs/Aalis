import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runClient } from '@aalis/cli';

// monorepo 自托管的终端入口：连上这个部署里正在跑的实例（数据目录的规则同 src/index.ts 的宿主入口）
const appDir = dirname(dirname(fileURLToPath(import.meta.url)));
process.exitCode = await runClient({ appDir });
