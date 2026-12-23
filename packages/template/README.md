# @aalis/template

`npm create aalis` 用的项目模板：有哪些选项、默认答案、由答案算出装哪些插件、生成的全部文件与结尾的「下一步」。

## 用法

不直接安装。[create-aalis](https://www.npmjs.com/package/create-aalis) 每次运行时从 npm 源下载它，读默认导出（类型 `Template`）。

`format` 是这个接口的格式号：已发布的脚手架照旧形状读会出错时才加一。脚手架遇到不认得的格式号就退出，请用户改用 `npm create aalis@latest`。

## 依赖

用 `@aalis/schema-i18n` 提供选项说明的字典，用 `@aalis/util-net-address` 认监听地址是不是本机回环。

## 文档

详见 [docs/guide/scaffolding.md](https://github.com/AalisLabs/Aalis/blob/main/docs/guide/scaffolding.md)。

## 许可

见仓库根目录 LICENSE。
