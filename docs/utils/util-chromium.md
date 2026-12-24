# util-chromium — 启动 Chromium

`@aalis/util-chromium` 是浏览器工具（[plugin-tool-browser](../plugins/plugin-tool-browser.md)）与绘图（[plugin-draw](../plugins/plugin-draw.md)）共用的 Chromium 启动器与浏览器持有者 `BrowserHolder`，另提供绘图用的离线渲染 `OfflineRenderer`。它直接调用或构造，不登记服务。puppeteer 只由本包依赖，且在真要启动浏览器时才加载。

## 启动器

`launchChromium` 启动一个 Chromium，两边相同的启动参数只在这里给：

- `sandbox` 为真时带 Chromium 沙箱启动，启动失败就报错，不回落到不带沙箱；为假时以 `--no-sandbox --disable-setuid-sandbox` 启动。交给 puppeteer 启动之后失败的抛 `ChromiumLaunchError`（消息是 puppeteer 的原话，或写明启动后没开出第一个页面；浏览器自己退出了的，后面接上退出码或信号，往错误输出里写了东西的再接上它的开头，最多 2000 字）；还没交给它就失败的（要启动的可执行文件不在、求自带的路径出错、建不了用户数据目录）与系统起不来这个文件的抛 `ChromiumSetupError`；puppeteer 加载失败原样抛出、配置用不了抛 `PuppeteerConfigError`（见「只启动 Chrome」一条）。沙箱不可用只落在 `ChromiumLaunchError` 上，调用方据此只在它上面提沙箱。
- 带 `--disable-dev-shm-usage`：共享内存改用临时目录，容器里的 `/dev/shm` 常常很小。
- 不预加载：启动前在用户数据目录里把 Chrome 的「预加载网页」设成不预加载，并带 `--disable-features=Prerender2` 启动，网页配的预加载规则（speculation rules）不起作用。headless shell 不读那项设置，靠启动参数不在后台先开好页面，先取回来的请求照发。预加载时，点进浏览器先开好的页面后 puppeteer 的 `page.url()` 停在原来的网址。
- SIGINT、SIGTERM、SIGHUP 不交给 puppeteer 处理，浏览器由调用方的生命周期关。
- 经管道连接：宿主不经停机退出（崩溃、被 SIGKILL、未捕获异常）时管道由系统关掉，浏览器随之退出。
- 浏览器写回来的一条消息上限 256 MiB（同 puppeteer 经 WebSocket 连接时的上限）：还没收完就超过的，强杀这个浏览器，经 `logger` 记一条告警，对使用方来说同浏览器自己断开一样。网页往控制台输出的内容整条写回来，多长由网页定，一条超过 Node 的字符串上限（约 5.37 亿字）时 puppeteer 转换出错、宿主进程随之退出，所以在那之前收住。握手完成之后开始算。
- 要启动的可执行文件启动前先查，不在的抛 `ChromiumSetupError`，不交给 puppeteer：调用方给的，报「executablePath 指向的文件不在（…）」；puppeteer 配置里的（`PUPPETEER_EXECUTABLE_PATH`、`.puppeteerrc`），报「puppeteer 配置里的可执行文件不在（…）」。两样都没给时查自带的 Chrome（`headless` 为 `'shell'` 时是 headless shell），路径照 puppeteer 自己的解析（启动用的同一个）求；没装就报「自带的 chrome 没装（应在 …），安装：…」，写出它在缓存里该在的位置与安装命令（用本包依赖的那份 puppeteer 的命令行，headless shell 装的是 `chrome-headless-shell`）：puppeteer 自己的报错不写该在哪，给的安装命令是 npx，不提升依赖的布局下另取一份 puppeteer、装上别的版本。puppeteer 求自带的路径用上次启动的浏览器（还没启动过时是默认浏览器）的版本：默认浏览器配成别的、本进程还没启动过浏览器时求不准，那一次不查，由 puppeteer 报它的原话，之后的启动都先查。
- 文件在、系统起不来的（是目录、没有执行权限，它要的解释器或动态加载器不在，格式不对或是别的架构的，进程数到上限）同样抛 `ChromiumSetupError`，消息带系统的原话；puppeteer 不接系统起进程的错，不管的话宿主进程随之退出。进程起来了又当即退出的抛 `ChromiumLaunchError`，如 Linux 上缺动态库的、格式不对而系统改由 `sh` 去跑的，原因看消息里接上的错误输出；什么都没写的看退出码或信号，如 macOS 上签名坏了的由系统以 SIGKILL 杀掉、Windows 上缺 DLL 的以错误码退出。macOS 上路径要写到 `.app` 里面的那个文件，如 `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`。
- 用户数据目录由启动器建与删：每次启动新建一个（`aalis-chromium-profile-` 开头）交给 puppeteer，上一代的 cookie 与存储不带到下一代。建在 puppeteer 自己建它时的位置：puppeteer 配置里的临时目录（`PUPPETEER_TMP_DIR`、`.puppeteerrc` 的 `temporaryDirectory`），没配时是系统临时目录；建不了时抛 `ChromiumSetupError`。启动失败（含调用方停下）时先强杀还在的浏览器进程、删完目录再抛；启动成功的，浏览器进程退出（体面关、强杀、崩溃）后删。删法照 puppeteer 删它自己的临时用户目录的：遇占用重试（Windows 上浏览器的子进程退出后还会短暂占着文件）。Chrome 的进程单例（Windows 之外）另有一个目录在临时目录里：用户数据目录里的 `SingletonSocket` 是指向那个目录中套接字的符号链接，同目录还有 `SingletonCookie`；体面关时 Chrome 自己删，被强杀、崩溃时留下，所以删用户数据目录之前先顺着这个链接删掉它：只删链接指着的套接字与同目录的 `SingletonCookie`，再删这个目录本身（非递归），目录里还有别的东西就留着、记一条告警；没有这个链接（体面关过、Windows、`headless: 'shell'`）就什么都不做。删不掉的经调用方给的日志器（`logger`）记一条告警，不外抛。不让 puppeteer 建：它在启动途中先建目录、再起进程，这之间出错（如调用方这时停下）的目录没人删；启动失败时它删目录不等，宿主随即退出时留下。
- 只启动 Chrome，不随 puppeteer 配置里的默认浏览器（`PUPPETEER_BROWSER`、`.puppeteerrc`）：配成 Firefox 时，Chrome 的命令行参数（沙箱、共享内存，以及调用方给的代理、封网参数）它都不认，也不经管道连接。puppeteer 配置里的可执行文件是它默认浏览器的，默认浏览器不是 Chrome 而调用方又没给路径时不启动那个文件（当作 Chrome 启动会一直等到协议超时），抛 `PuppeteerConfigError` 写明原因与改法：在调用方的配置里给 Chrome 的路径，或去掉 puppeteer 配置里的可执行文件（`PUPPETEER_EXECUTABLE_PATH`，或 `.puppeteerrc` 的 `executablePath`）后重新启动 Aalis（puppeteer 只在加载时读一次配置，应用内的重启又沿用原来的环境变量）。

