import { afterEach, describe, expect, it } from 'vitest';
import {
  type ExecutionGuardContext,
  type OperationPolicy,
  UNDECLARED_POLICY,
} from '../../packages/api-authority/src/index.js';
import { worksSite } from '../../packages/api-publish/src/index.js';
import { type PluginDefinition, provide } from '../../packages/core/src/index.js';
import checkpoint from '../../packages/plugin-checkpoint/src/index.js';
import customSkills from '../../packages/plugin-custom-skills/src/index.js';
import customTools from '../../packages/plugin-custom-tools/src/index.js';
import draw from '../../packages/plugin-draw/src/index.js';
import fileReader from '../../packages/plugin-file-reader/src/index.js';
import imageGeneration from '../../packages/plugin-image-generation/src/index.js';
import imageSender from '../../packages/plugin-image-sender/src/index.js';
import maimai from '../../packages/plugin-maimai/src/index.js';
import mcpClient from '../../packages/plugin-mcp-client/src/index.js';
import media from '../../packages/plugin-media/src/index.js';
import memoryHistory from '../../packages/plugin-memory-history/src/index.js';
import memoryVector from '../../packages/plugin-memory-vector/src/index.js';
import office from '../../packages/plugin-office/src/index.js';
import okx from '../../packages/plugin-okx-trading/src/index.js';
import promptBudget from '../../packages/plugin-prompt-budget/src/index.js';
import publishReview from '../../packages/plugin-publish-review/src/index.js';
import scheduler from '../../packages/plugin-scheduler/src/index.js';
import skills from '../../packages/plugin-skills/src/index.js';
import subagent from '../../packages/plugin-subagent/src/index.js';
import todoList from '../../packages/plugin-todo-list/src/index.js';
import browser from '../../packages/plugin-tool-browser/src/index.js';
import math from '../../packages/plugin-tool-math/src/index.js';
import toolOnebot from '../../packages/plugin-tool-onebot/src/index.js';
import sessionTools from '../../packages/plugin-tool-session/src/index.js';
import toolSystem from '../../packages/plugin-tool-system/src/index.js';
import { backgroundTaskTools } from '../../packages/plugin-tools/src/background-tools.js';
import userProfile from '../../packages/plugin-user-profile/src/index.js';
import userRelation from '../../packages/plugin-user-relation/src/index.js';
import websearch from '../../packages/plugin-websearch-serper/src/index.js';
import { toolRequest } from '../fixtures/tool-call.js';
import {
  type Around,
  memoryAndModel,
  onebotOnline,
  toolPlugins,
  vectorBackends,
  withLocalContent,
  withSkills,
} from '../fixtures/tool-plugins.js';

// ════════════════════════════════════════════════════════════
// 第一方工具的权限声明：碰本机的、取别的会话的、放大开销或跨会话生效的，与 onebot 群管那一批。
// 读的是插件登记进工具表的声明（经插件自己的辅助函数包装之后的），不是源码文本。
// 没写声明的工具只有 owner、要确认，所以这里核的是显式写出的值。
// ════════════════════════════════════════════════════════════

const plugins = toolPlugins();
afterEach(() => plugins.dispose());

/** 发布审核要的作品站、审批与权限：只为让它激活的替身 */
const worksHost: Around = {
  async before(app) {
    const host = app.bind({ provide }).provide;
    host.use(worksSite, { urlOf: async () => '', management: {} as never });
  },
};

/** 检查点要的：记忆，与给得出本机路径的存储 */
const checkpointHost: Around = {
  async before(app) {
    await memoryAndModel.before?.(app);
    await withLocalContent.before?.(app);
  },
};

/** 只启动这一个插件，交出它登记的工具名到声明 */
async function policiesOf(definition: PluginDefinition, config: Record<string, unknown> = {}, around: Around = {}) {
  const registry = await plugins.boot(definition, config, around);
  return new Map(registry.getAll().map(tool => [tool.name, tool.policy]));
}

/** 这些工具的声明；有没登记的直接失败 */
function pick(all: Map<string, OperationPolicy>, names: readonly string[]) {
  return Object.fromEntries(
    names.map(name => {
      const policy = all.get(name);
      if (!policy) throw new Error(`${name} 没登记`);
      return [name, policy];
    }),
  );
}

