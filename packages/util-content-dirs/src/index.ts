// ============================================================
// @aalis/util-content-dirs — 本机内容目录的列、读、跟随、删与挪
//
// 插件包里带的、项目里 `.aalis/` 下的内容目录不在任何存储根里，读它们的插件经这里直接碰本机文件：列真实子目录、按真实路径
// 限在根内读、跟着目录的变动重读（监听，另由调用方按快照比对）、限在根内删与挪，以及按工作区列表取各项目里的目录。不经触及判定：
// 调用方只拿它读自己交出或收到的目录，删与挪只给 owner 在管理页上亲手点的那一下；模型的写经存储的本机文件视图交判定。
// ============================================================

export { diskAnswers, onceAtATime } from './disk.js';
export {
  checkExactRelPath,
  checkRelPath,
  isNotFound,
  itemAt,
  listFiles,
  listFolders,
  MAX_YAML_CHARS,
  moveWithin,
  parseYaml,
  projectDirs,
  readWithin,
  removeWithin,
  splitFrontmatter,
} from './files.js';
export * from './follow.js';
