import { describe, expect, it } from 'vitest';
import { parseInstanceId } from '../../packages/schema-config/src/index.js';

describe('parseInstanceId', () => {
  it('第一个 ":" 起是实例后缀，带不带 scope 同一规则，后缀里可以有 "/" 与 ":"', () => {
    expect(parseInstanceId('@scope/plugin:main')).toEqual({ moduleName: '@scope/plugin', suffix: 'main' });
    expect(parseInstanceId('@scope/plugin')).toEqual({ moduleName: '@scope/plugin' });
    expect(parseInstanceId('@scope/plugin:a/b')).toEqual({ moduleName: '@scope/plugin', suffix: 'a/b' });
    expect(parseInstanceId('plain:a:b')).toEqual({ moduleName: 'plain', suffix: 'a:b' });
    expect(parseInstanceId('plain')).toEqual({ moduleName: 'plain' });
    expect(parseInstanceId(':tail')).toEqual({ moduleName: '', suffix: 'tail' });
  });
});
