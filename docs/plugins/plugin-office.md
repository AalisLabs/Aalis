# plugin-office — Office 文档操作

**包名**：`@aalis/plugin-office`  
**源码**：`packages/plugin-office/src/index.ts`

## 概述

Word (docx)、Excel (xlsx)、PowerPoint (pptx) 和 PDF 文档的创建与编辑工具集。支持共享 docId 机制，允许子代理协同操作同一文档。

## 插件声明

```typescript
export default definePlugin({
  name: '@aalis/plugin-office',
  displayName: 'Office 文档工具',
  subsystem: 'tools',
  uses: {
    tools,
    reach,                                       // 保存、读本机图片与 pdf_convert 交判定
    storage,                                     // 本机文件视图
    network,                                     // 取图片网址
    processService: optional(processService),    // pdf_convert 起 LibreOffice
    sandbox: optional(sandbox),                  // pdf_convert 按档位在沙箱里跑
    paths: optional(hostPaths),                  // Word 文档的默认作者
    logger,
    lifecycle,
    config,
  },
  apply(caps) { /* 见源码 */ },
});
```

## 配置

以下各项来自 `packages/plugin-office/src/index.ts` 的 `configSchema`；某类文档的 `enabled` 为 false 时，该类工具不注册。

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `docx` | object | — | Word 文档 |
| `docx.enabled` | boolean | `true` | 启用 Word 工具 |
| `xlsx` | object | — | Excel 工作簿 |
| `xlsx.enabled` | boolean | `true` | 启用 Excel 工具 |
| `pptx` | object | — | PPT 演示文稿 |
| `pptx.enabled` | boolean | `true` | 启用 PPT 工具 |
| `pdf` | object | — | PDF 文档 |
| `pdf.enabled` | boolean | `true` | 启用 PDF 工具 |

## 注册工具

四类全部启用时共注册 35 个工具（Word 11、Excel 9、PowerPoint 10、PDF 5），均归入 `office` 工具组。

文档、工作簿和演示文稿将文字中的竖直制表符和换页符按换行处理，去掉其余 XML 1.0 不允许的字符。段落与幻灯片文本框优先使用非空的富文本数组，数组为空时使用纯文本。

Word 与 PowerPoint 插入图片时，来源为 http(s) 链接的图片先按联网交 [触及](plugin-reach.md) 的判定（会话的联网设置开着的在范围内，关着的要问），没放行不下载；放行了经 [network 服务](../services/network.md)当不可信网址取（按网络出口的出口策略判目标，走本插件实例的出口），限时 15 秒下载、最大 20 MiB，超出与目标被拒时工具返回失败；回合中止时下载随之停下。图片按文件内容认格式（[util-file-signature](../utils/README.md)），不看扩展名与 Content-Type：Word 收 PNG、JPEG、GIF、BMP，PowerPoint 收 PNG、JPEG、GIF，别的格式（如 WebP、SVG、AVIF）与不是图片的内容报错，不产出打不开的文档。插图的本机来源、保存的文件名与 `pdf_convert` 的路径与文件工具同一做法：绝对路径，或相对会话当前目录的路径（新建文档时给的文件名在新建那一刻接当前目录，之后换了当前目录也存到那里）；读图按读、保存按写、`pdf_convert` 读输入、写输出目录和目标文件（连同命令本身与出沙箱的申请）一起交 [触及](plugin-reach.md) 的判定，过了经存储的本机文件视图读写（保存进检查点），结果里的路径是真实路径；本机图片最多读 100 MiB，超了读到上限就停、工具返回失败。这几个工具声明 `touches`（插图的 `doc_add_image`、`ppt_add_image` 是 `local:read` 与 `local:network`，保存是 `local:write`，`pdf_convert` 是 `local:exec`、`local:read`、`local:write` 与 `local:network`），门槛是 owner、要碰的都在范围内（档位许可）时 0 级。创建工具要求 `filename` 为非空白字符串。四个保存工具（`doc_save`、`excel_save`、`ppt_save`、`pdf_save`）可另给 `filename` 指定存到哪（写法同新建文档时的文件名，同样按写交判定），不给时存到新建文档时给的位置。判定没过的保存抛出原因，文档会话留着，可以再存，也可以换个位置存。

### Word (docx)

