// 子进程载入的解析钩子（source-process.ts 起 node 时用 --import 给它）：同 vitest.config.ts 的别名，把 `@aalis/<包>` 裸导入
// 指向 packages/<包>/src/index.ts，由 node 自带的剥类型执行
import { registerHooks } from 'node:module';

const packages = new URL('../../packages/', import.meta.url);
registerHooks({
  resolve(specifier, context, next) {
    const match = /^@aalis\/([a-z0-9-]+)$/.exec(specifier);
    if (match) return { url: new URL(`${match[1]}/src/index.ts`, packages).href, shortCircuit: true };
    return next(specifier, context);
  },
});
