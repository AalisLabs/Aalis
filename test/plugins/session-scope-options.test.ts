import { afterEach, describe, expect, it } from 'vitest';
import { contributions } from '../../packages/api-contributions/src/index.js';
import type { App } from '../../packages/core/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { startSettings } from '../fixtures/session-settings.js';

// ════════════════════════════════════════════════════════════
// 「能读到的会话」与「自动带进来的会话」的可选项（贡献点 webui:options，来源 session-types-multi-party 与 session-types）：
// 「全部」在最前、标 all；已登记的适配器按平台名排，声明了类型的平台按声明的先后列各类型、归在适配器名下（界面上组名一格三态），
// 没声明的整个平台一项（类型按 private）；同一平台有几个适配器时按先登记的；会话表里带创建来源、又不是适配器的（别的接入面
// 建的 owner 的会话）也各一项。读范围那个只列多方的类型：一对一窗口与 owner 的面只有同一个场所的在范围内，勾不勾不改结果。
// ════════════════════════════════════════════════════════════

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

const ONEBOT = {
  adapterName: 'OneBot',
  platform: 'onebot',
  sessionTypes: [
    { name: 'group', label: '群', multiParty: true },
    { name: 'private', label: '私聊', multiParty: false },
    { name: 'channel', multiParty: true },
  ],
};
const WEBUI = { adapterName: 'WebUI', platform: 'webui' };
/** 同一平台后登记的另一个适配器：不按它列 */
const ONEBOT_LATER = { adapterName: 'zz-later', platform: 'onebot', sessionTypes: [{ name: 'zz', multiParty: true }] };
const onebot = { id: 'onebot', label: 'OneBot' };

/** 装了 WebUI 与 OneBot（OneBot 两个）适配器、会话表里有一个别的接入面建的会话时，来源 source 交的可选项（文字取原文） */
async function optionsOf(source: string) {
  const { app, sm } = await startSettings({ adapters: [WEBUI, ONEBOT, ONEBOT_LATER] });
  apps.push(app);
  await sm.createSession(undefined, { createdFrom: 'console' });
  const found = app
    .bind({ contributions })
    .contributions.use.collect('webui:options')
    .find(({ spec }) => spec.id === source);
  if (!found) throw new Error(`没有可选项来源 ${source}`);
  return toSource(await found.spec.list());
}

describe('范围的可选项', () => {
  it('自动带进来的会话：全部类型，含一对一窗口与 owner 的面；类型没写名字的写类型名', async () => {
    expect(await optionsOf('session-types')).toEqual([
      { value: '*', label: '全部', all: true },
      { value: 'console:private', label: 'console' },
      { value: 'onebot:group', label: '群', group: onebot },
      { value: 'onebot:private', label: '私聊', group: onebot },
      { value: 'onebot:channel', label: 'channel', group: onebot },
      { value: 'webui:private', label: 'WebUI' },
    ]);
  });

  it('能读到的会话：只列多方的类型', async () => {
    expect(await optionsOf('session-types-multi-party')).toEqual([
      { value: '*', label: '全部', all: true },
      { value: 'onebot:group', label: '群', group: onebot },
      { value: 'onebot:channel', label: 'channel', group: onebot },
    ]);
  });
});
