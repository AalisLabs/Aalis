import { LogHub } from '@aalis/schema-log';

/**
 * 本进程的日志中枢：宿主给 App 的日志器写进它，控制台与文件日志、host-logs 服务读它。宿主在一个进程里只有一份，
 * 中枢随它也只有一个。
 */
export const logHub = new LogHub();
