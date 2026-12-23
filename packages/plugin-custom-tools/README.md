# 用户工具

把你常用的命令或脚本做成 Aalis 的工具，它用到时直接调用，不用每次重新想命令。也能让它替你写。

## 怎么用

**让它写**：比如说「把这条命令做成一个工具」。QQ 群和私聊里，先在会话设置的「工具分组」里选上「工具编写」；用这些工具要选上「用户工具」。

**自己写**：在数据目录的 `self/custom-tools/` 下建一个文件夹，放一个 `tool.yaml`，要用的脚本放在旁边：

```yaml
name: word_count
description: 数一段文字的字数
parameters:
  type: object
  properties:
    text: { type: string, description: 要数的文字 }
  required: [text]
command: printf %s "$ARG_text" | wc -m
```

命令从 `ARG_参数名` 取参数。写错的会列在「需要处理」里。

放在项目的 `.aalis/tools` 里的，只在这个项目里用；要在别处也用，在设置的「工具」里点「提升到全局」。

## 要注意

- 这些工具就是在本机跑命令，规则和「系统工具」一样：能碰哪里看会话的「档位」，范围内的不问你。在群里选上「用户工具」之后，群里谁都能让它跑这些命令。只有 macOS 有沙箱，别的系统上除了「全机」档，每次都要你（owner）批准。
- 让它写、改、删工具也一样，除了「全机」档，每次都要你批准。
- 不要把密钥写进 `tool.yaml`，它查看工具时读得到。
- 删除工具会删掉它的整个文件夹。停用插件后工具用不了，文件还在。
- 要有「触及」插件才能工作，用默认模板建的项目已带上。

安装：在 WebUI 的插件市场里搜 `@aalis/plugin-custom-tools`，点「安装」。用默认模板建的项目已经带上了。

[完整说明](https://github.com/AalisLabs/Aalis/blob/main/docs/plugins/plugin-custom-tools.md)