调用方给无头模式、浏览器路径、自己的启动参数（浏览器工具的代理参数、离线渲染的封网）、单条 CDP 命令的时限、记告警的日志器（`logger`），以及可选的缺省视口、停下信号（`signal`）与 `onTarget`：浏览器里出现一个目标（标签页、页面、iframe、worker；service worker 不交）就当场交给它，不等目标有网址；已有的目标再次接上时，同一个目标会再交一次。浏览器工具据此关掉网页自己开出的窗口。启动有两段等待：经管道的握手（CDP 命令，只受单条命令的时限约束，为 0 时一直等），与握手之后等浏览器开出第一个页面（30 秒，与单条命令的时限、调用方各自的时限无关），开出来才算启动完成。第二段由 `launchChromium` 自己等，不交给 puppeteer：puppeteer 等它时不收停下信号，浏览器退出了也照样等到时限。这里等时浏览器断开（进程退出）立即抛 `ChromiumLaunchError`，写明启动后随即退出，30 秒内没开出来同样抛它；这一段失败与启动失败一样先强杀、删完用户数据目录再抛。如带 Chromium 沙箱启动、宿主本身又跑在沙箱里：握手照常完成，页面一直不出现，Chrome 随即自己退出。`signal` 在启动途中（两段等待都算）断开时强杀正在启动的浏览器（同 `closeChromium` 到点时的强杀），`launchChromium` 以断开的原因失败，不等到握手或等第一个页面的时限。交进来时已断开的不启动；启动完成之后不再理会，关浏览器经 `closeChromium`（先体面关）。`bundledChromePath` 给出 puppeteer 自带 Chrome 的路径，浏览器工具据此判断要不要下载；puppeteer 的配置（`PUPPETEER_EXECUTABLE_PATH`、`.puppeteerrc`）指定了可执行文件时交回 `undefined`（自带的用不上）；默认浏览器配成别的（`PUPPETEER_BROWSER`、`.puppeteerrc`）时也交回 `undefined`（puppeteer 在启动之前按默认浏览器的版本算路径，判断不了自带的 Chrome 装没装）；`bundledChromeInstallCommand` 给出手动安装自带的 Chrome（或 `chrome-headless-shell`）的命令（用 node 跑 puppeteer 包里的命令行脚本），供调用方写进报错。

