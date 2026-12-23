// ============================================================
// routes/pages.ts — 声明式页面、会话面板与布局记录的 REST 路由
//
// 路径与返回形状见 api-webui 的 page.ts。页面的数据源与动作要把调用者交给插件：能到这些路由的请求都已登录，交的是 owner 的
// 身份（auth.ts 的 ownerIdentity）。不按请求再认一遍：认证中间件放行之后、到这里之前（静态文件中间件查文件的那一会儿）口令
// 可能已经换了，再认就认不出这个已放行的请求。闸门与校验在 pages.ts，这里只把请求交过去、把结果连同它要的渲染选项写回。
// 插件前端的字典是这一页所属插件的（插件名取实例 id 第一个「:」之前的部分），原样交出。布局记录存在插件数据里。
// ============================================================

import type { ErrorResponse, FrameTexts, WebuiAdminEvent } from '@aalis/api-webui';
import type { Logger } from '@aalis/core';
import { parseInstanceId } from '@aalis/schema-config';
import type express from 'express';
import { ownerIdentity } from '../auth.js';
import { LayoutFull, type LayoutStore, parseLayoutOperation } from '../layout.js';
import { renderWith, skipSchemaDefaults } from '../localize.js';
import type { PageRegistry, Reply } from '../pages.js';
import { route } from '../route.js';
import { t } from '../texts.js';

export function registerPageRoutes(
  expressApp: express.Express,
  deps: {
    registry: PageRegistry;
    layout: LayoutStore;
    send(event: WebuiAdminEvent): void;
    logger: Logger;
    /** 一个插件的字典，交给插件前端 */
    texts(plugin: string): FrameTexts;
  },
): void {
  const { registry, layout } = deps;
  const reply = <T>(res: express.Response<T | ErrorResponse>, { status, body, render }: Reply<T>) => {
    if (render) renderWith(res, render);
    res.status(status).json(body);
  };

  route(expressApp, 'GET /api/pages', (_req, res) => {
    const pages = registry.views();
    const inputs = pages.flatMap(page => Object.values(page.actions ?? {}).map(action => action.input));
    renderWith(res, { skip: skipSchemaDefaults(inputs) });
    res.json({ pages });
  });

  route(expressApp, 'GET /api/session-pages', async (req, res) => {
    reply(res, await registry.panelPages(req.query.sessionId));
  });

  route(expressApp, 'GET /api/pages/:instance/:pageKey/texts', (req, res) => {
    const { instance, pageKey } = req.params;
    if (!registry.placementOf({ instance, pageKey })) {
      return res.status(404).json({ error: t('pageMissing', { page: pageKey, instance }) });
    }
    // 字典是原样数据：译文表的键可能恰好是文字对象的那几个
    renderWith(res, { skip: () => true });
    res.json(deps.texts(parseInstanceId(instance).moduleName));
  });

  route(expressApp, 'GET /api/pages/:instance/:pageKey/data/:componentId', async (req, res) => {
    const { instance, pageKey, componentId } = req.params;
    reply(res, await registry.data(instance, pageKey, componentId, req.query, { caller: ownerIdentity() }));
  });

  route(expressApp, 'POST /api/pages/:instance/:pageKey/actions/:action', async (req, res) => {
    const { instance, pageKey, action } = req.params;
    reply(
      res,
      await registry.act(
        instance,
        pageKey,
        action,
        req.body,
        { caller: ownerIdentity() },
        req.socket.remoteAddress ?? '未知',
      ),
    );
  });

  route(expressApp, 'POST /api/pages/:instance/:pageKey/webpages/:componentId', async (req, res) => {
    const { instance, pageKey, componentId } = req.params;
    reply(res, await registry.openWebpage(instance, pageKey, componentId, req.body, { caller: ownerIdentity() }));
  });

  route(expressApp, 'DELETE /api/webpages/:token', (req, res) => {
    registry.closeWebpage(req.params.token);
    res.json({ ok: true });
  });

  route(expressApp, 'GET /api/layout', async (_req, res) => {
    try {
      res.json(await layout.read());
    } catch (err) {
      deps.logger.warn('读取布局记录失败:', err);
      res.status(500).json({ error: t('layoutReadFailed') });
    }
  });

  route(expressApp, 'POST /api/layout', async (req, res) => {
    const operation = parseLayoutOperation(req.body);
    if (!operation) {
      return res.status(400).json({ error: t('layoutOpInvalid') });
    }
    // 固定与打开插件标签只收此刻登记着、位置对的页面；其余只动记录，所属插件停用时也能改
    const wanted =
      operation.op === 'pin'
        ? { page: operation.page, placement: 'plugin', refusal: t('pinPluginOnly') }
        : operation.op === 'open-tab' && !('host' in operation.tab)
          ? { page: operation.tab, placement: 'session', refusal: t('openSessionOnly') }
          : undefined;
    if (wanted) {
      const placement = registry.placementOf(wanted.page);
      if (!placement) {
        return res
          .status(404)
          .json({ error: t('pageMissing', { page: wanted.page.pageKey, instance: wanted.page.instance }) });
      }
      if (placement !== wanted.placement) return res.status(400).json({ error: wanted.refusal });
    }
    try {
      const { records, changed } = await layout.apply(operation);
      if (changed) deps.send({ type: 'layout.changed' });
      res.json(records);
    } catch (err) {
      if (err instanceof LayoutFull) {
        res.status(409).json({ error: err.text });
        return;
      }
      deps.logger.warn('保存布局记录失败:', err);
      res.status(500).json({ error: t('layoutSaveFailed') });
    }
  });
}
