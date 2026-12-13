import type { WebuiRestRoutes } from '@aalis/api-webui';
import { expectTypeOf, it } from 'vitest';

it('安装指定版本必须同时给渠道，依赖预检可单独指定版本', () => {
  type Install = WebuiRestRoutes['POST /api/marketplace/install']['body'];
  type Check = WebuiRestRoutes['GET /api/marketplace/depgraph']['query'];
  const name = '@aalis/plugin-example';
  const version = '1.0.0';
  ({ name }) satisfies Install;
  ({ name, channel: 'stable' }) satisfies Install;
  ({ name, version, channel: 'beta' }) satisfies Install;
  // @ts-expect-error 指定安装版本时必须给渠道
  expectTypeOf({ name, version }).toMatchTypeOf<Install>();
  ({ name }) satisfies Check;
  ({ name, version }) satisfies Check;
});

it('卸载请求只声明包名和是否移除配置', () => {
  type Uninstall = WebuiRestRoutes['POST /api/marketplace/uninstall']['body'];
  expectTypeOf<keyof Uninstall>().toEqualTypeOf<'name' | 'removeConfig'>();
});
