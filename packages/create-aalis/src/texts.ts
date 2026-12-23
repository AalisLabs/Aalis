// 脚手架自己的原文字典：终端里显示的句子（提问、选项、提示与报错）。生成的文件不经这里，按安装界面的语言写在模板包 files.ts 的 COPY 里
import { defineTexts } from '@aalis/schema-i18n';
import en from './locales/en.js';

const SOURCE = {
  header: '=== 创建 Aalis 项目 ===',
  uiLanguageTitle: '安装界面的语言',
  projectName: '项目目录名',
  dirNotEmpty: '目录已存在且非空：{dir}（加 --force 覆盖写入）',
  advancedHint: '默认装常用的一套。要选模板档、记忆后端、embedding 或向量库，加 --advanced 重新运行。',
  tierTitle: '模板档',
  ollamaFound: '探到 Ollama（{base}），零 key 可用。',
  ollamaFoundNoChat: '探到 Ollama（{base}），零 key 可用；里面还没有对话模型，启动前先 ollama pull 一个对话模型。',
  chatTitle: '对话模型',
  platformsTitle: '接入平台（可多选）',
  memoryTitle: '记忆后端',
  semanticQuestion: '要长期语义记忆吗？按意思找回很久以前聊过的内容，需要一个 embedding 模型',
  embeddingTitle: 'Embedding 提供者',
  vectorstoreTitle: '向量库',
  languagesTitle: 'Aalis 的语言列表（排在前面的先用，缺译文时依次用后面的）',
  languageChain: 'Aalis 的语言列表：{chain}。就按这个顺序吗？',
  packTitle: '找到提供 {name}（{tag}）的语言包，要一起装吗',
  packSkip: '不装',
  packSearchFailed: '连不上 {registry}，没能检索 {name}（{tag}）的语言包',
  packSearchEmpty: '{registry} 上没有 {name}（{tag}）的语言包',
  packSearchEmptyMirror:
    '{registry} 上没有检索到 {name}（{tag}）的语言包；这个源可能不支持检索，可以加 --registry https://registry.npmjs.org 重试',
  languageUnprovided: '没有插件提供 {name}（{tag}），语言列表里不写它',
  missingValue: '参数 {flag} 缺少值',
  unknownOption: '未知选项 {flag}',
  badLanguage: '--lang 里的「{item}」不是语言标签：写 zh-CN、en 这类标签，多项用逗号分隔',
  optionsTitle: '{title}：',
  chooseOne: '选一个（序号，回车 = {shown}）：',
  chooseMany: '选若干（逗号或空格分隔序号，回车 = {shown}）：',
  orderPrompt: '按优先顺序输入序号，没输入的照原顺序接在后面（回车 = 照原顺序）：',
  warning: '  注意：{error}',
  yesOrNo: '请输入 y 或 n。',
  badToken: '无法识别「{token}」：请只输入序号（如 1,2 或 1 2），不要含字母或符号。',
  outOfRange: '序号 {n} 超出范围（应在 1-{count}）。',
  duplicate: '序号 {n} 重复了。',
  singleChoice: '这是单选，请只输入一个序号。',
  nameEmpty: '名称不能为空。',
  nameTooLong: '名称过长（>214 字符）。',
  nameSpace: '名称不能含空格。',
  reservedName: 'npm 保留了 node_modules 和 favicon.ico，不能用作包名。',
  nameUppercase: '名称必须全小写（npm 包名规则，如 my-bot）。',
  scopeFormat: 'scope 包名格式应为 @scope/name。',
  scopeInvalid: 'scope「{scope}」非法（须以小写字母/数字开头，仅含 a-z 0-9 . _ -）。',
  nameLeadingDot: '名称不能以 . 或 _ 开头。',
  nameChars: '名称只能含小写字母、数字、- . _，且以字母或数字开头（如 my-bot）。',
  badProjectName: '非法项目名「{name}」：{error}',
  unknownTier: '未知模板档「{tier}」，请输入 {tiers}。',
  noWebui: '--webui-host 定的是 WebUI 服务的监听地址，要装的插件里却没有它。去掉这个参数，或选上 WebUI。',
  badWebuiHost:
    '--webui-host 的值「{host}」不是主机名或 IP 地址：写成 0.0.0.0、:: 或 bot.example 这样，不带协议、端口与方括号',
  badRegistry:
    '--registry 的值「{registry}」不是源的地址：写成 https://registry.npmmirror.com 这样，以 http:// 或 https:// 开头的完整网址',
  registryCredentials:
    '--registry 的地址里不要带用户名和口令：写成 https://registry.example.com 这样，私有源的令牌写进 .npmrc',
  unknownChannel: '未知渠道「{channel}」，请输入 rc / beta / alpha。',
  nodeTooOld: 'Aalis 需要 Node.js {need} 起，当前是 {current}。',
  upgradeNode: '升级方法见 {url}',
  badOllamaHost:
    'OLLAMA_HOST 的值「{value}」不是有效的地址：写成 主机:端口（如 127.0.0.1:11434）或完整地址（如 http://主机:端口）',
  nonTty: '检测到非交互式环境（stdin 不是 TTY），无法逐项提问。改用非交互的写法：',
  nonTtyYes:
    '  npm create aalis@latest <名> -- --yes             # 全取默认：探到本机 Ollama 时对话模型与语义记忆都用它，否则 DeepSeek、不装语义记忆；平台是 WebUI',
  nonTtyTier: '  npm create aalis@latest <名> -- --tier minimal    # 按某一档的默认装：bare、minimal、standard、full',
  nonTtyServer:
    '  npm create aalis@latest <名> -- --yes --webui-host 0.0.0.0    # 服务器与容器：WebUI 监听这个地址，启动时不打开浏览器',
  nonTtyKeys: '要密钥的插件，生成后在 data/aalis.config.yaml 里填，或启动后在 WebUI 插件区填。',
  cancelled: '已取消，没有生成任何文件。',
  downloading: '正在下载模板…',
  templateFallback:
    '模板包 {name} 没按 {channel} 渠道定下版本（标签查询失败，或标签上没有够成熟的版本），用的是 latest。',
  templateFailed: '没能取到模板包 {name}：{reason}',
  templateBroken: '模板包 {name} 装上了，却读不进来：{reason}',
  templateRetry:
    '重试：重新运行刚才的命令；要换一个源，加 --registry <源地址>（官方源是 https://registry.npmjs.org）。',
  templateFormat: '这个脚手架太旧，认不出源上的模板。改用最新的：npm create aalis@latest',
  catalogOffline: '（无法连接 npm，full 档回退离线静态表）',
  catalogEmpty:
    '（{registry} 的插件检索没有返回官方插件，full 档只装了 standard 档的插件与各问的全部选项；这个源可能不支持检索，可以加 --registry https://registry.npmjs.org 重试）',
  generated: '已生成项目：{dir}（启用 {count, number} 个插件）',
  channelFallback:
    '这些包没按 {channel} 渠道定下版本（标签查询失败，或标签上没有够成熟的版本），package.json 里写的是 latest：{names, list}',
  installing: '正在 npm install（可能需要几分钟）…',
  startFailed: '无法启动 npm（{error}）。请检查 PATH 中是否有 npm 以及你是否有执行权限。',
  installFailed: 'npm install 失败：{reason}',
  timeoutReason: '2 分钟内没有下载完，源没有回应，或网络太慢。',
  diskReason: '磁盘空间不够（ENOSPC）。',
  diskFix: '  腾出空间后再装。',
  permissionReason: '没有写入权限（EACCES）。',
  permissionFix: '  不要用 sudo 重试：把项目目录与 npm 的缓存目录（npm config get cache 查看）改回当前用户所有，',
  permissionExample:
    '  例如 sudo chown -R "$(whoami)" <目录>；报的是全局目录时，用 nvm 装的 Node，或 npm config set prefix ~/.npm-global。',
  fileLockedReason: '{path} 换不了（{code}）：它正被别的程序占用，或者当前用户没有权限改。',
  someFile: '有一个文件',
  fileLockedFix:
    '  关掉占着它的程序再重试；Windows 上常是杀毒软件正在扫刚下载的文件，或编辑器、另一个终端开着这个目录。',
  platformReason: '依赖 {pkg} 不支持这台机器的系统或 CPU 架构（EBADPLATFORM）。',
  platformFix: '  加 --advanced 重新生成，换掉用到它的插件（npm ls {pkg} 查是哪个）。',
  platformReasonUnknown: '有一个依赖不支持这台机器的系统或 CPU 架构（EBADPLATFORM）。',
  platformFixUnknown: '  加 --advanced 重新生成，换掉用到它的插件。',
  peerReason: 'npm 解不开依赖版本（ERESOLVE）。',
  peerFix: '  新生成的项目里不该出现：请把上面的日志附进问题报告 https://github.com/AalisLabs/Aalis/issues',
  browserReason: '下载浏览器失败：用到浏览器的插件装的时候要下载 Chrome。',
  browserMirror:
    '  设镜像地址后重装：PUPPETEER_CHROME_DOWNLOAD_BASE_URL=<镜像地址> PUPPETEER_CHROME_HEADLESS_SHELL_DOWNLOAD_BASE_URL=<镜像地址> npm install；',
  browserSkip:
    '  或先不装用到浏览器的插件：从 package.json 的 dependencies 删掉它们再 npm install（npm ls puppeteer 查是哪几个）。',
  nativeReason: '原生模块 {pkg} 编译失败：本机缺 C/C++ 编译工具。',
  nativeTools:
    '  装上编译工具后重装：macOS 执行 xcode-select --install；Linux 装 build-essential 与 python3；Windows 装 Visual Studio 的「使用 C++ 的桌面开发」。',
  nativeReplace: '  或加 --advanced 重新生成，换掉用到它的插件（npm ls {pkg} 查是哪个）。',
  nativeReasonUnknown: '有一个原生模块编译失败：本机缺 C/C++ 编译工具。',
  nativeReplaceUnknown: '  或加 --advanced 重新生成，换掉用到它的插件。',
  missingReason: '源上没有这个包或这个版本（{code}）。',
  missingFix:
    '  核对包名与版本；用的是镜像源时，刚发布的版本可能还没同步，稍后重试或临时换回官方源：npm install --registry=https://registry.npmjs.org。',
  networkReason: '连不上 npm 源（{code}）。',
  networkFix: '  检查网络与代理设置后重试；默认源不通时换一个：npm config set registry <源地址>，再 npm install。',
  unknownReason: '原因见上面 npm 的报错。',
  retry: '重试：cd {dir} && npm install',
  npmLog: 'npm 的完整日志：{log}',
  troubleshooting: '安装排障：{url}',
} as const;

export type Source = typeof SOURCE;

export const t = defineTexts({ ns: 'create-aalis', language: 'zh-CN', source: SOURCE, locales: { en } });
