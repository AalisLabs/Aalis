import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Judgment } from '../../packages/api-authority/src/index.js';
import { sessionSettings } from '../../packages/api-session-settings/src/index.js';
import { type RegisteredTool, tools } from '../../packages/api-tools/src/index.js';
import type { App } from '../../packages/core/src/index.js';
import officePlugin from '../../packages/plugin-office/src/index.js';
import reachPlugin from '../../packages/plugin-reach/src/index.js';
import { registerNetwork } from '../fixtures/network.js';
import {
  dir,
  ownerTurn,
  projectSession,
  type ReachDirs,
  reachDirs,
  removeDirs,
  startReach,
} from '../fixtures/reach-host.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// office 的保存与读图用本机的真实路径：文件名与图片来源接在会话的当前目录后（没有时是场所的主目录），按写、按读交触及的判定，
// 过了经存储的本机文件视图读写，回的是真实路径。起真的触及插件、本地存储与会话管理，数据目录、安装集与操作系统用户的主目录都在
// 一个临时目录里；工具的处理函数直接调，取用判定由用例给（记下每次交来的判定）。
// ════════════════════════════════════════════════════════════

/** 1×1 的 PNG */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

let dirs: ReachDirs;
let savedHome: string | undefined;
const apps: App[] = [];

beforeEach(() => {
  dirs = reachDirs();
  savedHome = process.env.HOME;
  process.env.HOME = dirs.user;
});

afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  process.env.HOME = savedHome;
  removeDirs(dirs);
});

type Spec = Omit<RegisteredTool, 'pluginName'>;

/** 起触及与 office（工具表是记下登记的替身）；登记一个项目工作区并在里面建一个 owner 的会话，项目外另有一个目录 */
async function start() {
  const { app, host } = await startReach(dirs);
  apps.push(app);
  const registered = new Map<string, Spec>();
  host.provide.use(tools, {
    register: (tool: Spec) => {
      registered.set(tool.definition.function.name, tool);
      return () => registered.delete(tool.definition.function.name);
    },
    registerGroup: () => () => {},
  } as never);
  await registerNetwork(app);
  await app.plugins.register(officePlugin, {});
  await pluginsSettled(app);
  const settings = app.bind({ sessionSettings }).sessionSettings.use;
  const project = dir(join(dirs.base, 'proj'));
  const outside = dir(join(dirs.base, 'outside'));
  const session = await projectSession(host.sessionManager.use, project);
  const cards: Judgment[][] = [];
  let grant = false;
  /** 给了就拒，原因是它 */
  let refusal: string | undefined;
  const call = async (name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const tool = registered.get(name);
    if (!tool) throw new Error(`没有登记 ${name}`);
    const out = await tool.handler(args, {
      ...ownerTurn(session),
      approveFor: async judgments => {
        cards.push([...judgments]);
        if (refusal !== undefined) return { ok: false, reason: refusal };
        const asked = judgments.find(each => each.ok && each.ask !== undefined);
        return grant || !asked ? { ok: true } : { ok: false, reason: '没批' };
      },
    });
    return JSON.parse(out as string);
  };
  return {
    registered,
    project,
    outside,
    cards,
    call,
    tier: (value: string) => settings.update({ sessionId: session }, { plugin: reachPlugin.name, key: 'tier', value }),
    grantAll: () => {
      grant = true;
    },
    refuse: (reason: string | undefined) => {
      refusal = reason;
    },
  };
}