const MCP_CONFIG = { servers: [{ id: 'zz', command: process.execPath, args: ['-e', 'process.exit(3)'] }] };

describe('碰本机的第一方工具：普通门槛只有 owner', () => {
  it('读写文件、看旧版本与恢复、cd、跑命令、office 的读写、发文件、看图与转写另有范围内门槛 0，都不声明确认', async () => {
    const system = await policiesOf(toolSystem);
    const found = {
      ...pick(system, [
        'cd',
        'exec',
        'file_append',
        'file_delete',
        'file_edit',
        'file_info',
        'file_list',
        'file_mkdir',
        'file_move',
        'file_read',
        'file_search',
        'file_tree',
        'file_write',
      ]),
      ...pick(await policiesOf(office), [
        'doc_add_image',
        'doc_save',
        'pdf_save',
        'pdf_convert',
        'ppt_add_image',
        'ppt_save',
        'excel_save',
      ]),
      ...pick(await policiesOf(checkpoint, {}, checkpointHost), ['file_versions', 'file_restore']),
      ...pick(await policiesOf(imageSender), ['send_attachment']),
      ...pick(await policiesOf(media), ['analyze_image', 'transcribe_audio']),
    };
    for (const [name, policy] of Object.entries(found)) {
      expect(policy, name).toEqual({ level: 'owner', inScope: 0, confirm: false });
    }
  });

  it('下载、读环境变量、工作流定义的写入、开关 MCP 服务器没有范围内门槛', async () => {
    const found = {
      ...pick(await policiesOf(toolSystem), ['http_download', 'env_get']),
      ...pick(await policiesOf(subagent), ['workflow_define']),
      ...pick(await policiesOf(mcpClient, MCP_CONFIG), ['mcp_set_server_enabled']),
    };
    for (const [name, policy] of Object.entries(found)) {
      expect({ level: policy.level, inScope: policy.inScope }, name).toEqual({ level: 'owner', inScope: undefined });
    }
  });

  it('技能：使用的（查、加载、读附属文件）0 级；写技能（往本机的技能目录写，另交判定）只限 owner、不确认', async () => {
    const own = (all: Map<string, OperationPolicy>) =>
      Object.fromEntries([...all].filter(([name]) => !name.startsWith('background_')));
    expect(own(await policiesOf(skills))).toEqual({
      load_skill: { level: 0, confirm: false },
      list_skills: { level: 0, confirm: false },
      skill_list_files: { level: 0, confirm: false },
      skill_read_file: { level: 0, confirm: false },
    });
    const authoring = own(await policiesOf(customSkills, {}, withSkills));
    for (const name of ['load_skill', 'list_skills', 'skill_list_files', 'skill_read_file']) delete authoring[name];
    expect(authoring).toEqual({
      skill_create: { level: 'owner', confirm: false },
      skill_update: { level: 'owner', confirm: false },
      skill_delete: { level: 'owner', confirm: false },
      skill_add_file: { level: 'owner', confirm: false },
      skill_remove_file: { level: 'owner', confirm: false },
      skill_promote: { level: 'owner', confirm: false },
    });
  });

  it('http_request、system_info：2 级、不确认', async () => {
    expect(pick(await policiesOf(toolSystem), ['http_request', 'system_info'])).toEqual({
      http_request: { level: 2, confirm: false },
      system_info: { level: 2, confirm: false },
    });
  });
});

