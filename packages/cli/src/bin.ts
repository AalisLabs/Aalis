#!/usr/bin/env node
// `aalis` 命令：连上当前目录所在项目里正在跑的实例，部署目录见 findAppDir
import { findAppDir } from './app-dir.js';
import { currentDir, runClient } from './index.js';

const cwd = currentDir();
process.exitCode = await runClient({ appDir: cwd === undefined ? undefined : findAppDir(cwd) });