describe('office 用本机的真实路径', () => {
  it('碰本机的工具（保存、读图、转换）声明碰的范围（touches）：范围内门槛 0 级随判定生效', async () => {
    const { registered } = await start();
    for (const name of [
      'doc_save',
      'excel_save',
      'ppt_save',
      'pdf_save',
      'doc_add_image',
      'ppt_add_image',
      'pdf_convert',
    ]) {
      const tool = registered.get(name);
      expect(tool?.touches, name).toBeDefined();
      expect(tool?.policy, name).toEqual({ level: 'owner', inScope: 0, confirm: false });
    }
  });

  it('保存：文件名接在当前目录后，按写判、回真实路径；存到围栏外要问，没批不写、文档留着，批了再存；关闭档拒', async () => {
    const { project, outside, call, cards, tier, grantAll } = await start();
    const { docId } = await call('doc_create', { filename: 'out/r.docx' });
    expect(await call('doc_save', { docId })).toMatchObject({ path: join(project, 'out', 'r.docx') });
    expect(existsSync(join(project, 'out', 'r.docx'))).toBe(true);

    const sheet = await call('excel_create', { filename: join(outside, 'x.xlsx') });
    await expect(call('excel_save', { docId: sheet.docId })).rejects.toThrow('没批');
    expect(cards.at(-1)).toEqual([expect.objectContaining({ ok: true, inRange: false, ask: expect.any(String) })]);
    expect(existsSync(join(outside, 'x.xlsx'))).toBe(false);
    grantAll();
    expect(await call('excel_save', { docId: sheet.docId })).toMatchObject({ path: join(outside, 'x.xlsx') });

    await tier('off');
    const pdf = await call('pdf_create', { filename: 'p.pdf' });
    await expect(call('pdf_save', { docId: pdf.docId })).rejects.toThrow();
    expect(existsSync(join(project, 'p.pdf'))).toBe(false);
  });

  it('保存可另给 filename 指定存到哪，同样按写判，不给用建文档时的：没批时文档留着，换个位置再存', async () => {
    const { project, outside, registered, call, cards } = await start();
    for (const [create, save, name] of [
      ['doc_create', 'doc_save', 'a.docx'],
      ['excel_create', 'excel_save', 'a.xlsx'],
      ['ppt_create', 'ppt_save', 'a.pptx'],
      ['pdf_create', 'pdf_save', 'a.pdf'],
    ]) {
      const { parameters } = registered.get(save)?.definition.function ?? {};
      expect(parameters, save).toMatchObject({ properties: { filename: { type: 'string' } }, required: ['docId'] });
      const { docId } = await call(create, { filename: join(outside, name) });
      await expect(call(save, { docId }), save).rejects.toThrow('没批');
      expect(await call(save, { docId, filename: `kept/${name}` }), save).toMatchObject({
        path: join(project, 'kept', name),
      });
      expect(existsSync(join(project, 'kept', name)), save).toBe(true);
      expect(existsSync(join(outside, name)), save).toBe(false);
    }

    const { docId } = await call('doc_create', { filename: 'b.docx' });
    await expect(call('doc_save', { docId, filename: join(outside, 'b.docx') })).rejects.toThrow('没批');
    expect(cards.at(-1)).toEqual([expect.objectContaining({ ok: true, inRange: false, ask: expect.any(String) })]);
    expect(existsSync(join(outside, 'b.docx'))).toBe(false);
    expect(existsSync(join(project, 'b.docx'))).toBe(false);
  });

  it('读图：本机图片按读判，相对路径接在当前目录后；工作区档读整台机器，围栏外的照读、在范围内；读写都要批的要问，没批不读；关闭档拒', async () => {
    const { project, outside, call, cards, tier } = await start();
    mkdirSync(join(project, 'img'));
    writeFileSync(join(project, 'img', 'a.png'), PNG);
    writeFileSync(join(outside, 'b.png'), PNG);
    const ssh = dir(join(dirs.user, '.ssh'));
    writeFileSync(join(ssh, 'a.png'), PNG);
    const { docId } = await call('doc_create', { filename: 'r.docx' });
    expect(await call('doc_add_image', { docId, source: 'img/a.png' })).toMatchObject({ success: true });
    expect(cards.at(-1)).toEqual([{ ok: true, inRange: true }]);

    expect(await call('doc_add_image', { docId, source: join(outside, 'b.png') })).toMatchObject({ success: true });
    expect(cards.at(-1)).toEqual([{ ok: true, inRange: true }]);
    await expect(call('doc_add_image', { docId, source: join(ssh, 'a.png') })).rejects.toThrow('没批');
    expect(cards.at(-1)).toEqual([expect.objectContaining({ ok: true, ask: expect.any(String) })]);

    await tier('off');
    await expect(call('doc_add_image', { docId, source: 'img/a.png' })).rejects.toThrow();
  });

  it('读图：来源是网址时按联网交判定，档位许可联网的在范围内、不许可的要问；没放行不下载', async () => {
    const { call, cards, refuse, tier } = await start();
    const { docId } = await call('doc_create', { filename: 'u.docx' });
    // 本机回环地址：网络服务当不可信网址拒，不连出去；放行时报的是它的错
    const source = 'http://127.0.0.1:9/zz.png';
    refuse('<不许>');
    await expect(call('doc_add_image', { docId, source })).rejects.toThrow('<不许>');
    expect(cards.at(-1)).toEqual([{ ok: true, inRange: true }]);
    refuse(undefined);
    await expect(call('doc_add_image', { docId, source })).rejects.not.toThrow('<不许>');
    expect(cards).toHaveLength(2);

    for (const value of ['readonly', 'isolated']) {
      await tier(value);
      await expect(call('doc_add_image', { docId, source }), value).rejects.toThrow('没批');
      expect(cards.at(-1), value).toEqual([{ ok: true, inRange: false, ask: '联网：这个会话默认不联网' }]);
    }
    await tier('full');
    await expect(call('doc_add_image', { docId, source })).rejects.not.toThrow('没批');
    expect(cards.at(-1)).toEqual([{ ok: true, inRange: true }]);
  });
});
