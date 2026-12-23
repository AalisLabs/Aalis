# Office 文档工具

让 Aalis 做 Word、Excel、PPT 和 PDF：写报告、做表格、排幻灯片，做好直接存到这台电脑上。

它只能从头做新文件，不能打开已有的文件来改。

## 要先准备什么

要有「触及」插件才能工作，用默认模板建的项目已带上。别的平时不用准备。要把 Word、Excel、PPT 转成 PDF 时，另装 LibreOffice。直接做的 PDF 写不了中文，中文 PDF 也要这样来：先做成 Word，再转。

## 怎么用

说清楚要什么文件、存到哪。只说文件名时，存到会话的当前目录。在 WebUI 和终端里建的会话直接能用；QQ 群和私聊里，先在会话设置的「工具分组」里选上「Office 文档工具」。

## 常改的设置

「启用 Word 工具」「启用 Excel 工具」「启用 PPT 工具」「启用 PDF 工具」：用不到的关掉，它要看的工具说明就短一些。

## 要注意

- 存文件看会话的「档位」：存在会话自己的文件夹里一般不问，存到别处先问你。
- 没保存的文档只在内存里，超过 30 分钟没动、重启 Aalis 或改了插件配置就没了。
- 可以按网址下载图片插进 Word 和 PPT。

安装：在 WebUI 的插件市场里搜 `@aalis/plugin-office`，点「安装」。

[完整说明](https://github.com/AalisLabs/Aalis/blob/main/docs/plugins/plugin-office.md)
