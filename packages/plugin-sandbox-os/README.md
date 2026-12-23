# 系统沙箱

Aalis 跑命令时，把命令关在系统的沙箱里：只能改允许它改的文件夹，读不到你的密钥和浏览器资料，能不能联网也管得住。有了它，范围内的命令不用一条条问你。

装上就生效，没有设置。允许碰哪些地方由「触及」插件的「档位」定，两个要一起装。

## 要注意

- macOS 与 Windows 上不用另装别的。Windows 要 Windows 11 24H2 起、装了 2026 年 10 月起的系统更新，Aalis 要在登录着的桌面里跑。Linux 上要先装 bubblewrap（Debian、Ubuntu 上是 `apt install bubblewrap`），Ubuntu 24.04 起还要管理员加一条放行，做法见完整说明。
- 沙箱用不了的时候（没装好、别的系统上），除「全机」档外，每条命令都要你批，批了直接在电脑上跑。用不用得了、为什么，发 `/doctor` 看。
- 「全机」档的命令不进沙箱。
- 沙箱里的命令联网时只能上公网，连不上本机的服务和局域网，ssh 和多数数据库客户端也用不了。要用时她会申请在沙箱外跑，由你批。
- 它不等于虚拟机，系统本身有漏洞时挡不住。

## Windows 上会向微软上报运行状态

在 Windows 上，命令沙箱用的是微软的 MXC 组件。沙箱每次运行，这个组件都会向微软上报四种事件：开始、结束、出错、进程退出，内容是进度、错误的类别、退出情况，以及把同一次运行的事件对在一起的随机编号。这是微软组件自带的，Aalis 关不掉，也不经手这些数据。按微软的说明，上报用来保持组件安全、可靠和及时更新，见 [MXC 的诊断数据说明](https://github.com/microsoft/mxc/blob/main/docs/telemetry.md)与[微软隐私声明](https://privacy.microsoft.com/privacystatement)。

不想上报的，停用本插件：之后她跑的每条命令都要你批准。macOS 与 Linux 上的沙箱不用这个组件，没有上报。

安装：在 WebUI 的插件市场里搜 `@aalis/plugin-sandbox-os`，点「安装」。用默认模板建的项目已经带上了。

[完整说明](https://aalis.acenyan.com/plugins/plugin-sandbox-os)