describe('放大开销或跨会话生效的：只有 owner、要确认', () => {
  it('子代理的建、删、改设置；工作流的定义、跑、删', async () => {
    const found = pick(await policiesOf(subagent), [
      'subagent_create',
      'subagent_delete',
      'subagent_set_setting',
      'workflow_define',
      'workflow_run',
      'workflow_remove',
    ]);
    for (const [name, policy] of Object.entries(found)) {
      expect(policy, name).toEqual({ level: 'owner', confirm: true });
    }
  });

  it('停自己会话里的后台任务与自己派的子代理：0 级、不确认', async () => {
    // 后台任务工具是工具表自带的，不经插件登记
    const background = new Map(
      backgroundTaskTools({ limits: { maxWaitSeconds: 1 } } as never).map(t => [
        t.definition.function.name,
        t.policy ?? UNDECLARED_POLICY,
      ]),
    );
    expect({
      ...pick(await policiesOf(subagent), ['subagent_stop']),
      ...pick(background, ['background_stop']),
    }).toEqual({
      subagent_stop: { level: 0, confirm: false },
      background_stop: { level: 0, confirm: false },
    });
  });

  it('定时任务的建、删、停、启：范围内 0 级、不确认，范围外只有 owner（建任务按目标会话判，删、停、启按任务的主人判）', async () => {
    const found = pick(await policiesOf(scheduler), [
      'scheduler_create_job',
      'scheduler_remove_job',
      'scheduler_pause_job',
      'scheduler_resume_job',
    ]);
    for (const [name, policy] of Object.entries(found)) {
      expect(policy, name).toEqual({ level: 'owner', inScope: 0, confirm: false });
    }
  });

  it('子代理的只读查询 2 级、不确认：低于 2 级的看不到别人派出的子代理与能传话的会话', async () => {
    expect(pick(await policiesOf(subagent), ['subagent_wait', 'session_list'])).toEqual({
      subagent_wait: { level: 2, confirm: false },
      session_list: { level: 2, confirm: false },
    });
  });

  it('浏览器里动页面的 1 级（会话里在场的人共用页面与登录态），打开网页与只读的 0 级', async () => {
    const all = await policiesOf(browser);
    for (const name of ['browser_click', 'browser_type', 'browser_close_page']) {
      expect(all.get(name), name).toEqual({ level: 1, confirm: false });
    }
    for (const name of ['browser_navigate', 'browser_get_text', 'browser_get_links', 'browser_screenshot']) {
      expect(all.get(name), name).toEqual({ level: 0, confirm: false });
    }
  });
});

/** 按会话判定取用权限的 OneBot 工具 */
const ONEBOT_TAKE = [
  'onebot_get_session_history',
  'onebot_get_msg',
  'onebot_get_recent_msgs',
  'onebot_download_attachment',
  'onebot_get_forward_msg',
  'onebot_get_essence_msg_list',
  'onebot_get_group_notice',
  'onebot_get_group_files',
  'onebot_download_group_file',
];