`closeChromium` 关掉 `launchChromium` 启动的浏览器：先体面关（`browser.close`），2 秒内没关完就强杀，再等这次体面关落定、用户数据目录删完。强杀交给 puppeteer 自己做（`launchChromium` 启动时交给它一个取消信号，到点断开）：它先查进程还在不在，非 Windows 上对浏览器的整个进程组发 SIGKILL，Windows 上用 `taskkill /T /F` 杀整棵进程树；只杀主进程时，它起的子进程要靠自己发现主进程不在了才退出，puppeteer 注明在 Windows 上要等宿主退出。浏览器主进程不回关闭命令时（被暂停、驱动卡住）体面关一直不返回：单条 CDP 命令的时限为 0 时 puppeteer 不设时限，收了关闭命令却不退出时它等进程退出也不设时限。进程被杀之后，puppeteer 等进程退出才让这次关闭落定；`closeChromium` 再等用户数据目录删完，只等进程退出就返回的话，调用方随即退出时目录留下。用户数据目录是临时的，强杀不丢要保存的东西。关闭出错不抛，经启动它时给 `launchChromium` 的日志器（`logger`）记一条告警。

`abortable(work, signal)` 等浏览器上的活时理会调用方的取消：一取消（含交进来时已取消）就以取消原因失败、不再等，活照常做完，结果与失败都不再交出；不给信号时就是 `work` 本身。离线渲染等渲染、浏览器工具等共用的启动与页面上的操作时用它。

`installBundledChrome` 下载自带的 Chrome。puppeteer 的命令行把压缩包下到缓存、再直接解到最终目录，被打断时留下的半截压缩包与安装目录会让之后的安装一直失败，或判为已装却无法启动；所以命令行经环境变量 `PUPPETEER_CACHE_DIR` 装进缓存根下本次新建的临时目录，装完整目录改名到 `<缓存根>/chrome/` 下的最终位置，临时目录随后删掉：下载或解压途中被打断不在缓存里留下不完整的安装。
- 缓存根取 puppeteer 配置里的 `cacheDirectory`（命令行与启动时找 Chrome 用的同一个）。
- 最终目录在而可执行文件不在的（此前在原地被打断留下的）换成这次装好的；可执行文件已在的留着。可执行文件已解出、别的文件缺的旧安装判不出来，照常当已装。
- 多个实例可以同时下载。发布时，安装者通过缓存根下的 `.aalis-install.lock` 取得独占写事务，等锁最多 15 秒。锁文件用完留着；它不放在浏览器目录里，因为 puppeteer 列已装的浏览器、清旧版本时，把浏览器目录里的每个名字按「平台-版本」解析。在同一事务内检查并发布版本目录、合并别名，最后原子替换 `.metadata`。进程退出时自动释放锁。
- 安装前删掉宿主中途崩溃留下的临时目录：只删本模块起名（前缀加创建时刻）且创建早于安装时限（5 分钟）加 1 分钟余量的；删不掉的（那次的命令行还占着文件）留到下次，不挡这次安装。
- Windows 上改名与装成之后删临时目录遇 `EPERM`、`EACCES`、`EBUSY`（杀毒软件短暂占住刚解出的文件）时隔一会儿再试，至多 20 次。没装成（命令行失败、被中止）的临时目录只删一次，删不掉的留给之后安装前的过期清理，报的仍是原来的错误。

命令行由调用方经自己的进程服务跑：`installBundledChrome` 交出参数、环境与时限，调用方须在时限到时停掉它，退出码不为 0 时抛错，正常时交回 stdout。

## 浏览器持有者

`BrowserHolder` 管按需启动的那一个 Chromium 的换代，浏览器工具与离线渲染共用。构造时给 `launch`（启动新的一代，启动参数与失败时的报错归调用方）、停用信号 `signal`、停用之后报的错的消息 `stoppedMessage`、浏览器断开时在等的一方报的错的消息 `lostMessage`、可选的 `onRetire`（清掉挂在上一代上的东西，如页面表）与记告警的 `logger`：

