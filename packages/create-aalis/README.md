# create-aalis

Aalis 快速初始化脚手架：交互式选插件，生成独立项目与它的数据目录 `data/`。

## 用法

```bash
npm create aalis@latest my-bot                 # 问对话模型、接入平台与要不要长期语义记忆，不问密钥与地址
npm create aalis@latest my-bot -- --advanced   # 另问模板档、记忆后端、embedding 与向量库
npm create aalis@latest my-bot -- --yes        # 全取默认，不提问
npm create aalis@latest my-bot -- --yes --lang zh-CN,en        # 指定 Aalis 的语言列表，安装界面也按它显示
npm create aalis@latest my-bot -- --yes --channel beta         # 模板与各包装 beta、rc 与正式版里最新的
npm create aalis@latest my-bot -- --yes --webui-host 0.0.0.0   # 服务器与容器：WebUI 监听给的地址，启动时不打开浏览器
```

没给 `--lang` 时，安装界面按系统语言预选中文或英文，其他语言预选英文。交互模式下，脚手架先问安装界面的语言，只有所选插件包含 `@aalis/plugin-i18n` 时才在最后问 Aalis 的语言顺序。`bare` 档没有这个插件。给了 `--lang`、`--yes`、`-y` 或 `--tier` 时，脚手架跳过这两问。

不给 `--channel` 时，模板包与各包都装默认标签（`latest`）上的版本。`--channel` 取 `rc`、`beta` 或 `alpha`：模板包与各包连同 `latest` 另查 `rc`、`beta`、`alpha` 里成熟度不低于它的标签（alpha < beta < rc < 正式版），在这些标签指的版本里取成熟度不低于它、按 semver 最高的那一版，`latest` 指着更不成熟的版本时不取它。写进 `package.json` 时正式版写 `^<版本>`，预发布版写确切的版本号；有一个标签查询失败、或没有够成熟版本的包写 `latest`。取法的细节见 [scaffolding.md](https://github.com/AalisLabs/Aalis/blob/main/docs/guide/scaffolding.md) 的「生成了什么（项目布局）」。

## 提供 / 依赖

有哪些选项、装哪些插件、生成哪些文件都在模板包 `@aalis/template` 里，它随框架发版。脚手架问完项目名后从源上下载它（给了 `--registry` 的用它，没给时 npm 照你自己的配置取），用完即删；取不到或读不进来时写明原因后退出，不生成项目。

生成可运行的独立项目：数据目录 `data/`（主配置 `aalis.config.yaml`，要密钥的插件在这里留空项，填进去的密钥启动时移进同目录的 `secrets.yaml`，原处换成引用）与 `start` 入口，写入 `@aalis/core`、`@aalis/runtime` 及所选插件，随后 `npm install`，失败时写明是哪一类原因、怎么修。本机有 Ollama（认 `OLLAMA_HOST`）时对话模型默认用它。本包是独立的脚手架，运行时用 `@aalis/schema-i18n` 提供终端文字的字典，用 `@aalis/util-dep-spec` 比较依赖版本。

## 文档

详见 [docs/guide/scaffolding.md](https://github.com/AalisLabs/Aalis/blob/main/docs/guide/scaffolding.md)。

## 许可

见仓库根目录 LICENSE。
