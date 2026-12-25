# 用 Docker 运行

> 不想在机器上装 Node，或要把 Aalis 放在服务器上长期运行时用。要自己写插件、改代码的，照[脚手架上手指南](./scaffolding.md)直接装更方便。

## 启动

机器上要有 Docker 和 Docker Compose（Docker Desktop 两样都带）。找一个空目录，取两个配置文件，然后启动（在 Windows 的 PowerShell 里把 `curl` 写成 `curl.exe`）：

```bash
curl -fLO https://aalis.acenyan.com/docker/compose.yaml
curl -fLO https://aalis.acenyan.com/docker/seccomp.json
docker compose up -d
docker compose logs -f
```

镜像里只有 Node 和几样系统工具。第一次启动时，容器用 `npm create aalis` 建一个项目，再从 npm 下载依赖，要等一会儿；日志里出现「登录口令已写入」就是启动好了，按 `Ctrl+C` 退出看日志，Aalis 不会停。装到一半断了网或被停下的，再次启动时重新装。

取登录链接，在这台机器的浏览器里打开：

```bash
docker compose exec aalis cat data/state/webui/access.txt
```

然后照首页的「开始使用」填对话模型的 key，或装另一个对话模型插件，见[第一次运行](./first-run.md)。想在终端里聊天，运行 `docker compose exec aalis npx aalis`。

镜像里没有浏览器，也没有浏览器要的系统库和字体，所以用到浏览器的插件（[浏览器工具](../plugins/plugin-tool-browser.md)、[绘图](../plugins/plugin-draw.md)）在容器里用不了：装得上，用的时候报「浏览器启动失败」或「离线渲染不可用」。要用它们，把 Aalis 直接装在机器上。

## 改 compose.yaml

改完运行 `docker compose up -d` 生效。

| 项 | 说明 |
|---|---|
| `TZ` | 时区，缺省是 `Asia/Shanghai`。定时任务按它算；不写这一项时容器用 UTC |
| `AALIS_CREATE_ARGS` | 建项目时给脚手架的参数，按空格分开，写法见[脚手架的参数](./scaffolding.md)。只在第一次启动时用，项目建好之后改它没有作用 |
| `NPM_CONFIG_REGISTRY` | 要用 npm 镜像源时加上，值是镜像源的地址 |
| `ports` | 只给这台机器访问。左边是这台机器上的端口，被占用时改它，登录链接里的 3000 也要换成改后的。要让别的机器打开，去掉 `127.0.0.1:`；先读[登录身份与权限](../plugins/plugin-webui-server.md#登录身份与权限)：拿到登录口令的人等同 owner |

用这台机器上的 Ollama：把插件的 `baseUrl` 写成 `http://host.docker.internal:11434`。容器里的 `localhost` 是容器自己，连不到外面。Linux 上 Ollama 默认只听本机回环，还要让它监听容器连得到的地址（设 `OLLAMA_HOST`）。

让她处理机器上的文件夹：在 `volumes` 下加一行 `- /机器上的目录:/容器里的目录`，再在会话里用 `/dir add /容器里的目录` 加为附加目录。容器里的 Aalis 以 uid 1000 的普通用户运行，这个用户要有那个目录的读写权限。

## 容器与命令沙箱各管什么

容器管的是整个 Aalis 碰得到这台机器的哪些文件：只有它自己的卷和你挂进去的文件夹。容器不给任何特权（`cap_drop: [ALL]`），里面的程序以 uid 1000 的普通用户运行。

网络它不拦：容器里跑的命令能上外网、连局域网，也能经 `host.docker.internal` 连这台机器上监听着的服务。没有登录的数据库、管理界面都在内，批命令时一并考虑。

容器里面的东西，它不替你分开：她跑的命令与 Aalis 是同一个用户，容器分不出「Aalis 自己要读密钥」和「她跑的命令不该读密钥」。这由 Aalis 的[命令沙箱](../plugins/plugin-sandbox-os.md)管：会话的档位是只读、隔离或工作区时，她跑的命令读不到密钥和 `.env`，写不出工作区，连不上这台机器与局域网里的服务，只读、隔离两档缺省连公网也不行；设成全机的不经沙箱。

命令沙箱在 Linux 上靠 bubblewrap，它要建自己的命名空间、在里面挂载，Docker 的缺省设置不许。`compose.yaml` 里有三行为它放开：

- `seccomp=./seccomp.json`：在 Docker 缺省的系统调用清单（取自 moby 项目，Apache-2.0）上，另外放行建命名空间与挂载要用的几个。
- `systempaths=unconfined`：不再遮住 `/proc` 与 `/sys` 下的几处，否则沙箱里挂不上新的 `/proc`。
- `apparmor=unconfined`：宿主开着 AppArmor 的（Ubuntu、Debian 这类），不套 Docker 缺省的那一份，它禁止一切挂载。没有 AppArmor 的机器上这一行不起作用。

代价是容器里的程序碰得到的内核功能多了一些。容器没有任何特权、不以 root 运行，这几个调用只能在它自己新建的命名空间里起作用，`/proc`、`/sys` 里要特权的仍读写不了。

日志里有「沙箱不能用」的，是这台机器还不许建命名空间，之后只读、隔离、工作区三档里她跑的每条命令都要你批准，批之前看清楚它做什么。Ubuntu 24.04 的宿主缺省就不许（26.04 的许），照[Linux 上装好](../plugins/plugin-sandbox-os.md#linux-上装好)的第 2 步在宿主上加一条放行，再运行 `docker compose restart`；有的 NAS 或托管平台不让改这三项，去掉它们 Aalis 照样能用。

不要用 `privileged: true`，那等于把整台机器交给容器。

## 停止、更新与备份

| 要做的事 | 做法 |
|---|---|
| 停止、再启动 | `docker compose stop`、`docker compose start`。机器重启后 Docker 会自动把它启动起来，手动停下的除外 |
| 在聊天里停掉 | 发 `/shutdown`：Aalis 停下，容器留着不退。再启动用 `docker compose restart`；机器重启后它也会跟着启动 |
| 更新 Aalis 与插件 | 在 WebUI 的插件市场里更新。换镜像不会更新它们 |
| 更新 Node 与系统工具 | `docker compose pull`，再 `docker compose up -d`。卷里的项目与数据不动 |
| 删除 | `docker compose down` 只删容器，卷留着。加 `-v` 会连同全部数据一起删掉，找不回来 |

更新核心包之后起不来时，容器里不会自动装回旧版，要手动装：

```bash
docker compose stop
docker compose run --rm --entrypoint npm aalis install 包名@旧版本
docker compose start
```

项目与数据都在卷 `aalis` 里。备份和恢复都要在停着时做；在 Windows 上，下面两段都在命令提示符里运行，不要用 PowerShell：它的 `>` 会写坏备份，`<` 它不认。

备份是把卷里的东西打成一个包，里面有密钥和登录口令，收好：

```bash
docker compose stop
docker compose run --rm -T --entrypoint tar aalis -cz --exclude=./node_modules . > aalis-backup.tgz
docker compose start
```

恢复到另一台机器：取好那两个配置文件与备份，先不要启动，运行下面这一条，它解开备份、成功了再启动。插件照备份里的 `package.json` 重新下载。那台机器上已经启动过的，先用 `docker compose down -v` 清掉，那里原有的数据会一起删掉。

```bash
docker compose run --rm -T --entrypoint tar aalis -xz < aalis-backup.tgz && docker compose up -d
```
