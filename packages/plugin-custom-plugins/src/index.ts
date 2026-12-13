// ============================================================
// @aalis/plugin-custom-plugins — 装载内容目录里的插件包
//
// 本插件的内容目录（self:/custom-plugins）下每个子目录是一个插件包：写在数据里、不经安装集。激活时把这个目录交给宿主的插件来源
// 接上并对一遍，之后目录变了、静下来再对：新出现的装载，构建产物变了的重新导入，不在了的卸下。本插件关掉时撤掉这个来源，
// 从它装载的插件随之卸下。目录里的插件引哪些包时与宿主共用一份由本插件定（{@link shared}）；认包、导入与卸下是宿主的事
// （见 api-plugin-source 的 addDirectory）。
// ============================================================

import { pluginSource } from '@aalis/api-plugin-source';
import { storage } from '@aalis/api-storage';
import type {} from '@aalis/api-webui'; // 加载插件定义的 subsystem 字段声明
import { definePlugin, lifecycle } from '@aalis/core';
import { TextError } from '@aalis/schema-i18n';
import { t } from './texts.js';

/** 目录变动之后等这么久没有新的变动才对一遍：一次构建会连着写好几个文件 */
const SETTLE_MS = 300;

/** 目录里的插件引这个包时与宿主共用一份：`@aalis/` 打头的（内核与各契约包），别的取插件自己文件夹里的 */
const shared = (specifier: string): boolean => specifier.startsWith('@aalis/');

export default definePlugin({
  name: '@aalis/plugin-custom-plugins',
  displayName: t('displayName'),
  subsystem: 'system',
  uses: { storage, source: pluginSource, lifecycle },
  async apply({ storage, source, lifecycle }) {
    if (!source.use.addDirectory) throw new TextError(t('noDirectorySource'));
    const content = storage.use.content;
    await content.mkdir('');
    const directory = source.use.addDirectory(await content.resolveLocalPath(''), { shared });
    // 从这个目录装载的插件不靠本插件（本插件不提供服务），等它们关完不会与本激活互等。等：本插件关完之后再起时，
    // 上一次装载的都已卸下，新的一次才认得出目录里的是没人登记的包
    lifecycle.use.onDispose(() => directory.remove());

    let timer: ReturnType<typeof setTimeout> | undefined;
    const unwatch = content.watch('', () => {
      clearTimeout(timer);
      timer = setTimeout(() => void directory.sync(), SETTLE_MS);
    });
    lifecycle.use.onDispose(() => {
      unwatch();
      clearTimeout(timer);
    });
    // 不等这一遍：目录里的插件各自起，其中有初始化迟迟不返回的也不挡本插件
    void directory.sync();
  },
});
