import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

// ════════════════════════════════════════════════════════════
// 已删除的机制不留痕迹：下表的标识在仓库的代码、测试与文档里一处都不能再出现（CHANGELOG 与 core 契约文档里
// 按版本记历史的表格行记的是历史，不查）。
// 删掉一套机制时把它的标识加进来；某个标识日后被正当地重新用上，先改这里的说明再删行。
// ════════════════════════════════════════════════════════════

const ROOT = join(__dirname, '../..');
const SCAN_DIRS = ['packages', 'docs', 'test', 'src'];
const SCAN_FILES = ['README.md', 'CONTRIBUTING.md', 'package.json', 'knip.json', 'biome.json'];
const SKIP_DIRS = new Set(['node_modules', 'dist']);
/** 文档站的构建缓存 */
const SKIP_PATHS = new Set([join(ROOT, 'docs/.vitepress/cache')]);
const TEXT = /\.(ts|tsx|mts|js|mjs|md|json|ya?ml|vue|css)$/;
const SELF = relative(ROOT, __filename);

/** [标识, 删掉的是什么] */
const REMOVED: Array<[string, string]> = [
  ['session-confirm', '会话内文本确认的插件与契约，由 owner 审批与指令的意图确认取代'],
  ['setConfirmHandler', 'authority 的确认通道注册表'],
  ['inbound:confirm', '网关为文本确认回复设的入站相位'],
  ['TemporaryGrant', '确认后的临时授予'],
  ['createTempGrant', '确认后的临时授予'],
  ['revokeTemporaryGrant', '确认后的临时授予'],
  ['autoConfirmUntil', 'owner 限时免确认（/auto）'],
  ['pendingConfirm', '旧前端把下一句输入当确认回复'],
  ['确认相位', '网关为文本确认回复设的入站相位'],
  ['确认通道', 'authority 的确认通道注册表与各平台登记的确认通道'],
  ['自动确认', 'owner 限时免确认（/auto）'],
  ['WSIncomingSchema', 'WebUI 旧 /ws 协议，由会话协议与管理面推送取代'],
  ['WSOutgoing', 'WebUI 旧 /ws 协议，由会话协议与管理面推送取代'],
  ['subscribe_session', 'WebUI 旧 /ws 协议，由会话协议与管理面推送取代'],
  ['page_refresh', 'WebUI 旧 /ws 协议，由会话协议与管理面推送取代'],
  ['useDetailStream', '旧 WebUI 客户端'],
  ['aalis:activeSessionId', '旧 WebUI 客户端把当前会话存在浏览器里'],
  ['__new_chat__', '旧 WebUI 客户端的新会话哨兵'],
  ['DashboardPage', '旧 WebUI 客户端的仪表盘'],
  ['DynamicPage', '旧 WebUI 客户端的声明式页面渲染'],
  ['PluginConfigPage', '旧 WebUI 客户端的插件配置页'],
  ['fileRoot', 'WebUI 的文件管理页'],
  ['/api/files', 'WebUI 的文件管理页'],
  ['FilesPage', 'WebUI 的文件管理页'],
  ['uploaded-files', 'WebUI 宿主写死的上传文件列表'],
  ["services.get('file-reader')", 'WebUI 宿主按名探测上传文件的提供者'],
  ['/api/status', 'WebUI 的状态接口（按名探测上传能力）'],
  ['/api/tool-groups', 'WebUI 仪表盘的工具分组接口'],
  ['/api/llm-models', 'WebUI 仪表盘的模型列表接口'],
  ['/api/service-groups', 'WebUI 仪表盘的服务分组接口，插件区改按插件列表的 subsystem 分组'],
  ['ROOM_ONLY_CONFIG_KEYS', '写死的房间专属设置键：设置项改由字段声明适用的会话种类（appliesTo）'],
  ['omitRoomOnlyKeys', '写死的房间专属设置键：设置项改由字段声明适用的会话种类（appliesTo）'],
  ['sessionListSection', '会话列表分区函数，由会话种类函数 sessionKind 取代'],
  ['getPlatformProfiles', '平台档写在会话管理的插件配置里，改为宿主配置文档的 sessionConfig 按层读写'],
  ["'session:compress'", '压缩请求事件（没人监听也照样成功），由压缩服务 compression 取代'],
  ['DIFF_SOURCES', '审批事实按工具名写死的 diff 来源，由工具定义上声明的展示种类 display 取代'],
  ['enableSelfProfile', 'user-profile 的自档案：模型反思自己的输出再注入回所有会话'],
  ['selfReflectEveryNMessages', 'user-profile 的自档案'],
  ['selfReflectHistory', 'user-profile 的自档案'],
  ['maxSelfFacts', 'user-profile 的自档案'],
  ['selfFacts', 'user-profile 的自档案'],
  ['__self__', 'user-profile 的自档案键前缀'],
  ['profile.self', 'user-profile 查看与清空自档案的两条指令'],
  ['自档案', 'user-profile 的自档案'],
  ['自反思', 'user-profile 的自档案'],
  ['enableInstructions', 'user-profile 的第三方行为指令：从管理员发言里提取行为规则再注入所有会话'],
  ['instructionMinAuthority', 'user-profile 的第三方行为指令'],
  ['instructionExtractEveryNMessages', 'user-profile 的第三方行为指令'],
  ['instructionHistoryForExtraction', 'user-profile 的第三方行为指令'],
  ['maxInstructions', 'user-profile 的第三方行为指令'],
  ['maxInstructionCharsPerItem', 'user-profile 的第三方行为指令'],
  ['aalis:instructions', 'user-profile 的第三方行为指令存储的元数据命名空间'],
  ['user-profile-instructions', 'user-profile 清理第三方行为指令的回执来源'],
  ['第三方行为指令', 'user-profile 的第三方行为指令'],
  ['第三方行为准则', 'user-profile 注入的第三方行为指令块'],
  ['registerPage(', '页面与页面动作分两次登记、靠字符串名对上的旧接口，由 definePage 一次给出取代'],
  ['registerAction(', '页面与页面动作分两次登记、靠字符串名对上的旧接口，由 definePage 一次给出取代'],
  ["renderer: '", '页面交给界面内置渲染器的 renderer：页面默认声明式、需要自绘时用插件前端，权限页改为声明式页面'],
  ['WebuiFilePayload', '文件列以 base64 载荷回传文件，改为交存储地址、由宿主签发下载句柄'],
  ['/api/page-action', '旧的页面动作路由，由按组件取数与按动作调用的两条路由取代'],
  ['TAB_TITLES', '客户端写死的会话面板标签名，由 api-webui 的宿主标签集合 HOST_PANEL_TABS 与标签合成取代'],
  ['SESSION_TABS', '客户端写死的会话面板标签，由 api-webui 的宿主标签集合 HOST_PANEL_TABS 与标签合成取代'],
  ['thinkingMode', 'DeepSeek 的思考开关配置，由模型声明的思考档位与实例的默认档 thinking 取代'],
  ['reasoningEffort', 'DeepSeek 的推理强度配置，并进思考档位'],
  ['exec_background', 'plugin-tool-system 的后台命令，并进 exec：可转后台的工具由执行器转后台并登记成后台任务'],
  ['process_list', 'plugin-tool-system 的后台进程工具，由执行器的后台任务工具 background_list 等取代'],
  ['process_read', 'plugin-tool-system 的后台进程工具，由执行器的后台任务工具 background_output 取代'],
  ['process_kill', 'plugin-tool-system 的后台进程工具，由执行器的后台任务工具 background_stop 取代'],
  ['exec-bg:', '后台命令结束通知的来源前缀，由后台任务结束通知的 bg: 取代'],
  ["'exec-background'", '后台命令结束通知的种类，由后台任务结束通知的 background-task 取代'],
  ['ChildSessions', '左栏会话行上的子任务展开：左栏只列根会话，子会话在会话面板的「后台」标签里按会话树列出'],
  ['getTree', '会话管理服务的整棵会话树接口：没有调用方，会话树按 parentId 经 getChildren 逐层取'],
  ['SessionTreeNode', '会话管理服务的整棵会话树接口'],
  ['FileReaderService', 'plugin-file-reader 的 file-reader 服务：没有消费方，描述符又定义在实现包里'],
  ['stripFileBlocks', '会话服务按文件读取插件的私有格式剥掉提问里的文件块，由存档另记的发言人写的话与附件清单取代'],
  ['better-sqlite3', 'memory-sqlite 依赖的原生 SQLite 模块，由 Node 自带的 node:sqlite 取代'],
  ['AdapterGroup', 'create-aalis 的同类适配器组，由对话模型、平台与语义记忆几问取代'],
  ['baseEnabled', 'create-aalis 按档算基础集，由按所选算插件集的 pluginSet 取代'],
  ['fullCatalog', 'create-aalis 的 full 档目录，并进 pluginSet'],
  ['pasteKey', 'create-aalis 选了要密钥的插件后当场粘贴密钥的提问：只问装哪些插件，密钥在 WebUI 或配置文件里填'],
  ['当场粘贴', 'create-aalis 选了要密钥的插件后当场粘贴密钥的提问：只问装哪些插件，密钥在 WebUI 或配置文件里填'],
  ['MarketPackage', 'WebUI 市场页自带的包类型，改用 api-webui 的 MarketplacePackage 与 SystemComponent'],
  ['vnd.npm.install-v1', '市场按精简元数据取整份版本清单，改取每包的 /{包}/latest'],
  ['missingServices', 'webui-server 只看直接提供者的缺服务判据，由 api-doctor 沿依赖链追到根的 unmetDependencies 取代'],
  ['trimHistory', '记忆后端按保留条数归档，由全量压缩落定用的 archiveSpan 取代'],
  ['archiveOldest', '记忆后端归档最早的若干条活跃消息，由能留下其中几条原文的 archiveSpan 取代'],
  ['autoThreshold', '压缩服务的全局自动压缩线，由按会话取的 compressAt 取代'],
  ['autoCompressThreshold', '摘要插件的全局自动压缩线配置，由会话设置项 compressAt 取代'],
  ['selectMessagesToSummarize', '摘要插件按保留条数选待摘要区间，由全量压缩的切分点取代'],
  ['getHistoryProbeLimit', '摘要插件按条数探测历史，由全量压缩读全部活跃历史取代'],
  ['DEFAULT_SUMMARY_PROMPT', '摘要插件的内置摘要提示词，由按房间类别选的两套结构化摘要模板取代'],
  [
    'summaryTokenRatio',
    '摘要插件按会话窗口的比例定摘要的输出上限，由按自动压缩线的比例定预算的 summaryBudgetRatio 取代',
  ],
  ['createdBy', '会话的创建者类型（没有读者），由只在建档时写的创建来源 createdFrom 取代'],
  ['inferSessionScope', '按会话 id 约定推断会话类型与目标，由会话记下的聊天窗口 originChat 取代'],
  ['OWNER_ENTRY_PLATFORMS', '会话管理按入口平台名单判自动标题，由会话的创建来源 createdFrom 取代'],
  ['agent.historyLimit', '对话代理按运行态配置读历史条数的写法：historyLimit 是可按会话覆盖的字段，经读取器读'],
  ['registerProcessor', '媒体服务登记外部识别处理器：识图只用看图设置里选的、模型服务登记了看图能力的模型'],
  ['DescribeOptions', '媒体服务按附件种类自动选处理器的批量识别 describe 与它的选项'],
  ['imageRecognitionEnabled', 'OneBot 合并转发展开里图片识别的单独开关：转发里的图按媒体服务的后台识别与看图设置'],
  ['RoomAudience', '会话的受众（按会话 id 推出），由聊天窗口 originChat 的类型名与多方标记取代'],
  ['AUDIENCE_NAMES', '白纸插件里受众条目的称呼，由层表的称呼加平台与类型名取代'],
  ['resolveSessionOrigin', '按会话 id 推出出生平台与受众，由会话记下的出生平台与聊天窗口取代'],
  ['SessionOrigin', '按会话 id 推出的出生平台与受众，由会话记下的出生平台与聊天窗口取代'],
  [
    'defaultLLM',
    '对话代理的插件配置键 defaultLLM（激活时改 llm 服务的偏好）：默认模型是对话代理的本插件服务偏好，经会话设置「模型」的全局（插件配置）层改',
  ],
  ['ServiceRef', '单层的服务引用（current / require / all），由选择层 ServiceSelection 与业务层 use 两层取代'],
  ['serviceRef', '单层的服务引用的构造函数'],
  ['createStorageGateway', '消费方在 storage 各条目之间路由的网关：storage-local 只登记一个提供者，根在它内部路由'],
  ['createProcessGateway', '消费方取 process 提供者的网关，由业务层 caps.process.use 取代'],
  ['getStorageEntries', 'storage 网关的条目枚举'],
  ['aggregateStorageRoots', 'storage 网关跨条目汇总根'],
  ['resolveStorageEntryForRoot', 'storage 网关按根名找条目'],
  ['resolveStorageByPath', 'storage 网关按宿主路径找条目'],
  ['StorageProviderEntry', 'storage 网关的条目类型'],
  ['AggregatedStorageRoot', 'storage 网关跨条目汇总的根类型'],
  ['StorageRootConflict', 'storage 网关的同名根冲突类型'],
  ['StorageCapability', '存储能力声明的类型（含 StorageCapabilityRegistry）：存储业务层恒定义全部方法'],
  ['StorageCapabilities', '存储能力声明的常量表'],
  ['PlatformAdapterEntry', '平台适配器条目类型，由选择层的 ProviderEntry 取代'],
  ['getPlatformAdapterEntries', '平台适配器条目枚举，由选择层的 list() 取代'],
  ['RemoteAgentEntry', '远端代理提供者条目类型，由选择层的 ProviderEntry 取代'],
  ['migrate-config-0.14', 'schema-config 0.14 的一次性配置迁移工具与它的说明（迁移由代理做，不放进仓库）'],
  ['migratePluginConfig', 'schema-config 0.14 的一次性配置迁移工具'],
  ['before-schema-0.14', '配置迁移工具写下的备份文件后缀'],
  // 会话设置并进插件配置（字段写 session、apply 里经 fields() 取读取器），会话设置拆成 @aalis/plugin-session-settings。
  // 旧的配置类型 SessionConfig 与解析方法 resolveConfig 按子串查会误中（新的 SessionConfigDoc、别的插件自己的 resolveConfig），
  // 只列不会误撞的写法
  ['`SessionConfig`', '会话管理的配置类型（各插件经 declaration merging 加键）'],
  ['interface SessionConfig ', '会话管理的配置类型（各插件经 declaration merging 加键）'],
  ['session-manager.resolveConfig', '会话管理按继承链解析设置，由读取器的 get 取代'],
  ['.use.resolveConfig(', '会话管理按继承链解析设置，由读取器的 get 取代'],
  ['resolveConfig(sessionId', '会话管理按继承链解析设置，由读取器的 get 取代'],
  ['registerSetting', '会话管理的设置项登记，改为 configSchema 字段写 session、apply 里调 fields()'],
  ['RegisteredSessionSetting', '会话管理的已登记设置项类型'],
  ['listSettings', '会话管理列已登记设置项的方法，由读取门面的 getAll 取代'],
  ['SettingProminence', '会话管理设置项的显眼程度类型，挪进字段声明的 session.prominence'],
  ['SessionConfigPatch', '会话管理写会话设置的补丁类型'],
  ['StoredSessionConfig', '会话记录上原样存的设置覆盖（SessionInfo.config），值改存在会话记录的 metadata 里'],
  ['SessionConfigError', '写会话设置被拒的错误，由 api-session-settings 的 SessionSettingsError 取代'],
  ['SessionConfigLayer', '会话管理的层标识，由 api-session-settings 的 SessionSettingsLayer 取代'],
  ['SessionInheritance', '会话管理的继承链解析结果，解析改在 api-session-settings 的 resolveFields 一处'],
  ['InheritanceSource', '会话管理继承链的来源层，由 api-session-settings 的 SessionSource 取代'],
  ['resolveInheritance', '会话管理按继承链解析设置，由读取器的 get 取代'],
  ['getOwnConfig', '会话管理取会话自己的设置覆盖'],
  ['listLayers', '会话管理列可设的层，由管理面的 layers 取代'],
  ['resolveLayer', '会话管理解析一层的设置，由管理面的 rows 取代'],
  ['updateLayer', '会话管理写一层的设置，由管理面的 update 取代'],
  ['BoundSessionManager', '会话管理带设置登记的业务层，会话管理的描述符不再另加方法'],
  ['childConfig', '建子会话时复制的父会话配置，改为建立时由管理面的 childMetadata 写下父会话此刻的生效值'],
  ['resolvedDefaults', '会话管理的全局默认层，全局层就是插件配置'],
  ['preferenceBacked', '全局默认层由服务偏好承担的设置项，改为字段声明的 session.preference'],
  ['liveOnly', '只经继承链实时解析的设置项：子会话建立时写下父会话此刻的生效值，之后独立'],
  ['useDelegatedService', 'WebUI 服务偏好里「默认模型在会话默认里设」的特判'],
  ['session:config:changed', '会话设置变了的事件，由 session-settings:changed 与 host-config 服务的 watch 取代'],
  ['resolveEffectiveConfig', '回复策略按作用域取覆盖，参数改为可按会话覆盖的字段'],
  ['extractTargetId', '回复策略作用域的目标段，作用域由「生效范围」字段取代'],
  ['MEMORY_RECALL_SCOPE_SETTING', '共享的记忆召回范围设置项，各记忆插件改用自己的范围字段'],
  ['memoryRecallScope', '共享的记忆召回范围设置项，各记忆插件改用自己的范围字段'],
  ['MemoryRecallScope', '共享的记忆召回范围的取值类型'],
  ['defaultProvider', '子任务插件的模型提供者配置，由可按会话覆盖的「子任务模型」取代'],
  ['summaryModelMode', '记忆摘要的「摘要模型来源」开关，模型改在插件的服务偏好里设'],
  ['gateway-scopes', 'WebUI 宿主按类型名拼回复策略作用域的可选项来源，作用域由「生效范围」字段取代'],
  ['getPersonaSkills', '人设卡上的技能名单，由技能插件可按会话覆盖的「启用的技能」取代'],
  ['skipArchive', '出站附件跳过归档的标记：发出去的都记，出站记历史只由 message-archive 的 recordOutbound 做'],
  ['inboxRecords', 'webui-server 自己记 WebUI 会话的出站，改由 message-archive 的 recordOutbound 记'],
  [
    'isScopeEnabled',
    '按平台与类型名匹配的作用域判定：回复策略的由「生效范围」字段与 audienceIncludes 取代，检查点的由可按会话覆盖的 coverage 取代',
  ],
  // 含 markExecUsed、rewindExecUsed
  ['execUsed', '检查点按工具名认「这一轮跑过命令」的标记与查询：回滚对话框固定写明命令与外部工具的效果撤不回'],
  ['turn/checkpoint', '会话协议里回滚之前查这一轮跑没跑命令的方法'],
  ['rewindCheckFailed', '回滚对话框查不到这一轮跑没跑命令时的提示'],
  ['alsoChangedBy', '回滚时列出同一会话里别的回合也改过的文件：改为这一轮之后又被改过的文件不覆盖、列进 conflicts'],
  ['rewindAlsoChanged', 'WebUI 提示之后的回合也改过的文件一并撤掉了：改为列出之后又被改过、没有动的文件'],
  ['rollbackWithChat', '连对话回滚的单独方法：并进 rollback 的 scope'],
  ['RollbackWithChatResult', '连对话回滚的单独结果：并进 RollbackResult'],
  ['chatDeleted', '连对话回滚的结果里消息删没删成：失败时 errors 里有原因'],
  ['getPluginGroups', 'agent 服务按写死的服务名列出的插件分组，没有调用方'],
  ['PluginGroupInfo', 'agent 服务按写死的服务名列出的插件分组，没有调用方'],
  ['getPreprocessors', 'agent 服务列出已登记的预处理器，没有调用方'],
  ['PreprocessorInfo', 'agent 服务列出已登记的预处理器，没有调用方'],
  ['registerPreprocessor', 'agent 服务的输入预处理器登记接口：加工每条输入改挂 agent:input:before 钩子'],
  ['PreprocessorFn', 'agent 服务的输入预处理器登记接口：加工每条输入改挂 agent:input:before 钩子'],
  ['BoundAgent', 'agent 的绑定接口，只为登记预处理器而设'],
  ['rebindAlias', '指令别名：指令只剩主名一种名字'],
  ['retriesLeft', '初始化期 required 缺失的重试预算：依赖丢失一律回到 pending，不计次数'],
  ['spendRetry', '初始化期 required 缺失的重试预算：依赖丢失一律回到 pending，不计次数'],
  ['required-retry-exhausted', '重试预算用尽的失败码'],
  ['retryExhausted', '重试预算用尽的失败码在诊断里的说明文字'],
  ['isTimeInjectionEnabled', '人设服务报告是否注入了时间，系统工具据此不登记 system_time：现在照样登记'],
  ['appName', '应用名称：会话协议握手回应里的字段，随配置顶层的 name 一起删掉'],
  ['BuildContextOptions', 'media 服务上转调识图上下文的 buildContext，没有调用方'],
  ['registerAccessChecker', '会话历史服务的访问检查器链，由会话管理的取别的会话的规则（canTake）取代'],
  ['AccessChecker', '会话历史服务的访问检查器链，由会话管理的取别的会话的规则（canTake）取代'],
  ['AccessDecision', '会话历史服务的访问检查器链，由会话管理的取别的会话的规则（canTake）取代'],
  ['AccessCheckArgs', '会话历史服务的访问检查器链，由会话管理的取别的会话的规则（canTake）取代'],
  ['registerOneBotHistoryAccessChecker', 'OneBot 工具插件登记的会话历史访问规则，由会话管理的规则取代'],
  ['allowGroupReadPrivate', 'OneBot 工具插件读历史的开关，由会话管理的取别的会话的规则（只按范围判）取代'],
  ['allowCrossPrivate', 'OneBot 工具插件读历史的开关，由会话管理的取别的会话的规则（只按范围判）取代'],
  ['allowCrossGroup', 'OneBot 工具插件读历史的开关，由会话管理的取别的会话的规则（只按范围判）取代'],
  ['allowCrossSelf', 'OneBot 工具插件读历史的开关，由会话管理的取别的会话的规则（只按范围判）取代'],
  ['takeOtherGroups', '会话管理取别的会话的按目标开关「读别的群」：取别的会话只按范围判'],
  ['takeOthersPrivate', '会话管理取别的会话的按目标开关「读别人的私聊」：取别的会话只按范围判'],
  ['takeCrossBot', '会话管理取别的会话的按目标开关「跨机器人账号」：取别的会话只按范围判'],
  ['WorkBinding', '项目会话的绑定：主目录改为场所的文件夹，附加目录改记在场所上'],
  ['addWorktree', '会话管理在根会话上记 worktree：没有调用方，附加目录做的是同一件事、也能指到任意 worktree'],
  ['ROOM_DENIAL', '审批服务给房间里的回合的通用拒绝：发起类别不再看会话，回给模型的话一律按固定格式'],
  ['callerUserId', '后台任务结束通知上那次调用的发言者，由续做带着的发起它的那一轮 fromTurn 取代'],
  ['owner-chain', '发起类别「owner 链的延续」：续做与它延续的那一轮同一类别'],
  ['noticeCallers', 'agent 让发起它的人说话就停下续做的那套：新消息怎么对待在跑的一轮归通道层'],
  ['lastPrincipal', '触及服务记的父会话最近一次签发凭据那一轮的主体：子任务改随派它的那一轮'],
  ['spawnedBy', '触及服务记的子会话由哪一轮派出：子任务改随任务消息带着的那一轮'],
  ['markTainted', '触及服务记会话的污点：经工具读进来的内容不算污染，权限不按上下文里出现过谁收紧'],
  ['provenanceOf', '触及服务查白纸的来源记录，随污点删掉'],
  ['ProvenanceRecord', '白纸来源记录的一条，随污点删掉'],
  ['othersContent', '触及里干净回合的沙箱读不到的别人的内容，随污点删掉'],
  ['provenanceDeny', '沙箱策略里干净回合拒读拒写别人的内容的一段，随污点删掉'],
  ['noteWrite', '触及凭据把受污染回合写进白纸的文件记进来源记录，随污点删掉'],
  ['SECRET_TEXT', '审批服务按内容猜密钥、整段不给改动：改动一律照给'],
  ['SECRET_PATH', '审批服务按路径猜放密钥的文件、整段不给改动：改动一律照给'],
  ['patchHidden', '终端与聊天审批的卡上改动被整段不给时的说明：改动一律照给'],
  ['approvalPatchHidden', 'WebUI 审批卡上改动被整段不给时的说明：改动一律照给'],
  ['ANSWER_LIMIT', '聊天审批按长度猜不是应答：引用了审批消息的应答词不论长短都算'],
  ['quoteToAnswer', '聊天审批对没引用审批消息的应答词回「请引用」：没引用的一律是交给这一轮的普通消息'],
  ['AttendScope', '审批面接入限定的聊天窗口：聊天窗口不判在场，改由登记审批面时给的 windows 推送覆盖，不按发言者接入'],
  ['SECRET_WORDS', '沙箱环境按名字里的词猜凭据：沙箱里的命令拿到完整的登录环境'],
  ['SECRET_SEGMENTS', '沙箱环境按名字的分段猜凭据：沙箱里的命令拿到完整的登录环境'],
  ['URL_WITH_PASSWORD', '沙箱环境按值里带密码的网址猜凭据：沙箱里的命令拿到完整的登录环境'],
  ['SECRET_NAMES', '沙箱环境按变量名认凭据的名单：本实例的变量改按命名空间去掉，别的照样带上'],
  ['GIT_CONFIG_ENV', '沙箱环境整组去掉登录环境里的 git 命令行配置：原有的照留，注入的接在后面编号'],
  ['laneKey', 'agent 按会话加来源分道、同一道的新消息中止旧回合：每个会话同一时刻最多一轮，新消息怎么进归通道层'],
  ['archiveIncomingMessageInOrder', 'agent 按道串行的入站归档队列：输入改在进入一轮时归档'],
  ['settledBySubtask', 'WebUI 工具卡上子任务的审批不转交的结算原因：子任务里的审批与主会话同一规则'],
  ['不上浮', '子任务里的审批一律拒：子任务与续做一样随发起它的那一轮，推送按根会话'],
  ['normalizeAssistantContent', 'agent 剥标记连同修表格分隔行：agent 不改写表格分隔行，WebUI 渲染时修'],
  ['CONTENT_FILTER_PATTERNS', '模型插件按响应体里的关键词把 400 改说成内容审查：报错照上游原话'],
  ['parseApiError', '模型插件按响应体里的关键词把 400 改说成内容审查：报错照上游原话'],
  ['redactUrl', '模型插件在日志与报错里去掉 baseUrl 的查询串：带查询串或片段的 baseUrl 读配置时就拒绝'],
  ['parseDsmlToolCalls', 'deepseek 插件把正文里漏出的工具调用标记解析成调用去执行：只剥离，工具调用只取服务端给的'],
  ['stripAudioDataPrefix', 'Ollama 插件把没写明类型的音频当 wav 发：认不出的音频格式在发请求前报错'],
  ['sendActionWithRetry', 'onebot 发消息失败（含超时）自动重发：发送不重试，超时或回执前断线记结果未知'],
  ['SEND_MAX_RETRIES', 'onebot 发消息失败（含超时）自动重发：发送不重试，超时或回执前断线记结果未知'],
  ['SEND_RETRY_DELAY_MS', 'onebot 发消息失败（含超时）自动重发：发送不重试，超时或回执前断线记结果未知'],
  ['ActionTimeoutError', 'onebot 只把超时当结果未知：没等到回执（超时、在飞时断线或停止）一律 ActionUnconfirmedError'],
  ['getAnyOneBotSelfId', 'tool-onebot 不在 OneBot 会话里时取第一个账号：只有一个已知账号才用它，多个时要写 self_id'],
  ['fetchForwardOnce', 'onebot 合并转发出错就换参数键重试：只按 v11 标准的 id 拉，错误原样抛出'],
  ['m_resid', 'onebot 合并转发出错就换参数键重试：只按 v11 标准的 id 拉'],
  ['res_id', 'onebot 合并转发出错就换参数键重试：只按 v11 标准的 id 拉'],
  ['checkAdminPermission', 'tool-onebot 的权限预检把不够权限写成返回文字：改为抛错，执行层按失败记'],
  ['rewritePlaceholdersWithRefs', 'onebot 入站按「[图片]」字样对位挂附件引用：按消息段渲染，引用写在段的位置'],
  ['KIND_PLACEHOLDER', 'onebot 入站按「[图片]」字样对位挂附件引用：按消息段渲染，引用写在段的位置'],
  ['INVITE_CARD_SUPPRESS_WINDOW', 'onebot 收到入群邀请后 2 分钟内丢同一人的卡片：私聊里按应用名认入群邀请卡片'],
  ['shouldSuppressInviteCardMessage', 'onebot 收到入群邀请后 2 分钟内丢同一人的卡片：私聊里按应用名认入群邀请卡片'],
  ['rememberInviteCardSuppression', 'onebot 收到入群邀请后 2 分钟内丢同一人的卡片：私聊里按应用名认入群邀请卡片'],
  ['inviteCardSuppressionKey', 'onebot 收到入群邀请后 2 分钟内丢同一人的卡片：私聊里按应用名认入群邀请卡片'],
  ['MAX_FORWARD_IDS_PER_MESSAGE', 'onebot 按正文扫转发标记取 id、每条封顶 8 个：转发 id 只取 forward 段，不封顶'],
  ['getInlineNodes', 'onebot 嵌套转发按节点渲染出的文字取 id：只取节点内容里的 forward 段'],
  [
    'ATTACHMENT_KIND_LABEL',
    'plugin-media 本地的附件种类到引用种类的映射：由 schema-message 导出的 ATTACHMENT_REF_KINDS 取代',
  ],
  ['XML 属性引号转义', 'json-repair 专为 QQ 表情标签加的一步：字符串里的属性引号由裸引号转义处理'],
  ["补全缺失的 '}' 与 ']'", 'json-repair 补齐被截断的括号：截断由模型插件报的结束原因认'],
  ['util-media-signature', '只认媒体的文件头签名包：改名 util-file-signature，另认文档、文本与动图'],
  ['MEDIA_HEAD_BYTES', '只认媒体的文件头长度：改名 FILE_HEAD_BYTES'],
  ['guessAudioExt', '语音识别按路径、Content-Type 与 data URL 写的类型猜上传文件名：按内容判定的格式取'],
  ['WHISPER_EXTS', '语音识别接口收的扩展名表，按它挑路径后缀：接口收的是判定出的格式集合'],
  ['guessExtFromMime', 'media 下载件按网址扩展名与 Content-Type 猜后缀：取判定出的格式'],
  ['SafeFetchResult', 'media 下载带回上游的 Content-Type：只交字节，类型按文件头判'],
  ['fmtToMime', 'media 按另一份文件头表的结论配音频 MIME：取判定出的 MIME'],
  ['ANIMATED_EXTS', 'media 按扩展名认动图：按读到的字节判'],
  ['animatedHints', 'media 按适配器报的 mimeType 登记动图线索：按读到的字节判'],
  ['rememberAnimated', 'media 按适配器报的 mimeType 登记动图线索：按读到的字节判'],
  ['VIDEO_FAILURE_SET', 'media 描述缓存按失败文案认识别失败：失败作为结果交出，调用方不写进缓存'],
  ['animatedPng', '作品审核自带的 APNG 判定：并进 util-file-signature 的 isAnimatedImage'],
  ['animatedWebp', '作品审核自带的动态 WebP 判定：并进 util-file-signature 的 isAnimatedImage'],
  ['isAnimatedFormat', 'media 按 data URL 前缀与扩展名判动图：按读到的字节判'],
  ['isFailurePlaceholder', 'media 描述缓存按文字前缀认识别失败：失败作为结果交出，调用方不写进缓存'],
  ['detectExtensionFromBuffer', 'onebot 落盘的简化文件头表与按种类兜底的扩展名：取共用判定的格式，认不出的落 .bin'],
  ['detectAudioFormat', 'media 交给模型的音频另写的一份文件头表（ftyp 一律当 m4a）：用共用判定'],
  [
    'safeDownloadToTemp',
    'media 下载网址写成临时文件的另一份帮手：下载后与已读到的字节同经 materializeBytes 落临时文件',
  ],
  [
    'imageOnly',
    'media 安全下载的「只收图片」选项：analyze_image 与别的来源同经 readSourceBytes 读，按文件头判在调用处',
  ],
  ['localImageToDataUri', 'tool-onebot 自己读 get_image 给的存储地址转 data URI：交原地址，由 media 按文件头认'],
  // 下面几个名字别处另有同名的在用（plugin-media 的 guessMime、几个插件的 toUri、api-storage 的 STORAGE_URI_RE），
  // 按名字登记会误撞，登记删掉的那一份的写法
  ['guessMime(path', 'office 按路径扩展名猜插图的 MIME：按文件头判定的格式取'],
  ['toUri(String(args.', 'office 的 pdf_convert 按「:/」认存储地址：路径改为本机真实路径'],
  ['STORAGE_URI.test(uri)', 'WebUI 服务端 /api/media 自带的存储地址正则：按 api-storage 的 isStorageUri 认'],
  [
    'STORAGE_URI.test(src)',
    'WebUI 客户端认媒体地址自带的存储地址正则（file: 也算）：按 api-storage 的 isStorageUri 认',
  ],
  ['MEDIA_TYPES[', 'WebUI 服务端 /api/media 的格式到 MIME 表：只留放行的格式集合，MIME 取判定结果'],
  ['imageMimeFromPath', 'tool-onebot 按扩展名定本地图的 MIME：读出来按文件头认'],
  ['TYPE_EXTENSIONS', '白纸成品发出前核对远端给的原扩展名：类型按内容判定，发出名由宿主按判定类型重写'],
  ['findCachedToolResult', 'file-reader 在会话历史里找旧的工具结果冒充已清理的文件：如实说找不到、请用户重新上传'],
  ['dataUrlToBuffer', 'file-reader 只认 base64 data URL 取附件字节：按来源取（data URL、存储地址、网址）'],
  ['inferMimeType', 'file-reader 先信附件报的 MIME、再按扩展名查表：按内容判'],
  ['TEXT_MIME_TYPES', 'file-reader 按 MIME 认文本的表：按内容判'],
  ['EXT_MIME_MAP', 'file-reader 按扩展名推 MIME 的表：按内容判'],
  ['extractTextFromBuffer', 'file-reader 按 MIME 分流、读不出时写方括号占位：按内容分流，交结构化的提取结果'],
  ['isTransientExtractionFailure', 'file-reader 按占位文字认能不能缓存：提取结果自带能不能重试'],
  ['textCache', 'file-reader 元信息里缓存的提取文字：缓存结构化的提取结果'],
  ['TEXT_TYPES', 'WebUI 附件按扩展名表决定能不能预览：点开时按内容判'],
  ['previewTooLarge', 'WebUI 附件预览太大时弹框写原因：超过上限的直接下载'],
  ['previewNotText', 'WebUI 附件预览不是文本时弹框写原因：用读到的字节直接下载'],
  // 别处另有同名的 readText 在用，按名字登记会误撞，登记删掉的那一份的写法
  ['readText(href', 'WebUI 附件预览按文字读、只看有没有 NUL：读字节后按内容判'],
  ['RELATION_SYNONYMS', '关系图按同义词表改写关系词（student 记成 admirer）：只做大小写与空白规整，自创词原样保存'],
  [
    'isPlaceholderSelfPersonId',
    '关系图按 self、me、bot 名单与此刻登记的平台认占位人物：人物只认窗口发言者、被 @ 的人与图里已有的人',
  ],
  ['getKnownPlatformsLower', '关系图按此刻登记的平台认占位人物：人物只认窗口发言者、被 @ 的人与图里已有的人'],
  ['GENERIC_PLACEHOLDER_USERIDS', '关系图按 self、me、bot 名单认占位人物：人物只认窗口发言者、被 @ 的人与图里已有的人'],
  ['fake-self', '/relation cleanup fake-self：按占位人物判据级联删人的指令'],
  ['fakePersonsDeleted', '关系图整理开头按占位人物判据级联删人的计数：整理不按名单与登记的平台删人'],
  ['fakePersonEdgesDeleted', '关系图整理开头按占位人物判据级联删人的计数：整理不按名单与登记的平台删人'],
  ['chooseCanonicalDirection', '别名合并按别名数、名字长度与证据数翻转调用方给的方向：照调用方给的方向'],
  ['noCanonicalCorrection', '关掉别名合并方向翻转的选项：合并一律照调用方给的方向'],
  ['effectiveCanonicalId', 'mergeAlias 交回翻转后的方向：合并照调用方给的方向，不再翻转'],
  ['effectiveAliasId', 'mergeAlias 交回翻转后的方向：合并照调用方给的方向，不再翻转'],
  ['sanitizeRunLog', '远端代理日志按正则抹像密钥的值与网址查询串：只按值去掉提供者自己的 key 与这次链接的查询串'],
  ['URL_QUERY', '远端代理与作品站按正则抹所有网址的查询串：只按值去掉这次预签名链接的查询串'],
  ['JWT_LIKE', '作品站报错按 eyJ 前缀抹像 JWT 的串：按值去掉本次签发的上传 JWT'],
  ['SECRET_NAME', 'WebUI 配置表单按字段名猜密钥、画成密码框：只认 schema 的 secret: true'],
  ['lintAnimationSource', '绘图动画按正则查漂移与跳变：已知错误类靠检查帧与视觉自检'],
  ['ChatBuffer', '终端聊天区的扁平行缓冲与流式块下标：聊天区改成条目表，她的输出按会话协议的条目画'],
  ['consumeStreamedSend', '终端按「这一轮流式写过」跳过整条回复：订着会话时正文由条目画'],
  ['applyStreamChunk', '终端把一轮各次模型调用的流式增量接成一段：她的输出按会话协议的条目画'],
  ['streamedAlready', '终端按「这一轮流式写过」跳过整条回复：订着会话时正文由条目画'],
  ['replaceStreamingBlock', '终端聊天区按下标重建流式块：聊天区改成条目表'],
  ['expandForwardsInText', '合并转发的展开替换进入站正文：展开另放 forwards，见 expandForwards'],
  ['buildEnvelope', '合并转发的信封单独拼：信封与给界面的事实由 forwardedChat 一起交出'],
  // 白纸、远端代理与作品发布改做仓外的扩展插件，主仓不留对它们的认识。六个包按目录名登记，文档页与它们的链接一起查
  ['plugin-paper', '白纸枢纽插件，改做仓外的扩展插件'],
  ['api-remote-agent', '远端代理契约，改做仓外的扩展插件'],
  ['plugin-remote-agent-cursor', '远端代理的 Cursor 提供者，改做仓外的扩展插件'],
  ['api-publish', '作品发布契约，改做仓外的扩展插件'],
  ['plugin-publish-review', '作品审核插件，改做仓外的扩展插件'],
  ['plugin-works-site', '作品站插件，改做仓外的扩展插件'],
  ['白纸', '白纸，改做仓外的扩展插件'],
  ['paperEnabled', '白纸插件的会话设置项'],
  ['paperName', '白纸插件的会话设置项'],
  ['remoteAgent', '远端代理的服务描述符与会话设置项（remoteAgentTypes 等）'],
  ['placePaperId', '会话管理契约按场所键算白纸 id'],
  ['paperDirName', '会话管理契约按白纸 id 取白纸目录名'],
  ['stage.paper', '宿主路径的舞台 stage（白纸、公开作品与草稿三个目录），随白纸与作品发布移出主仓'],
  ['stage.public', '宿主路径的舞台 stage（白纸、公开作品与草稿三个目录），随白纸与作品发布移出主仓'],
  ['stage.drafts', '宿主路径的舞台 stage（白纸、公开作品与草稿三个目录），随白纸与作品发布移出主仓'],
  // 数据目录的 self 合成一个目录：storage-local 的人设卡、技能、编排定义三个内部根合成一个 self 根，插件经 api-storage 的
  // content 取 self:/<目录名>/
  ['personas:/', '人设卡的内部根 personas，并进 self 根（人设的目录是 content 的 self:/persona/）'],
  ['skills:/', '技能的内部根 skills，并进 self 根（用户技能的目录是 content 的 self:/custom-skills/）'],
  ['workflows:/', '编排定义的内部根 workflows，并进 self 根'],
  ['self.personas', 'HostPaths.self 下按用途分开的三个目录，合成一个 self'],
  ['self.skills', 'HostPaths.self 下按用途分开的三个目录，合成一个 self'],
  ['self.workflows', 'HostPaths.self 下按用途分开的三个目录，合成一个 self'],
  ['OwnStorage', '私有目录视图的类型，与内容目录共用后改名 PluginDirStorage'],
  ['personasDir', 'plugin-persona 可配置的人设目录：人设卡固定在存储的内容目录 self:/persona/'],
  ['skillsUri', 'plugin-skills 可配置的技能目录：技能目录由来源经贡献点 skills:source 交来'],
  ['triggersEnabled', 'plugin-skills 按触发词自动加载技能的开关：技能只由模型调 load_skill 加载'],
  ['hasTriggers', 'list_skills 结果里的有无触发词：技能的触发词已删'],
  // 技能注册表只管登记与注入：写技能的工具搬进用户技能的来源插件，注册表不再有写入与重扫
  ['skill_rescan', '手动重扫技能目录的工具：每个目录有监听，挂不上的每回合比对'],
  ['createSkill', 'plugin-skills 服务的写技能方法：写技能的工具经本机文件视图写'],
  ['updateSkill', 'plugin-skills 服务的写技能方法：写技能的工具经本机文件视图写'],
  ['addSkillFile', 'plugin-skills 服务的写技能方法：写技能的工具经本机文件视图写'],
  ['removeSkillFile', 'plugin-skills 服务的写技能方法：写技能的工具经本机文件视图写'],
  ['loadSkillForSession', 'plugin-skills 服务按会话加载技能的方法：技能只由模型调 load_skill 加载'],
  ['getLoadedSkills', 'plugin-skills 服务列会话已加载技能的方法'],
  [
    'OWNER_PLATFORM',
    '--init 与 create-aalis 给 cli、webui 写的平台档（OWNER_PLATFORM_PROFILES、OWNER_PLATFORMS）：工具分组没设时由 plugin-tools 按根会话的创建来源给',
  ],
  // 数据目录放在部署目录下：没有 profile 时是 data/，有 profile 时是 data-<名>/，不再放在用户主目录
  ['defaultHome', 'start 的入口代码兜底数据目录：数据目录缺省是部署目录下的 data/'],
  ['profileOfRealHome', '按真实路径认 ~/.aalis-<名> 的 profile：profile 只认 --profile 与 AALIS_PROFILE'],
  ['.aalis-dev', '源码开发用的数据目录：pnpm dev 落在仓库的 data/'],
  // 「家目录」整套改叫「数据目录」：参数、环境变量、路径契约的字段与 runtime 的导出
  ['家目录', '实例的家目录改叫数据目录（操作系统的那个叫用户主目录）'],
  ['--home', '命令行参数 --home，改为 --data'],
  ['AALIS_HOME', '环境变量 AALIS_HOME，改为 AALIS_DATA'],
  ['HomeArgsError', 'runtime 的宿主参数错误，改名 HostArgsError'],
  ['resolveHome', 'runtime 解析家目录的函数，改名 resolveDataDir'],
  ['initHome', 'runtime 初始化家目录的函数，改名 initDataDir'],
  ['isHomeInitialized', 'runtime 的初始化判据，改名 isDataDirInitialized'],
  ['aalis.home', 'MongoDB 记忆库归属记录的命名空间，改为 aalis.data'],
  ['installBootstrapBuffer', 'runtime 的启动期日志缓冲：日志输出装好之前它从没收到过条目'],
  ['getBootstrapBuffer', 'runtime 的启动期日志缓冲：日志输出装好之前它从没收到过条目'],
  ['installTerminalStateRestorer', 'runtime 退出时的终端复原：改终端模式的插件自己复原'],
  ['disarmTerminalStateRestorer', 'runtime 退出时的终端复原：改终端模式的插件自己复原'],
  ['terminalRestore', 'start 的终端复原开关：改终端模式的插件自己复原'],
  ['createApp(', 'App 的工厂函数：与 new App 等价，只留构造函数一种写法'],
  ['`createApp`', 'App 的工厂函数：与 new App 等价，只留构造函数一种写法'],
  ['devMode', '只管重复 provide 告警报不报的开关：这条告警没有了'],
  ['restartStrategy', 'AppOptions 的重启策略选项：重启由宿主以 host-restart 服务提供'],
  ['app.restart(', 'App 与应用服务上的重启入口：改经 host-restart 服务'],
  ['tryDispatchSubcommand', '命令行子命令的分发：带一个指令名启动、另起一次性实例执行它的入口已去掉'],
  ['subcommandMode', '命令行子命令的分发：带一个指令名启动、另起一次性实例执行它的入口已去掉'],
  ['子命令进程', '命令行子命令的分发：带一个指令名启动、另起一次性实例执行它的入口已去掉'],
  ['子命令模式', '命令行子命令的分发：带一个指令名启动、另起一次性实例执行它的入口已去掉'],
  ['slowThresholdMs', '激活超过阈值转入后台继续的机制的阈值选项'],
  ['慢激活', '激活超过阈值转入后台继续的机制'],
  ['lifecycle.onReady', '应用启动完毕才跑的回调：插件在 apply 里做完自己的事，不等别的插件'],
  ['lifecycle.use.onReady', '应用启动完毕才跑的回调：插件在 apply 里做完自己的事，不等别的插件'],
  ['就绪回调', '应用启动完毕才跑的回调：插件在 apply 里做完自己的事，不等别的插件'],
  ['app.start', '应用的启动入口：登记了就在运行，条件成立的各自起来'],
  ['App.start', '应用的启动入口：登记了就在运行，条件成立的各自起来'],
  ['disposeTimeout', '拆卸的等待时限：停用、卸载、重启与停机一直等到交给内核的工作落定'],
  ['awaitWithTimeout', '拆卸的等待时限：停用、卸载、重启与停机一直等到交给内核的工作落定'],
  ['.lingering', '状态条目里「旧实例还没停下」的标记：拆卸没返回就是旧实例还在'],
  ['lingering?:', '状态条目里「旧实例还没停下」的标记：拆卸没返回就是旧实例还在'],
  ["'lingering'", '状态条目里「旧实例还没停下」的标记：拆卸没返回就是旧实例还在'],
  ['dropOutbound', '激活关完时丢掉没落定的跟随边：拆卸等撤回落定，关完时没有这样的边'],
  ['pluginAll', 'App 的批量登记入口：插件逐个经 App.plugin 登记，各自起'],
  ['registerAll', '插件管理器的批量登记：插件逐个经 register 登记，各自起'],
  ['PluginRegistration', '批量登记入口的条目类型：登记的参数就是 App.plugin 的参数'],
  ['topoSortByDeps', '激活之前按依赖排的拓扑序：激活没有先后，一条登记的条件成立就起'],
  ['plugin-topology', '激活拓扑排序所在的模块：激活没有先后，一条登记的条件成立就起'],
  // idle 是常见的词（网络空闲、空闲触发等），只登记旧接口的调用写法
  ['.idle()', '插件管理面的 idle（等全部插件静下来）：每个管理动作只等自己这一件，状态可能变了经 plugins.watch 通知'],
  ['namesOf', '服务容器按登记方列它登记的服务名，用来核对 provides 声明：谁在提供看 services.inspect 每一条的 seat'],
  ['provides-not-registered', '声明了 provides 却没登记的失败码，随插件定义的 provides 删掉：谁在提供看实际的登记'],
  ['beginShutdown', '停机分成冻结与执行两步时的第一步：停机是一步，进入停机态的同一个同步段里冻好计划'],
  ['lifecycle.onDrain', '收尾回调：一次激活的关闭只有清理一段，停下在手的活与交数据都放 onDispose'],
  ['lifecycle.use.onDrain', '收尾回调：一次激活的关闭只有清理一段，停下在手的活与交数据都放 onDispose'],
  ['`onDrain`', '收尾回调：一次激活的关闭只有清理一段，停下在手的活与交数据都放 onDispose'],
  ['收尾回调', '收尾回调：一次激活的关闭只有清理一段，停下在手的活与交数据都放 onDispose'],
  // bounce 是常见的词尾（debounce），只登记旧接口的调用与行文写法
  ['.bounce(', '插件管理面的重启入口：重启、换配置、换定义并成 reload'],
  ['`bounce`', '插件管理面的重启入口：重启、换配置、换定义并成 reload'],
  ['.updateConfig(', '插件管理面的换配置入口：重启、换配置、换定义并成 reload'],
  ['`updateConfig`', '插件管理面的换配置入口：重启、换配置、换定义并成 reload'],
  // of 是常见的词，只登记选择层旧接口的声明、调用与行文写法
  ['of(id: string)', '选择层按 id 固定取某一家的入口：按 id 取某一家在 list() 上找'],
  ['.of(id)', '选择层按 id 固定取某一家的入口：按 id 取某一家在 list() 上找'],
  [".of('<", '选择层按 id 固定取某一家的入口：按 id 取某一家在 list() 上找'],
  ['.of(...)', '选择层按 id 固定取某一家的入口：按 id 取某一家在 list() 上找'],
  ['`of(', '选择层按 id 固定取某一家的入口：按 id 取某一家在 list() 上找'],
  ['`of`', '选择层按 id 固定取某一家的入口：按 id 取某一家在 list() 上找'],
  // track 是常见的词，只登记资源口旧接口的声明、调用与行文写法
  ['track(off', '资源口上随激活撤回的句柄登记：跟提供者有关的资源用 follow，按键登记用 registrar'],
  ['.use.track(', '资源口上随激活撤回的句柄登记：跟提供者有关的资源用 follow，按键登记用 registrar'],
  ['port.track(', '资源口上随激活撤回的句柄登记：跟提供者有关的资源用 follow，按键登记用 registrar'],
  ['resources.track(', '资源口上随激活撤回的句柄登记：跟提供者有关的资源用 follow，按键登记用 registrar'],
  ['`track`', '资源口上随激活撤回的句柄登记：跟提供者有关的资源用 follow，按键登记用 registrar'],
  ['`track(', '资源口上随激活撤回的句柄登记：跟提供者有关的资源用 follow，按键登记用 registrar'],
  ['BindingPort.track', '资源口上随激活撤回的句柄登记：跟提供者有关的资源用 follow，按键登记用 registrar'],
  ['follow / track', '资源口上随激活撤回的句柄登记：跟提供者有关的资源用 follow，按键登记用 registrar'],
  ['follow, track', '资源口上随激活撤回的句柄登记：跟提供者有关的资源用 follow，按键登记用 registrar'],
  ['close-plan', '按收尾与关两阶段排关闭的计划所在的模块：关闭的先后只看 required，被定下要关的等用它的都关完'],
  ['关闭计划', '按收尾与关两阶段排关闭的计划：关闭的先后只看 required，被定下要关的等用它的都关完'],
  ['appService', 'core 的 app 服务（只有 stop）的描述符：插件请求停机经宿主的 host-shutdown 服务'],
  ['AppService', 'core 的 app 服务（只有 stop）的接口：插件请求停机经宿主的 host-shutdown 服务'],
  ['whenService', '按服务名等提供者到位再挂载的方法：跟随选中的那一家用选择层的 follow'],
  ['quietLogger', 'App 给注入的日志器另包的一层：不抛错是对注入实现的要求'],
  ['reportQuietly', '清理链给报告器设的防：不抛错是对报告器的要求；日志中枢对订阅者的隔离写在 push 里'],
  [
    'pluginSnapshots',
    '判缺另造插件快照的入口：unmetDependencies 直接收插件状态与 servicesBySeat，有没有提供者与往下追根读同一份服务登记',
  ],
  [
    'actingIdentity',
    '从一轮的几个参与者里取单一身份的帮手：调用上下文带这一轮的人（people），要一个具体的人时用 onePerson',
  ],
  ['sameParticipant', '判是不是同一个参与者的帮手：要一个具体的人时用 onePerson（名单恰好一个人时是他）'],
  ['nobodyCan', '一轮里几个参与者都做不了时的拒绝语'],
  ['参与者审批', '按参与者分别出的审批：一轮的人整体判，有人不够时整轮出一张够门槛的人能批的卡'],
  ['逐动作审批', '按参与者分别出的审批：一轮的人整体判，有人不够时整轮出一张够门槛的人能批的卡'],
  ['turnActorOf', '权限服务把一轮折成单一授权身份的方法：一轮带的是这一轮的人（people），等级与权限组每次现查'],
  ['actorOf', '取一条输入的授权身份：改为 api-authority 的 peopleOf，取这条输入代表的人'],
  ['selfInitiatedActor', '没有人的注入回填的无主体身份：没有人的注入写空名单 people: []'],
  ['actorPlatform', '定时任务的执行身份字段：换成 people（平台:账号 的列表）'],
  ['actorUserId', '定时任务的执行身份字段：换成 people（平台:账号 的列表）'],
  ['noCardSeveral', '几个人同在的一轮出不了要 owner 确认的卡的拒绝语：几个人同轮照样出卡，只有 owner 能批'],
  ['session:compressing', '压缩进度的专门事件，并进会话里的一步（session:step）'],
  ['scheduler:job:error', '定时任务执行失败的事件：投递是发出即走、事件派发从不抛错，它从来发不出来'],
  ['lightestThinking', '模型最浅的一档：后台调用改带模型的后台调用档位（ThinkingLevels.background），由实例配置'],
  [
    'extractThinkTags',
    '正文里任意位置的 <think> 标签都拆成思考：三家改用 api-llm 的 reasoningSplitter，只认正文开头的一段',
  ],
  [
    'isReasoningModel',
    'OpenAI 兼容插件按模型名认推理模型：输出上限的字段由实例配置 maxTokensParam 定，温度只在实例填了时发',
  ],
  ['resolveCapabilityPolicy', '风险档与可见性的权限声明：每个操作声明门槛与要不要确认（OperationPolicy）'],
  ['capabilityMinLevel', '风险档与可见性的权限声明：每个操作声明门槛与要不要确认（OperationPolicy）'],
  ['riskDefaults', '风险档与可见性的权限声明：每个操作声明门槛与要不要确认（OperationPolicy）'],
  ['RISK_DEFAULTS', '风险档与可见性的权限声明：每个操作声明门槛与要不要确认（OperationPolicy）'],
  ['RESTRICTED_LEVEL', '风险档与可见性的权限声明：每个操作声明门槛与要不要确认（OperationPolicy）'],
  ['CapabilityPolicyDecl', '风险档与可见性的权限声明：每个操作声明门槛与要不要确认（OperationPolicy）'],
  ['CapabilityRisk', '风险档与可见性的权限声明：每个操作声明门槛与要不要确认（OperationPolicy）'],
  ['CapabilityVisibility', '风险档与可见性的权限声明：每个操作声明门槛与要不要确认（OperationPolicy）'],
  ['CapabilityConfirm', '风险档与可见性的权限声明：每个操作声明门槛与要不要确认（OperationPolicy）'],
  ['resolveMinLevel', '风险档与可见性的权限声明：每个操作声明门槛与要不要确认（OperationPolicy）'],
  ['confirmOverrides', '按能力键覆盖确认档的配置：确认的覆盖写在 authorityOverrides 里'],
  ['restrictedPolicy', '免确认白名单（含通配与时长）：确认只由声明与 authorityOverrides 定'],
  ['waivesConfirm', '免确认白名单：确认只由声明与 authorityOverrides 定'],
  ['markPolicyEnabled', '免确认白名单的计时：确认只由声明与 authorityOverrides 定'],
  ['allowRestricted', 'MCP 服务端按可见性暴露受限工具：暴露按最高暴露门槛 maxLevel'],
  [
    '@aalis/plugin-cli',
    '跑在实例进程里的终端界面插件：终端改由另起进程的终端客户端 @aalis/cli 经 WebUI 服务的会话连接接入',
  ],
  ['terminal:claimed', '实例进程里的界面占住终端时让控制台日志停写的事件：实例进程里不再有占住终端的界面'],
  ['terminal:released', '实例进程里的界面占住终端时让控制台日志停写的事件：实例进程里不再有占住终端的界面'],
  ['openNetworkGate', '浏览器工具在本进程开的 SOCKS5 网络闸：浏览器改经网络服务的本机代理联网'],
  ['util-network-guard', '进程级出网闸的包：取不可信网址改经网络服务的 fetchUntrusted，出口策略在网络服务的配置里'],
  ['setNetworkPolicy', '权限插件把配置文档顶层的 network 灌进进程级出网闸：出口策略在网络服务的配置里'],
  ['assertSafeUrl', '进程级出网闸对网址的预检：目标判定在网络服务里'],
  ['assertSafeHost', '进程级出网闸对主机名的预检：目标判定在网络服务里'],
  ['isPrivateAddress', '进程级出网闸的私网判定：目标判定在网络服务里'],
  ['assertPortAllowed', '进程级出网闸的端口判定：目标判定在网络服务里'],
  ['host-config:changed', '宿主配置文档变了的事件：由 host-config 服务的 watch 通知，不带改了哪里'],
  ['HostConfigChange', '宿主配置文档变了的事件的参数（改了哪个实例的配置段或整份文档）：watch 不带改了哪里'],
  ['startAalis', 'runtime 的启动入口的旧名字，现在叫 start'],
  ['StartAalisOptions', 'runtime 的启动入口的选项的旧名字，现在叫 StartOptions'],
  ['AalisConfig', '配置文档类型的旧名字，现在叫 ConfigDocument'],
  ['AalisEvents', '事件表的旧名字，现在叫 EventMap'],
  ['principalOf', '权限服务的「这一轮的主体」：本机文件改走触及的判定'],
  ['principalKind', '权限服务的「这一轮的主体」：本机文件改走触及的判定'],
  ['localFileInScope', '媒体判据的本机文件判法：本机文件改写真实路径、走触及的判定'],
  ['LocalFileDeps', '媒体判据的本机文件判法：本机文件改写真实路径、走触及的判定'],
  ['storage_uri', '发附件、截图结果里的存储地址字段，合进 ref'],
  ['history_ref', '发附件按历史引用重发的参数，合进 ref'],
  ['code-runner', '跑代码的插件 plugin-tool-code-runner 与它的工具分组：计算类的活走 exec'],
  ['code_runner', '跑代码的插件 plugin-tool-code-runner：计算类的活走 exec'],
  ['run_python', '跑代码的插件的工具：计算类的活走 exec'],
  ['run_javascript', '跑代码的插件的工具：计算类的活走 exec'],
  ['resolveAgainstCwd', '按存储地址把工具路径相对当前目录求值：工具路径改为本机真实路径'],
  ['SandboxGrants', '沙箱策略按原因分开放的提权：改为交这条命令批过的目标（sandboxPolicyOf 的 approved）'],
  ['readAllowWithin', '沙箱策略拒读之后按目录放回：改为路径规则 readAllow'],
  ['landingPaths', '沙箱策略按落点批准的路径：改为批过的目标里的确切路径（writeAllow）'],
  ['会话媒体', '按种类、会话与写入方分层的会话媒体目录：改为一个会话一个目录的会话附件（attachments 根）'],
  ['MEDIA_KIND_DIRS', '会话媒体按种类分的目录：会话附件只有一层会话目录'],
  ['sessionMediaUri', '写入方在会话媒体里的目录：会话附件的目录是 sessionAttachmentsUri'],
  ['writeSessionMedia', '写进会话媒体的函数：写入方经会话附件服务的 write 写'],
  ['clearSessionMedia', '写入方各清自己的会话媒体：清理归会话附件服务'],
  ['inboundMedia', '收到的消息的附件的记账：改为会话附件服务的 receive'],
  ['MEDIA_WRITER', '各写入方在会话媒体里的子目录名：会话附件不按写入方分'],
  ['mediaScopeOf', '媒体判据的第一方入口，改名 attachmentScopeOf'],
  ['mediaInScope', '媒体判据，改名 attachmentInScope'],
  ['historyMediaRefs', '历史里系统记下的引用，改名 historyAttachmentRefs'],
  ['tmp:/browser', '浏览器截图的临时目录：截图写进会话附件'],
  ['aalis-file://', 'file-reader 自己的文件引用：收到的文件存成会话附件，按附件地址取'],
  ['computeFileId', 'file-reader 按会话加盐的文件 ID：按附件地址取'],
  ['lruMaxTotalMB', 'file-reader 自己的存储总量上限：保留期归会话附件服务'],
  ['.meta.json', 'file-reader 自己的元信息文件：会话附件的元信息是同名加 .json'],
  [
    'crossSessionMode',
    '向量记忆自己的跨会话检索范围（四档）：改为按会话的开关 crossSessionRecall，别的会话的命中按取别的会话的规则判',
  ],
  ['跨会话检索模式', '向量记忆自己的跨会话检索范围（四档）：改为按会话的开关「跨会话召回」'],
  ['recallScope', '关系图自己的按会话范围（本会话、全部）：注入改按证据的来源会话过取别的会话的规则'],
  ['关系图范围', '关系图自己的按会话范围（本会话、全部）：注入改按证据的来源会话过取别的会话的规则'],

  ...['GraphDefinition', 'GraphData', 'GraphKind', 'ChartTone'].map((name): [string, string] => [
    name,
    '声明式页面的关系图组件：关系图由提供它的插件自带前端画',
  ]),
  // 子任务插件由子代理插件取代：子代理的建、等、改设置、删与会话之间传话各有新工具
  ['plugin-subtask', '子任务插件，由子代理插件 plugin-subagent 取代'],
  ['create_subtask', '建子任务的工具，由 subagent_create 取代'],
  ['check_subtask', '查子任务的工具，由 subagent_wait（timeout_seconds 为 0）取代'],
  ['wait_subtasks', '等子任务的工具，由 subagent_wait 取代'],
  ['send_to_subtask', '追问子任务的工具，由会话之间传话的 session_send 取代'],
  ['set_subtask_setting', '改子任务设置的工具，由 subagent_set_setting 取代'],
  ['delete_subtask', '删子任务的工具，由 subagent_delete 取代'],
  ['subtask/parent-status', '父会话每次调模型时插的子任务提醒：结果在交回时就以通知送到父会话'],
  ['report_to_parent', '子会话回复后合成的回报调用：结果在交回时就以通知送到父会话'],
  ['_tokenContributions', '人设消息上记子任务附加段长度的元数据：子会话的提示词按贡献点拼，用量按注入者记'],
  ['partSubtask', '用量拆分表的子任务一项：子任务插件已删，没有产出方'],
  // 工作流并进子代理插件：没有编排服务，定义与运行历史的位置固定
  ['plugin-workflow', '工作流插件，并进子代理插件 plugin-subagent'],
  ['api-workflow', '工作流的契约包：定义与运行记录的类型挪进子代理插件内部，没有别的插件调编排服务'],
  ['WorkflowService', '编排服务：只有子代理插件自己的工具与工作流页操作编排'],
  // 数据目录里的插件与用户技能、用户写的文件工具同一类，包名统一成 plugin-custom-*
  ['plugin-plugins', '数据目录里的插件，改名 plugin-custom-plugins'],
  // 会话选的工具由分组与单个工具的开关合成（api-tools 的 ToolSelection），只传分组的旧写法会漏掉开关
  ['sessionGroups', '工具服务按会话取启用的分组，由 selectionOf（分组与单个工具的开关）取代'],
  ['enabledGroups', '工具调用上下文里启用的分组，由 selection（分组与单个工具的开关）取代'],
  ['guardLocalPort', '插件登记、命令在沙箱里拒连的本机端口：沙箱里的命令联网只连得上网络服务的公网代理'],
  ['loopbackPort', '插件连的地址是本机回环时取端口，给本机端口的登记用'],
  ['localPorts', '触及与沙箱策略里拒连的本机端口'],
];

