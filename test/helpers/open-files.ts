import { readdirSync } from 'node:fs';

/** 本进程此刻打开着几个文件与目录（macOS、Linux） */
export const openFiles = () => readdirSync('/dev/fd').length;
