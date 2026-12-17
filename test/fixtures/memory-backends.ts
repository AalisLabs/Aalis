import { type MemoryService, memory } from '../../packages/api-memory/src/index.js';
import { App, services } from '../../packages/core/src/index.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import { SQLiteMemoryService } from '../../packages/plugin-memory-sqlite/src/index.js';
import { silentLogger } from '../helpers/silent-logger.js';
import { fakeMongoMemory } from './fake-mongo.js';
import { openFilesMemory } from './files-memory.js';

const { DatabaseSync } = process.getBuiltinModule('node:sqlite');

/** 两个上限：各家按自己的方式配（inmemory 与 files 经插件配置，另两家经构造参数） */
type Limits = { rangeQueryLimit?: number; crossSessionMaxLimit?: number };

/** 开一份空的记忆后端；stop 关掉它（files 另删掉临时目录） */
export type OpenMemory = (limits?: Limits) => Promise<{ mem: MemoryService; stop: () => Promise<void> }>;

/**
 * 第一方的四家后端，同一组用例逐家跑。sqlite 用内存库；mongodb 用集合替身直接构造（见 fake-mongo），不连任何 mongod；
 * files 经插件开在临时目录里
 */
export const MEMORY_BACKENDS: ReadonlyArray<readonly [string, OpenMemory]> = [
  [
    'inmemory',
    async limits => {
      const app = new App({ logger: silentLogger() });
      await app.plugins.register(memoryInMemory, limits);
      const mem = app.bind({ services }).services.use.get(memory);
      if (!mem) throw new Error('memory 服务未就绪');
      return { mem, stop: () => app.stop() };
    },
  ],
  [
    'sqlite',
    async limits => ({
      mem: new SQLiteMemoryService(new DatabaseSync(':memory:'), {
        rangeQueryLimit: 500,
        crossSessionMaxLimit: 1000,
        ...limits,
        logger: { warn() {} },
      }),
      stop: async () => {},
    }),
  ],
  ['mongodb', async limits => ({ mem: fakeMongoMemory(limits).mem, stop: async () => {} })],
  [
    'files',
    async limits => {
      const { mem, stop } = await openFilesMemory(limits);
      return { mem, stop };
    },
  ],
];