/** [事件名, 删掉的是什么]：不论引号、反引号都不能再出现 */
const REMOVED_EVENTS: Array<[string, string]> = [
  ['app:ready', '启动就绪，没有替代'],
  ['app:started', '启动完成，没有替代'],
  ['app:stopping', '停机：插件用自己的收尾，宿主读 App.stopping'],
  ['app:restarting', '重启，没有替代'],
  ['service:changed', '服务变更，由选择层的 watch 取代'],
  ['plugins:changed', '插件状态变更，由 plugins 服务的 watch 取代'],
  ['plugin:loaded', '插件激活，没有替代'],
  ['plugin:unloaded', '插件卸载，没有替代'],
  ['trigger:fired', '定时任务执行时广播的通用触发事件：第一方没有订阅者，编排有自己的定时与事件触发器'],
  ['workflow:run:start', '编排运行开始：运行的起止看运行历史与工作流页'],
  ['workflow:run:done', '编排运行成功：运行的起止看运行历史与工作流页'],
  ['workflow:run:error', '编排运行失败或取消：运行的起止看运行历史与工作流页'],
  ['workflow:node:done', '编排的一个节点结束：节点的结果看运行历史'],
];
/** core 契约文档按版本记历史的表格逐版写着删掉的名字，那些行不查 */
const HISTORY_FILE = 'docs/design/core-contract.md';
/** 历史表格的一行：以版本号开头 */
const HISTORY_ROW = /^\| \d+\.\d+\.\d+ \|.*$/gm;

