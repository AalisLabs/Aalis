# api-publish — 作品发布契约

**包名**: `@aalis/api-publish`  
**源码**: `packages/api-publish/src/index.ts`  
**实现**: `@aalis/plugin-publish-cloudflare`（Cloudflare Pages 目的地）；使用方 `@aalis/plugin-publish-review`

## 概述

作品是一个文件夹里的静态网页：网页、样式、脚本与图片，根上有 `index.html`。发布方核对文件与目的地的授权后交给作品站，作品站把这些字节原样发到网上。本包定义作品站服务 `worksSite`（服务名 `works-site`）、目的地的挑选与列举、能发的文件类型、作品名的写法与一件作品的上限，发布方与作品站按同一份判，不含实现。

## 服务

```typescript
interface WorksSite {
  readonly management?: WorksManagement;
  pathProblem?(path: string): string | undefined;
  urlOf(name: string, signal?: AbortSignal): Promise<string>;
  deploy(name: string, files: readonly SiteFile[], signal?: AbortSignal): Promise<string>;
}
```

- `urlOf`：作品发出去之后的网址；这个名字发不了时抛错，消息交给模型。
- `deploy`：把文件作为作品发出去，换掉这个名字原有的内容，交回网址。只实现这两项的目的地无法核对远端是否已有同名作品。
- `pathProblem`：这个目的地在共用规则之外另不收的路径，不收时交回原因；没有另外限制的不写。发布方经 `sitePathProblem(path, site)` 与共用规则一起判，交给 `deploy` 与 `publish` 的文件都过了这一关。
- `management`：管理已部署的作品。查询以远端为准，写入前核对调用方看到的版本：
  - `identity`：远端站点的非密钥标识。改指到别的站点时变，只改显示名称时不变。
  - `list`、`get`：在线的作品（`PublishedWork`：`name`、`url`、`version` 与可选的 `updatedAt`）。
  - `publish(name, files, expectedVersion)`：`expectedVersion` 为 `null` 时只许新建；成功时交回 `{ url, version }`：作品的稳定入口（更新后网址不变）与这次写入的版本，这次写入在线时 `list`、`get` 报的就是它。
  - `unpublish(name, expectedVersion)`：删掉作品在目的地上的全部内容，网址随之打不开；作品已不在时直接返回。没删完时抛错，可以再调一次接着删。

## 目的地

可以有多个提供者，每个是一个目的地，按登记 ID 认。

- `selectDestination(entries, preferred, id?)`：给了 ID 时取那一个；没给时只有一个就取它，有几个时取插件或全局服务偏好明确选定的那一个，只有优先级排序时报错、要求指定。ID 不存在或重复时报错。`preferred` 是调用方读到的两格偏好（`services.preferred(worksSite, { for })` 与 `services.preferred(worksSite)`，没设的那一格是 `undefined`）：选中的那一家是其中之一才算明确选定。
- `listDestinations(entries, preferred)`：每个目的地的 ID、显示名称（登记时的 `label`，没有时用 ID）、是不是当前偏好、能不能管理，能管理的带站点身份。
- `destinationLabel(entry)`：目的地给人看的名称，登记时的 `label`（文字对象取原文），没有时用 ID；`listDestinations` 的名称也是它。

## 文件与名字

- `WORK_NAME`：作品名，小写字母、数字与连字符，1 到 28 个字符，首尾不是连字符。作品站拿它当网址的一段。
- `LIMITS`：一件作品最多 200 个文件、合计 25 MiB。
- `contentTypeOf(path)`：能发的类型（html、htm、css、js、mjs、png、jpg、jpeg、gif、webp、avif、svg、ico）的内容类型，别的为 `undefined`。`STATIC_EXTENSIONS` 是这些扩展名。
- `sitePathProblem(path, site?)`：路径不能发的原因。路径段只能有字母、数字、点、下划线与连字符，不能是 `.` 或 `..`；类型要能发；给了目的地时再按它的 `pathProblem` 判。