- `get()` 取浏览器：手上的这一代连着就交出它，否则启动新的一代；并发的取用共用同一次启动。启动失败（没停用）原样交出 `launch` 的报错，下次取用重新启动。
- 判活：浏览器自己断开（进程崩溃、被杀）时当场换代，记一条告警；手上的已断开而断开事件还没到的，取用时照样换代。
- `lost` 是手上这一代的断开信号（崩溃、被杀、换代时关掉）：puppeteer 有的等待不听浏览器断开（开页时等新页报上来的要等满 30 秒，关页时等页面脱离的一直不落定），在等的一方用 `abortable` 套上它，浏览器断开时当场以 `lostMessage` 失败，停用时关掉的报 `stoppedMessage`。`get()` 交出浏览器时取，换代之后是新一代的。
- 停用：判定只看 `signal`，调用方在停用开始时断开它（浏览器工具交插件这次激活的信号，离线渲染交自己在 `dispose()` 开头断开的；同一个信号也交给 `launchChromium`，正在启动的浏览器随之强杀）。断开之后 `get()` 以 `stoppedMessage` 失败，不再启动，手上连着的也不交出；启动途中断开的，启动失败时报停用、不报成启动失败，启动完成的随即关掉、不交出。
- 换代：`retire(browser)` 换下当前这一代：先调 `onRetire`，再照 `closeChromium` 关它（不等关闭落定），回 `true`；`browser` 不是当前这一代（已被换下的旧一代、它迟到的断开事件）时什么都不做，回 `false`。新的一代开始启动之前同样调 `onRetire`：换下之后才落进表里、仍挂在旧一代上的一并清掉。`current` 是手上的这一代（还没启动、已被换下或在启动时为 `null`）。
- 清理：`dispose()` 在 `signal` 断开之后调，等在途的启动落定，关手上的这一代，等它与换代发起的关闭都落定；不调 `onRetire`。

## 离线渲染

`OfflineRenderer` 供绘图使用。构造时给 `sandbox`：为真时带 Chromium 沙箱启动，启动失败就报错，不回落到不带沙箱；为假时以 `--no-sandbox --disable-setuid-sandbox` 启动。绘图按自己的配置 `sandbox` 传，默认为假。浏览器无法启动时抛 `RenderUnavailableError`（Chromium 本身启动失败时 `cause` 是 `ChromiumLaunchError`；没启动起来就失败时（要启动的可执行文件不在、系统起不来这个文件、建不了用户数据目录）消息写「启动 Chromium 之前出错」，`cause` 是 `ChromiumSetupError`；puppeteer 加载失败时消息写「加载 puppeteer 失败」，puppeteer 的配置用不了时写「puppeteer 的配置用不了」）。可设置浏览器路径、无头模式、并发数、空闲关停时间和步骤超时。

`renderPng` 接收入口 URL、精确的资源映射、视口、截图区域和取消信号，交回 `png`；截图区域按元素或整页量、高过 `maxHeight` 被裁掉一截时，另带 `clippedFrom`，是裁之前的高；内容伸出截图区域右边时另带 `clippedFromWidth`，是内容的宽（文档的滚动宽，自己用 `overflow` 裁掉的不算）。`renderFrames` 同样，宽只在每一帧都伸出时给，取最窄的那一帧。按元素截的，元素比视口宽时限高按同样的面积折低，截出的像素不超过视口宽乘 `maxHeight`。JavaScript 关闭，每次建立独立浏览器上下文；资源映射之外的网络请求被拦截，启动参数再把漏过的连接送往本机死端口。`renderFrames` 用于受控动画采样，没给时长时按探测到的时长录，被 `maxDurationMs` 或 `maxFrames` 截短时结果的 `truncatedFrom` 是截短之前的时长；SMIL 动画写的 `end`、`min`、`max` 与第一个之后的开始时刻，以及接在别的动画的事件后面的（`a.endEvent`），探测时不算，结果的 `inexactCount` 是这样写的有几个。两个方法的结果都带 `requested`：页面要过的网址，每个一次，入口在内，浏览器自己挡掉的本机文件（`file:`）也算，`data:`、`blob:` 不算；与资源映射对照，看得出哪些没取到、哪些没用上。使用结束须调用 `dispose()`；步骤超时会淘汰可能卡住的浏览器实例。浏览器的换代归 `BrowserHolder`：`dispose()`、步骤超时换代、空闲关停与浏览器自己断开都照 `closeChromium` 关浏览器，`dispose()` 等这几处发起的关闭都落定；`dispose()` 时浏览器还在启动的（含浏览器进程退出之后重新启动的），经 `launchChromium` 的 `signal` 强杀正在启动的浏览器、等它的用户数据目录删完才落定，启动完成时已经 `dispose()` 的随即关掉、不交给渲染，在等的渲染都报「离线渲染已停用」。

这是一项渲染能力，不是对任意 HTML 的安全证明。渲染失败不能视为「文件没有内容」。