/**
 * [标识, 删掉的是什么]：页面契约第一版的写法。界面客户端的菜单项也有 danger、表格也有自己的搜索框，
 * 质量门槛的测试要写出这些旧写法来验证它们被拒收，这几处不查（PAGE_SYNTAX_EXEMPT）
 */
const REMOVED_PAGE_SYNTAX: Array<[string, string]> = [
  ['refresh:', '页面、表格与关系图的定时刷新，改由插件在数据变化处 invalidate'],
  ['danger:', '页面动作的 danger，由效果 effect 取代'],
  ['searchable', '表格的搜索开关：行数超过一页时宿主自己出搜索框'],
  ["type: 'stat'", '统计组件，并进键值组件 info'],
  ["type: 'form'", '表单组件，改为动作带输入'],
  ["type: 'tabs'", '标签页组件，改为页面最外层的标签页排法'],
  ["type: 'graph'", '关系图组件：关系图由提供它的插件自带前端画'],
];
const PAGE_SYNTAX_EXEMPT = [
  'packages/plugin-webui-client/',
  'test/webui-client/',
  'test/plugins/webui-page-check.test.ts',
  'test/plugins/webui-pages.test.ts',
];

/** [包目录, 标识, 删掉的是什么]：只在这个包的源码与 package.json 里查 */
const REMOVED_IN_PACKAGE: Array<[string, string, string]> = [
  ['core', 'onReady', '应用启动完毕才跑的回调'],
  ['core', 'onDrain', '收尾回调'],
  ['plugin-webui-server', 'doctor:updated', '旧 /ws 上诊断页的刷新特判'],
  ['plugin-webui-server', 'api-todo-list', '旧 /ws 推送待办'],
  ['plugin-webui-server', 'relationGraphDefaultSpacing', '关系图的布局疏密不归 WebUI 管：由提供关系图的插件配置'],
  ['plugin-session-manager', 'api-webui', '会话页与它的页面动作，由会话协议取代'],
  // git 自己的 worktree（git 目录里的 worktrees 管理目录）是正当用法：会话记下的 worktree 只在会话管理与触及插件里查，
  // 触及契约的落点正则里有 git 的那个目录，只查字段的写法
  ...['api-session-manager', 'plugin-session-manager', 'plugin-reach'].map((pkg): [string, string, string] => [
    pkg,
    'worktrees',
    '会话记下的 worktree（会话记录的 worktrees、触及输入的 worktrees）：附加目录做的是同一件事',
  ]),
  ['api-reach', 'worktrees:', '触及输入的 worktrees：附加目录做的是同一件事'],
  // 常见的词，只在技能注册表里查
  ['plugin-skills', 'rescan', '手动重扫：每个目录有监听，挂不上的每回合比对'],
  ['plugin-skills', 'listSkillFiles', '服务方法：列附属文件归 skill_list_files'],
  ['plugin-skills', 'readSkillFile', '服务方法：读附属文件归 skill_read_file'],
  ['plugin-skills', 'SkillFileInput', '写技能的附属文件的类型：写技能的工具在用户技能的来源插件里'],
  ['plugin-skills', 'api-storage', '技能注册表不再经存储读写技能目录：目录由来源经 skills:source 交来'],
  ['plugin-checkpoint', 'api-webui', '检查点的页面动作，由会话协议的回滚取代'],
  ['plugin-todo-list', 'api-webui', '待办的页面动作，由会话协议的计划条目与清空取代'],
  // 别的包里有 turnModelInfo 这类局部变量，只在本包查
  ['api-llm', 'ModelInfo', '没有引用方的模型信息类型：模型列表的形状归 api-webui 的 REST 类型'],
  // 常见的常量名，只在三个模型插件里查
  ...['plugin-llm-deepseek', 'plugin-llm-openai', 'plugin-llm-ollama'].map((pkg): [string, string, string] => [
    pkg,
    'MODEL_CAPABILITIES',
    '按模型名认能力的名字表：没写单模型能力覆盖的模型用缺省能力（Ollama 用探测到的能力，探测不到时只有 chat）',
  ]),
  // 常见的变量名，只在存档的写方与读方查
  ['plugin-message-archive', 'fileNames', '存档只记文件名的附件清单，由登记的键 Attachments（种类、名字与地址）取代'],
  ['plugin-session-server', 'fileNames', '存档只记文件名的附件清单，由登记的键 Attachments（种类、名字与地址）取代'],
  ['plugin-session-server', 'listLLMModels', '会话设置写死的可选项，可选项改由字段的 dynamicOptions 指向提供它的服务'],
  ['plugin-session-server', 'api-llm', '会话设置写死的可选项（模型列表）'],
  // 常见的词，只在媒体插件里查
  ['plugin-media', 'delivery', '看图的交付方式（vision.delivery），由按会话设的看图方式 visionMode 取代'],
  ['plugin-session-server', 'listModels', '会话设置写死的可选项（人设列表）'],
  ['api-session-protocol', 'sessionDefaults', '写路径不带子会话默认值：新界面没有编辑它的地方'],
  ['plugin-session-server', 'sessionDefaults', '写路径不带子会话默认值：新界面没有编辑它的地方'],
  ['plugin-user-profile', "'instruct", 'user-profile 查看与增删第三方行为指令的 /instruct 指令族'],
  ['plugin-user-profile', 'api-authority', 'user-profile 只为判第三方行为指令的发言人等级而用的权限服务'],
  // 一轮只认一个授权身份的字段 actor：契约里换成这一轮的人 people。常见的词（审批对象的 origin.actor 在会话协议里照旧），
  // 只在换掉它的五个契约包里查
  ...['api-authority', 'api-tools', 'api-commands', 'schema-message', 'api-agent'].map(
    (pkg): [string, string, string] => [
      pkg,
      'actor',
      '一轮的授权身份：换成这一轮的人 people（名单），等级与权限组每次现查',
    ],
  ),
  // 常见的词，只在压缩的契约与实现里查
  ['api-memory', 'keepRecent', '压缩保留最近若干条原文，由全量压缩取代'],
  ['plugin-memory-summary', 'keepRecent', '压缩保留最近若干条原文，由全量压缩取代'],
  // plugin-adapter-onebot 的 forward.summaryPrompt 是合并转发摘要的另一个键，只在摘要插件里查
  ['plugin-memory-summary', 'summaryPrompt', '自定义摘要提示词：一份提示词覆盖两套结构化摘要模板会丢掉结构'],
  // webui-client 另有同前缀的 parsePlatforms（解析平台状态接口），只在这两个包查
  ...['plugin-memory-vector', 'plugin-tool-session'].map((pkg): [string, string, string] => [
    pkg,
    'parsePlatform',
    '按会话 id 第一段取平台的私有函数，由会话管理记下的出生平台 originPlatform 取代',
  ]),
  ['plugin-agent', 'this.historyLimit', '对话代理按插件配置读历史条数，改为按会话设置项 historyLimit 读'],
  // 常见的词，只在跨会话历史插件里查
  [
    'plugin-memory-history',
    'toolEnabled',
    '注册 recent_messages 的插件级开关：它在会话历史读取工具分组里，用不用由分组按会话开关',
  ],
  // 常见的词（会话管理的默认名等另有正当用法），只在 agent 的契约与实现里查
  ...['api-agent', 'plugin-agent'].map((pkg): [string, string, string] => [
    pkg,
    'subtask',
    '用量拆分的子任务桶（TokenUsageBreakdown.subtask）：唯一的产出方子任务插件已删',
  ]),
  // 常见的词，只在子代理插件里查：工作流的定义与运行历史的位置固定，工具在不在由分组管
  ['plugin-subagent', 'defsDir', '编排定义目录的配置：定义固定在内容目录 self:/subagent/workflows/'],
  ['plugin-subagent', 'runsFile', '运行历史文件的配置：运行历史固定在私有目录 pluginData:/subagent/workflow-runs.json'],
  ['plugin-subagent', 'enableTools', '登记工作流工具的开关：工具在不在由 workflow 分组管'],
  ['plugin-maimai', 'formatHelp', '手写的 /maimai 帮助，由指令系统生成的用法取代（查询目标与条数是带说明的位置参数）'],
  [
    'plugin-tools',
    "'background-task'",
    '执行器私有的结束通知种类，挪进 api-tools 作契约常量 BACKGROUND_TASK_NOTICE，执行器与界面都引用它',
  ],
  // 常见的词，只在聊天审批里查
  ['plugin-chat-approval', 'ASKING', '聊天审批按结尾的问号猜是在问、不是应答：引用了审批消息的应答词照算'],
  // 常见的词（会话协议的条目另有 undelivered），只在审批契约里查
  ['api-approval', 'undelivered', '审批面的接入报某一张没送到：聊天窗口不判在场，没送达的不再补推'],
  ['api-approval', 'present()', '审批面的接入问自己还算不算在场：聊天窗口不判在场，不再据它撤接入'],
  // 会话层不认识具体的设置项：设置项是各插件配置里写了 session 的字段，会话管理、会话设置、会话协议与会话服务的源码里不出现
  // 它们的键。只列字面上不会误撞的键（llm、think、persona 这类常用词在这些包里另有正当用法）
  ...[
    'api-session-manager',
    'plugin-session-manager',
    'api-session-settings',
    'plugin-session-settings',
    'api-session-protocol',
    'plugin-session-server',
  ].flatMap(pkg =>
    [
      'systemPromptExtra',
      'maxToolIterations',
      'disableOutputFormat',
      'clientSideJsonRendering',
      'enabledToolGroups',
    ].map((key): [string, string, string] => [pkg, key, '具体的设置项是插件配置里的字段，会话层不认识']),
  ),
];