describe('取别的会话的工具：普通门槛只有 owner，范围内门槛照原先的门槛', () => {
  it('会话之间传话：范围内（本会话树与同一个场所）1 级、不确认，范围外只有 owner（往对方会话里送消息是操作，对方那一轮的回复交回本会话是读）', async () => {
    expect(pick(await policiesOf(subagent), ['session_send'])).toEqual({
      session_send: { level: 'owner', inScope: 1, confirm: false },
    });
  });

  it('读历史的三个 1 级；取消息与附件、看平台上最近几条、取转发、列精华与公告、列群文件与取群文件的 0 级；跨会话近期消息与向量召回 1 级；读收到的文件、画图引用会话里的图 0 级', async () => {
    const found = {
      ...pick(await policiesOf(sessionTools), [
        'session_get_history',
        'session_read_message',
        'session_search_messages',
      ]),
      ...pick(await policiesOf(toolOnebot, {}, onebotOnline), ONEBOT_TAKE),
      ...pick(await policiesOf(memoryHistory, {}, memoryAndModel), ['recent_messages']),
      ...pick(await policiesOf(memoryVector, {}, vectorBackends), ['memory_recall']),
      ...pick(await policiesOf(fileReader), ['read_uploaded_file']),
      ...pick(await policiesOf(draw), ['draw_image', 'draw_animation']),
    };
    expect(Object.fromEntries(Object.entries(found).map(([name, p]) => [name, [p.level, p.inScope]]))).toEqual({
      session_get_history: ['owner', 1],
      session_read_message: ['owner', 1],
      session_search_messages: ['owner', 1],
      onebot_get_session_history: ['owner', 1],
      onebot_get_msg: ['owner', 0],
      onebot_get_recent_msgs: ['owner', 0],
      onebot_download_attachment: ['owner', 0],
      onebot_get_forward_msg: ['owner', 0],
      onebot_get_essence_msg_list: ['owner', 0],
      onebot_get_group_notice: ['owner', 0],
      onebot_get_group_files: ['owner', 0],
      onebot_download_group_file: ['owner', 0],
      recent_messages: ['owner', 1],
      memory_recall: ['owner', 1],
      read_uploaded_file: ['owner', 0],
      draw_image: ['owner', 0],
      draw_animation: ['owner', 0],
    });
  });

  it('发布审核：列目的地、列作品、看作品 0 级、不碰范围；备稿读本机、与文件工具读文件同一档；发布与下线按作品的主人，发布两行门槛都只有 owner、下线范围内 0 级；都不确认', async () => {
    const { registered } = await plugins.boot(publishReview, {}, worksHost);
    expect(registered.map(tool => [tool.definition.function.name, tool.policy, tool.touches])).toEqual([
      ['site_destinations', { level: 0, confirm: false }, undefined],
      ['site_list', { level: 0, confirm: false }, undefined],
      ['site_get', { level: 0, confirm: false }, undefined],
      ['site_unpublish', { level: 'owner', inScope: 0, confirm: false }, ['work:operate']],
      ['site_prepare', { level: 'owner', inScope: 0, confirm: false }, ['local:read']],
      ['site_publish', { level: 'owner', confirm: false }, ['work:operate']],
    ]);
  });

  it('关系图读图的 17 个碰读别的会话，普通门槛只有 owner、范围内门槛 0、不确认；改图的 7 个照旧 1 级、不确认', async () => {
    const { registered } = await plugins.boot(userRelation, { extractionEnabled: false }, memoryAndModel);
    const writes = [
      'user_relation_rename_node',
      'user_relation_correct_edge',
      'user_relation_delete_node',
      'user_relation_delete_edge',
      'user_relation_merge_nodes',
      'user_relation_change_entity_kind',
      'user_relation_split_alias',
    ];
    const declared = registered.map(tool => [tool.definition.function.name, tool.policy, tool.touches] as const);
    const reads = declared.filter(([name]) => !writes.includes(name));
    expect(reads).toHaveLength(17);
    for (const [name, policy, touches] of reads) {
      expect([policy, touches], name).toEqual([{ level: 'owner', inScope: 0, confirm: false }, ['session:read']]);
    }
    for (const [name, policy, touches] of declared.filter(([name]) => writes.includes(name))) {
      expect([policy, touches], name).toEqual([{ level: 1, confirm: false }, undefined]);
    }
  });

  it('取别的会话的工具都声明了 touches：执行器不在处理函数之前过守卫，守卫只在处理函数交判定时判（不取别的会话的照旧在处理函数之前判）', async () => {
    /** 每个插件的这几个工具各调一次（参数过得了参数表），交出守卫收到的 [工具名, 带没带判定] */
    const guardedOf = async (definition: PluginDefinition, calls: Record<string, object>, around: Around = {}) => {
      const registry = await plugins.boot(definition, {}, around);
      const guarded: ExecutionGuardContext[] = [];
      registry.setExecutionGuard(async ctx => {
        guarded.push(ctx);
        return { ok: false, reason: 'zz-拒' };
      });
      for (const [name, args] of Object.entries(calls)) {
        await registry.execute(name, args as Record<string, unknown>, toolRequest({ sessionId: 's', inbound: {} }));
      }
      return guarded.map(ctx => [ctx.name, ctx.judgments !== undefined]);
    };
    const image = 'data:image/png;base64,AAAA';
    const guarded = [
      ...(await guardedOf(
        sessionTools,
        {
          session_get_history: { sessionId: 'zz-other' },
          session_read_message: { sessionId: 'zz-other', at: 1 },
          session_search_messages: { text: 'zz' },
        },
        memoryAndModel,
      )),
      ...(await guardedOf(
        toolOnebot,
        {
          onebot_get_session_history: { target_type: 'group', target_id: '1' },
          onebot_get_msg: { message_id: '1' },
          onebot_download_attachment: { message_id: '1' },
          onebot_get_forward_msg: { id: '1' },
          onebot_recall_self: { group_id: '1' },
          onebot_get_essence_msg_list: { group_id: '1' },
          onebot_get_group_notice: { group_id: '1' },
          onebot_get_group_files: { group_id: '1' },
          onebot_download_group_file: { group_id: '1', file_id: 'f/1', name: 'a.txt' },
          onebot_get_login_info: {},
        },
        onebotOnline,
      )),
      ...(await guardedOf(imageSender, { send_attachment: { kind: 'image', url: 'https://example.invalid/a.png' } })),
      ...(await guardedOf(media, {
        analyze_image: { image },
        transcribe_audio: { audio: 'https://example.invalid/a.mp3' },
      })),
      ...(await guardedOf(memoryHistory, { recent_messages: {} }, memoryAndModel)),
      ...(await guardedOf(memoryVector, { memory_recall: { query: 'zz' } }, vectorBackends)),
      ...(await guardedOf(fileReader, { read_uploaded_file: { ref: 'attachments:/s/a.0123456789abcdef.txt' } })),
      ...(await guardedOf(draw, { draw_image: { source: '<p>x</p>' }, draw_animation: { source: '<p>x</p>' } })),
    ];
    expect(guarded.filter(([, take]) => !take)).toEqual([['onebot_get_login_info', false]]);
    expect(guarded.filter(([, take]) => take).map(([name]) => name)).toEqual(
      expect.arrayContaining([
        'send_attachment',
        'analyze_image',
        'transcribe_audio',
        'recent_messages',
        'memory_recall',
        'read_uploaded_file',
        'draw_image',
        'draw_animation',
      ]),
    );
  });
});