创建文档，添加标题、段落、列表、表格、图片、分页符、目录，设置页眉页脚与全局默认样式，保存到本机。标题级别与目录的最大标题级别须为 1 到 6 的整数，后者缺省 3。表头与数据行合计至少要有一个单元格。插图只给一边时按原图比例计算另一边，两边都省略时宽 400 像素，高按比例计算。读不出原图尺寸时，缺省宽、高分别取 400、300 像素。紧接着添加的同级列表项（`doc_add_list`）接着编号，中间夹着更深的项也一样，换 `level` 可以拼出多级列表，每深一级往右缩进两个五号字宽；中间隔了上级的项，或段落、标题等别的内容的，另从 1 编号。段落片段的高亮（`runs[].highlight`）只收 Word 的高亮色名（`yellow`、`green`、`darkBlue`、`none` 等，见参数表的枚举），十六进制由执行器按参数表拒绝。`doc_set_header_footer` 只改给了的项（页眉、页脚、对齐、页码），没给的保持先前的设置；去掉页眉或页脚的文字传空串，去掉页码传 `showPageNumber: false`。没给作者时，文档属性的作者写应用的显示名（host-paths 的 `displayName`，宿主不提供时是 `Aalis`）。转 PDF 使用 PDF 类的 `pdf_convert`。

### Excel (xlsx)

创建工作簿，添加工作表，批量写入单元格，合并单元格，设置公式、样式、数据验证、条件格式，保存到本机。

工作表名最多 31 个字符，按 UTF-16 码元计。批量写入时，工具只加粗本次写入的表头单元格，保留其他字体设置。合并区域只有首格能接收值。非首格的 `null` 和空字符串跳过，其他值（含 `0` 和 `false`）会使整批写入失败，错误列出所有冲突格。条件格式的比较值只接受数字和字符串。颜色参数（标签颜色、字体与填充颜色、条件格式的文字颜色与底色）收十六进制的 `RRGGBB` 或带透明度的 `AARRGGBB`，可带 `#`，写出时一律是 8 位的 `AARRGGBB`（六位的补上不透明的 `FF`），别的写法报错、不改工作簿。`excel_set_validation` 按 Excel 的长度上限把关：下拉列表的候选值连同分隔的逗号最多 255 个字符，输入提示最多 255 个字符，出错提示最多 225 个字符，超了报错、写明哪一项超了多少，不设置。不合规的输入一律拦下，没给 `error` 时用 Excel 自带的提示。

逐格处理区域的 `excel_merge_cells`、`excel_set_style`、`excel_set_validation`，区域写成 `A1:D4`（单个格写 `B2`，列字母不分大小写，可带绝对引用的 `$`；两角写反的 `D4:A1` 是同一块区域，多于一个冒号的报错），行列须在 Excel 的上限内（1048576 行、16384 列即 `XFD`），一次最多 100000 格，超出时报错、不改工作簿：设样式、设数据验证的大区域分批处理，合并要一整块合成，超出就合不了。`excel_set_validation` 的区域最多到 `XFC` 列：ExcelJS 保存时要取数据验证区域右边一列，设到最后一列 `XFD` 的工作簿保存不了，这样的区域报错、不改工作簿。`excel_set_formula` 和 `excel_set_conditional_format` 的地址沿用相同写法和行列上限。条件格式只记录区域，不受逐格处理的数量限制。`containsText` 按字面搜索 `~`、`*` 和 `?`。区域样式中的列宽和行高作用于范围内的每一列和每一行。列宽、行高与字号不能为负，给了负数报错、不改工作簿；字号为 0 按没给处理。

往工作簿里写格的五个工具（`excel_set_cells`、`excel_merge_cells`、`excel_set_formula`、`excel_set_style`、`excel_set_validation`）另按打开的工作簿合计的格数把关，挡单次上限挡不住的一次次累积：文档会话是全局的，分在几本里写同样累积，所以按开着的各本合计。每本从 A1 起算，每张表从第 1 行数到最后一行，每行从 A 列数到这一行最后一格，空着的格也算、空行算一格，开着的各本各张表合计最多 1000000 格；写入后超过的报错、不改工作簿，提示先保存一些工作簿，已有的格再写不另算。ExcelJS 保存时就是这样逐行逐格走过去的，空着的也要走：只在 `XFD` 列写几万格，保存也要走遍它们左边的空格。

### PowerPoint (pptx)

创建演示文稿（比例可选 16:9、4:3、宽屏；可选 clean、dark、corporate、minimal、nature、warm 六套预设模板，使用模板时自动注册 title、content、section、end 四个母版，`ppt_list_templates` 列出可用模板），添加幻灯片、文本框、图片、形状、图表、表格（坐标以英寸为单位，自动钳制到幻灯片范围内，表格按含表头的行数和字号估算高度，列数按最长的一行，较短的行补空格子，一列也没有的报错），定义自定义母版（名称不能与已有的母版重复），保存到本机。颜色参数（幻灯片与母版的背景、文字、形状的填充与边线、表头的底色与文字、母版的色块）收十六进制的 `RRGGBB` 或简写的 `RGB`，可带 `#`，写出时一律是六位；颜色名、`rgb()` 等别的写法报错、不改文稿。`ppt_add_slide` 指定的母版须由当前文稿的模板或 `ppt_set_master` 定义，否则整批不添加。`ppt_add_chart` 至少需要一个数据系列，饼图和环形图只能有一个系列。散点图各系列共用一组数值横坐标，其他图表各系列的分类标签须逐项相同。每个系列须有 `name`、`labels` 与 `values`，其中 `values` 非空且与 `labels` 等长。