function* walk(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (!SKIP_DIRS.has(name) && !SKIP_PATHS.has(full)) yield* walk(full);
    } else if (TEXT.test(name) && !name.endsWith('-lock.json')) {
      yield full;
    }
  }
}

function scannedFiles(): string[] {
  const files = SCAN_DIRS.flatMap(dir => [...walk(join(ROOT, dir))]);
  for (const name of SCAN_FILES) files.push(join(ROOT, name));
  return files.map(file => relative(ROOT, file)).filter(file => file !== SELF);
}

describe('已删除的机制不留痕迹', () => {
  const files = scannedFiles().map(file => {
    const text = readFileSync(join(ROOT, file), 'utf-8');
    return [file, file === HISTORY_FILE ? text.replace(HISTORY_ROW, '') : text] as const;
  });
  it.each(REMOVED)('%s（%s）', identifier => {
    const hits = files.filter(([, text]) => text.includes(identifier)).map(([file]) => file);
    expect(hits).toEqual([]);
  });

  it.each(REMOVED_EVENTS)('事件 %s（%s）', name => {
    const hits = files.filter(([, text]) => text.includes(name)).map(([file]) => file);
    expect(hits).toEqual([]);
  });

  it.each(REMOVED_PAGE_SYNTAX)('%s（%s）', identifier => {
    const hits = files
      .filter(
        ([file, text]) => !PAGE_SYNTAX_EXEMPT.some(prefix => file.startsWith(prefix)) && text.includes(identifier),
      )
      .map(([file]) => file);
    expect(hits).toEqual([]);
  });

  it('页面契约旧写法的豁免路径都在：改名或挪走后这份豁免不能悄悄失效', () => {
    for (const prefix of PAGE_SYNTAX_EXEMPT) {
      expect(
        files.some(([file]) => file.startsWith(prefix)),
        prefix,
      ).toBe(true);
    }
  });

  it.each(REMOVED_IN_PACKAGE)('%s 里没有 %s（%s）', (pkg, identifier) => {
    const dir = join(ROOT, 'packages', pkg);
    const hits = [...walk(join(dir, 'src')), join(dir, 'package.json')]
      .filter(file => readFileSync(file, 'utf-8').includes(identifier))
      .map(file => relative(ROOT, file));
    expect(hits).toEqual([]);
  });
});