describe('onebot 按群号或 QQ 号对一个窗口做事、查资料的：本会话所在的窗口在范围内', () => {
  /** 群管九个 */
  const ADMIN = [
    'onebot_group_ban',
    'onebot_group_whole_ban',
    'onebot_group_kick',
    'onebot_leave_group',
    'onebot_set_group_card',
    'onebot_set_group_name',
    'onebot_set_group_special_title',
    'onebot_set_group_admin',
    'onebot_approve_join_request',
  ];
  /** 发删群公告 */
  const NOTICE = ['onebot_send_group_notice', 'onebot_delete_group_notice'];
  /** 两行都是 0 级的操作 */
  const OPERATE = [
    'onebot_send_group_sign',
    'onebot_poke',
    'onebot_send_forward_msg',
    'onebot_forward_single_msg',
    'onebot_recall_self',
  ];
  /** 按群号或 QQ 号查资料的九个 */
  const READ = [
    'onebot_get_group_info',
    'onebot_get_group_member_info',
    'onebot_get_group_member_list',
    'onebot_get_self_mute_status',
    'onebot_get_group_honor_info',
    'onebot_get_group_shut_list',
    'onebot_get_group_join_requests',
    'onebot_get_stranger_info',
    'onebot_resolve_session_id',
  ];

  it('群管范围内 0 级、范围外 2 级；发删群公告范围内 0、范围外 1；群打卡、戳一戳、发合并转发、原样转发、撤回自己与查资料的两行都是 0 级；都不声明确认', async () => {
    const onebot = await policiesOf(toolOnebot, {}, onebotOnline);
    const expected = (names: string[], policy: object) => names.map(name => [name, policy]);
    expect([...ADMIN, ...NOTICE, ...OPERATE, ...READ].map(name => [name, onebot.get(name)])).toEqual([
      ...expected(ADMIN, { level: 2, inScope: 0, confirm: false }),
      ...expected(NOTICE, { level: 1, inScope: 0, confirm: false }),
      ...expected([...OPERATE, ...READ], { level: 0, inScope: 0, confirm: false }),
    ]);
  });

  it('其余 11 个（列全部的、只给消息 id 的、机器人账号自己的人际关系与处理申请）0 级、不确认，不判', async () => {
    const onebot = await policiesOf(toolOnebot, {}, onebotOnline);
    const judged = new Set([...ADMIN, ...NOTICE, ...OPERATE, ...READ, ...ONEBOT_TAKE]);
    const rest = [...onebot].filter(([name]) => name.startsWith('onebot_') && !judged.has(name));
    expect(rest).toHaveLength(11);
    for (const [name, policy] of rest) expect(policy, name).toEqual({ level: 0, confirm: false });
  });
});