### PDF

两条路径：

- `pdf_create`、`pdf_add_text`、`pdf_add_page`、`pdf_save` 直接生成简单文本 PDF。页边距不能为负，左右之和须小于页宽，上下之和须小于页高；文字从上边距之下写起，按正文区宽度折行（从左边距或给的 `x` 写到右边距：在空格处断，断处的空格不画，比一行还长的词逐字断），写不进下边距之上时换页；`x` 为负、字号不大于 0、一个字也放不下、一行高过正文区时报错，什么都不画。标准字体 Helvetica 和 Helvetica-Bold 使用 WinAnsi 编码，支持 `café`、`€` 等字符。含中文的文档可用 `pdf_convert` 转换。
- `pdf_convert` 调用 LibreOffice（`soffice --headless --convert-to pdf`）把已保存的 docx/pptx/xlsx 文件转成 PDF，需要可选依赖 `process` 服务，并且系统装有 LibreOffice。它与 `exec` 同一类：经 [sandbox 服务](../services/sandbox.md) 的 `prepareCommand` 按会话的档位在沙箱里或本机跑，声明 `sandboxed`，调用可以在 `_approval` 的 `request` 里申请出沙箱（见 [api-tools](../api/api-tools.md#申请参数)）；LibreOffice 的配置目录放在本会话临时区（`-env:UserInstallation`），沙箱里写得进，也不撞用户自己开着的 LibreOffice。LibreOffice 启动时要在 `/tmp` 或 `/var/tmp` 里建一个 socket，不看 `TMPDIR`，所以在 Linux 的沙箱里转换时另申请写 `/var/tmp`，按档位要批；macOS 的沙箱里批准写 `/var/tmp` 也建不出 socket，不申请，LibreOffice 因此起不来时申请在本机执行。交给 LibreOffice 的是本机文件视图给的真实路径，工作目录是输出目录，输出目录不在时先建出来。目标 PDF 取输入路径的文件名（输入是链接时取链接名），扩展名换为 `.pdf`。转换命令把 PDF 写入本次独用的会话临时目录。工具确认进程正常退出且产物带 PDF 文件头后，才通过本机文件视图写入目标，写入时沿用保存工具的检查点规则；前提不满足或转换失败时结果带 `error`（工具卡与后台任务据此记为失败），进程非零退出时写明退出码与它的错误输出，错误输出为空时写标准输出。转换成功时错误输出不为空的，结果里带 `stderr`：沙箱改了哪些文件的名、没联网都写在那里。临时目录用完就删，删不掉记一条 warn，不改这次的结果。它声明可转后台（让出时限用执行器的默认 30 秒）：大文档转换久，在前台等满让出时限还没结束就由 [plugin-tools](plugin-tools.md#转后台与后台任务) 的执行器转到后台；转换只认执行器给这次调用的中止信号，自己不设超时（隔离档另有触及给的时长上限，见 [sandbox 服务](../services/sandbox.md)），中止时 LibreOffice 按进程组停掉，结果为「PDF 转换已中止」。

## 共享 docId

每个文档通过 `docId` 标识。会话保存在插件内存中：最多 50 个，超出时逐出最久未操作的；超过 30 分钟未操作即失效；开着的会话合计有两个上限：工作簿的格数合计最多 1000000 格（算法见 Excel 一节），Word 与 PowerPoint 插进去的图片合计最多 100 MiB，超了的那次调用报错、不写入，提示先保存一些文档，不逐出别的会话（会丢掉没保存的内容）；会话保存、失效或被逐出后，它占的格与图片不再算进合计；保存先等判定，放行之后才定下内容写进文件，等批准期间加进文档的一并存进去；从这时到写完拒绝同一文档的编辑和重复保存，保存成功后释放；插件卸载或重载时清空。父会话创建文档得到 `docId` 后，可以把它交给子代理继续编辑同一文档；子代理不保存，所有子代理完成后由派发方调用保存工具。

模型在同一步里加几样内容、接着保存、再转成 PDF，与一步一次叫一样：工具服务按叫的先后一次做完再做下一次（见 [api-tools](../api/api-tools.md#同一步里的先后)）。

## 配置校验

各文档类型的 `enabled` 显式无效时在注册工具前报错。
