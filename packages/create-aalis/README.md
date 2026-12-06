# create-aalis

Aalis 快速初始化脚手架：交互式选插件，生成独立项目与它的数据目录 `data/`。

## 用法

```bash
npm create aalis@latest my-bot                 # 问对话模型、接入平台与要不要长期语义记忆，不问密钥与地址
npm create aalis@latest my-bot -- --advanced   # 另问模板档、记忆后端、embedding 与向量库
npm create aalis@latest my-bot -- --yes        # 全取默认，不提问
npm create aalis@latest my-bot -- --yes --lang zh-CN,en        # 指定 Aalis 的语言列表，安装界面也按它显示
```

终端里的文字按系统语言显示（中文或英文，别的语言按英文）；没给 `--lang` 时第一问选安装界面的语言，最后一问排 Aalis 的语言列表。

`npm create aalis@beta` 建出的项目装各包的 beta 版（没有 beta 版或 beta 版比正式版旧的包装正式版）；`@latest` 只取各包 `latest` 标签的版本。

## 提供 / 依赖

生成可运行的独立项目：数据目录 `data/`（主配置 `aalis.config.yaml`，要密钥的插件在这里留空项，填进去的密钥启动时移进同目录的 `secrets.yaml`，原处换成引用）与 `start` 入口，写入 `@aalis/core`、`@aalis/runtime` 及所选插件，随后 `npm install`，失败时写明是哪一类原因、怎么修。本机有 Ollama（认 `OLLAMA_HOST`）时对话模型默认用它。本包本身不是插件；运行时依赖 `@aalis/schema-i18n`（终端文字的字典）。

## 文档

详见 [docs/guide/scaffolding.md](https://github.com/AalisLabs/Aalis/blob/main/docs/guide/scaffolding.md)。

## 许可

见仓库根目录 LICENSE。