describe('起命令的工具', () => {
  it('声明了 sandboxed 的正好是 exec 与 pdf_convert，碰本机的读写、命令与联网', async () => {
    const sandboxed = [
      ...(await plugins.boot(toolSystem, {}, {})).registered,
      ...(await plugins.boot(office, {}, {})).registered,
    ].filter(tool => tool.sandboxed);
    const command = ['local:exec', 'local:read', 'local:write', 'local:network'];
    expect(sandboxed.map(tool => [tool.definition.function.name, tool.touches])).toEqual([
      ['exec', command],
      ['pdf_convert', command],
    ]);
  });
});

describe('声明了 touches 的工具', () => {
  it('交判定的插件里声明了 touches 的正好是交判定的工具，写明碰哪些「对象:动作」，门槛都写明', async () => {
    /** 这个插件声明了 touches 的工具名到它碰的范围；它们都写了门槛 */
    const touchesOf = async (
      definition: PluginDefinition,
      config: Record<string, unknown> = {},
      around: Around = {},
    ) => {
      const { registered } = await plugins.boot(definition, config, around);
      const touching = registered.filter(tool => tool.touches);
      for (const tool of touching) expect(tool.policy, tool.definition.function.name).toBeDefined();
      return Object.fromEntries(touching.map(tool => [tool.definition.function.name, tool.touches]));
    };
    const read = ['local:read'];
    const write = ['local:write'];
    const readWrite = ['local:read', 'local:write'];
    const readNetwork = ['local:read', 'local:network'];
    const command = ['local:exec', 'local:read', 'local:write', 'local:network'];
    const session = ['session:read'];
    const operate = ['session:operate'];
    const attachment = ['session:read', 'local:read'];
    expect({
      system: await touchesOf(toolSystem),
      office: await touchesOf(office),
      checkpoint: await touchesOf(checkpoint, {}, checkpointHost),
      imageSender: await touchesOf(imageSender),
      media: await touchesOf(media),
      skills: await touchesOf(skills),
      customSkills: await touchesOf(customSkills, {}, withSkills),
      customTools: await touchesOf(customTools, {}, withLocalContent),
      subagent: await touchesOf(subagent),
      mcpClient: await touchesOf(mcpClient, MCP_CONFIG),
      sessionTools: await touchesOf(sessionTools),
      toolOnebot: await touchesOf(toolOnebot, {}, onebotOnline),
      memoryHistory: await touchesOf(memoryHistory, {}, memoryAndModel),
      memoryVector: await touchesOf(memoryVector, {}, vectorBackends),
      fileReader: await touchesOf(fileReader),
      publishReview: await touchesOf(publishReview, {}, worksHost),
      scheduler: await touchesOf(scheduler),
      promptBudget: await touchesOf(promptBudget),
    }).toEqual({
      system: {
        cd: read,
        env_get: read,
        exec: command,
        file_append: readWrite,
        file_delete: write,
        file_edit: readWrite,
        file_info: read,
        file_list: read,
        file_mkdir: write,
        file_move: write,
        file_read: read,
        file_search: read,
        file_take: ['session:read', 'local:write'],
        file_tree: read,
        file_write: write,
        http_download: ['local:write', 'local:network'],
      },
      office: {
        doc_add_image: readNetwork,
        doc_save: write,
        excel_save: write,
        pdf_convert: command,
        pdf_save: write,
        ppt_add_image: readNetwork,
        ppt_save: write,
      },
      checkpoint: {
        file_restore: ['local:read', 'local:write', 'session:read'],
        file_versions: ['local:read', 'session:read'],
      },
      imageSender: { send_attachment: attachment },
      media: { analyze_image: attachment, transcribe_audio: attachment },
      skills: {},
      customSkills: {
        skill_add_file: write,
        skill_create: write,
        skill_delete: write,
        skill_promote: write,
        skill_remove_file: write,
        skill_update: write,
      },
      customTools: {
        custom_tool_create: write,
        custom_tool_delete: write,
        custom_tool_promote: write,
        custom_tool_show: read,
        custom_tool_update: write,
      },
      subagent: {
        session_notify_idle: session,
        session_send: ['session:read', 'session:operate'],
        workflow_define: write,
        workflow_remove: write,
      },
      mcpClient: { mcp_set_server_enabled: write },
      sessionTools: {
        session_get_history: session,
        session_read_message: session,
        session_search_messages: session,
      },
      toolOnebot: {
        onebot_download_group_file: session,
        onebot_get_essence_msg_list: session,
        onebot_get_forward_msg: session,
        onebot_get_group_files: session,
        onebot_get_group_notice: session,
        onebot_get_msg: session,
        onebot_get_recent_msgs: session,
        onebot_download_attachment: session,
        onebot_get_session_history: session,
        onebot_recall_self: ['session:read', 'session:operate'],
        onebot_send_group_notice: operate,
        onebot_delete_group_notice: operate,
        onebot_group_ban: operate,
        onebot_group_whole_ban: operate,
        onebot_group_kick: operate,
        onebot_leave_group: operate,
        onebot_set_group_card: operate,
        onebot_set_group_name: operate,
        onebot_set_group_special_title: operate,
        onebot_set_group_admin: operate,
        onebot_approve_join_request: operate,
        onebot_send_group_sign: operate,
        onebot_poke: operate,
        onebot_send_forward_msg: operate,
        onebot_forward_single_msg: ['session:read', 'session:operate'],
        onebot_get_group_info: session,
        onebot_get_group_member_info: session,
        onebot_get_group_member_list: session,
        onebot_get_self_mute_status: session,
        onebot_get_group_honor_info: session,
        onebot_get_group_shut_list: session,
        onebot_get_group_join_requests: session,
        onebot_get_stranger_info: session,
        onebot_resolve_session_id: session,
      },
      memoryHistory: { recent_messages: session },
      memoryVector: { memory_recall: session },
      fileReader: { read_uploaded_file: session },
      publishReview: {
        site_prepare: read,
        site_publish: ['work:operate'],
        site_unpublish: ['work:operate'],
      },
      scheduler: {
        scheduler_create_job: operate,
        scheduler_pause_job: ['job:operate'],
        scheduler_remove_job: ['job:operate'],
        scheduler_resume_job: ['job:operate'],
      },
      promptBudget: { prompt_budget_info: session },
    });
  });

  it('声明了 parallel（同一步里可以和别的同时做）的都不改东西：写明碰什么的只碰各种读与联网，都不声明确认', async () => {
    const booted: [PluginDefinition, Record<string, unknown>?, Around?][] = [
      [toolSystem],
      [office],
      [checkpoint, {}, checkpointHost],
      [imageSender],
      [media],
      [customSkills, {}, withSkills],
      [customTools, {}, withLocalContent],
      [subagent],
      [mcpClient, MCP_CONFIG],
      [sessionTools],
      [toolOnebot, {}, onebotOnline],
      [memoryHistory, {}, memoryAndModel],
      [memoryVector, {}, vectorBackends],
      [fileReader],
      [publishReview, {}, worksHost],
      [scheduler],
      [promptBudget],
      [browser],
      [draw],
      [imageGeneration, { apiKey: 'zz-key' }],
      [maimai, { developerToken: 'zz-token' }],
      [math],
      [okx, { apiKey: 'zz-key', secretKey: 'zz-secret', passphrase: 'zz-pass', enableTrading: true }],
      [todoList, {}, memoryAndModel],
      [userProfile, {}, memoryAndModel],
      [userRelation, {}, memoryAndModel],
      [websearch, { apiKey: 'zz-key' }],
    ];
    // 后台任务工具是工具表自带的，不经插件登记
    const parallel = backgroundTaskTools({ limits: { maxWaitSeconds: 1 } } as never).filter(tool => tool.parallel);
    for (const [definition, config, around] of booted)
      parallel.push(...(await plugins.boot(definition, config, around)).registered.filter(tool => tool.parallel));
    expect(parallel.length).toBeGreaterThan(100);
    const changing = parallel.filter(
      ({ policy, touches = [] }) =>
        !policy || policy.confirm || touches.some(each => !each.endsWith(':read') && each !== 'local:network'),
    );
    expect(changing.map(tool => tool.definition.function.name)).toEqual([]);
  });
});
