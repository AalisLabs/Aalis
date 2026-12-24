// ============================================================
// 工作流定义的载入与写回：激活时扫描内容目录 self:/subagent/workflows/，写入或删除前核对文件归属
// ============================================================

import type { TurnPeople } from '@aalis/api-authority';
import { isStorageNotFound, type PluginDirStorage } from '@aalis/api-storage';
import type { BoundWebui, NoticeHandle } from '@aalis/api-webui';
import type { Logger } from '@aalis/core';
import { TextError, textOf } from '@aalis/schema-i18n';
import { isMap, parse, parseDocument, stringify } from 'yaml';
import { t } from '../texts.js';
import { validName } from '../types.js';
import { validateGraph } from './engine.js';
import { isObject, type WorkflowDef } from './spec.js';

/** 定义所在的目录：内容目录下的 workflows/ */
const DIR = 'workflows';
const YAML_EXT = /\.ya?ml$/i;
const fileOf = (path: string) => path.slice(DIR.length + 1);
/** 新定义写入的文件（相对内容目录） */
export const newFileOf = (id: string) => `${DIR}/${id}.yaml`;
const idFromFile = (file: string) => file.replace(YAML_EXT, '');

const fileNameKey = (name: string) => name.normalize().toLowerCase();

export type LoadedDef = WorkflowDef & { name: string };
export function normalizeDef(raw: unknown, fallbackId?: string): LoadedDef | null {
  if (!isObject(raw)) return null;
  const { id = fallbackId ?? `wf-${crypto.randomUUID()}` } = raw;
  const { enabled = true, vars = {}, trigger, nodes, name = id, description } = raw;
  if (
    typeof id !== 'string' ||
    typeof name !== 'string' ||
    (description !== undefined && typeof description !== 'string') ||
    typeof enabled !== 'boolean' ||
    !isObject(vars) ||
    !isObject(trigger) ||
    typeof trigger.type !== 'string' ||
    !trigger.type ||
    !Array.isArray(nodes) ||
    !nodes.length
  )
    return null;
  // 列表、运行历史与节点参数都要写成 JSON。循环引用无法序列化，非有限数会丢成 null。
  try {
    JSON.stringify(raw, (_, value) => {
      if (typeof value === 'number' && !Number.isFinite(value)) throw new TypeError();
      return value;
    });
  } catch {
    return null;
  }
  return {
    id,
    name,
    description,
    vars,
    trigger: trigger as WorkflowDef['trigger'],
    nodes,
    enabled,
  };
}

/** 定义文件里的定义；不合法的抛出原因 */
function fileDef(raw: unknown, fallbackId: string): LoadedDef {
  const def = normalizeDef(raw, fallbackId);
  if (!def) throw new TextError(t('badDefinition'));
  if (!def.id || /[/\\\0]/.test(def.id)) throw new TextError(t('badFileId', { id: JSON.stringify(def.id) }));
  const err = validateGraph(def);
  if (err) throw new TextError(err);
  return def;
}

/** 定义文件的文本里只换 enabled 的值，注释、排版与别的项一个字不动；没写 enabled 的加在第一个键前面 */
function withEnabled(text: string, enabled: boolean): string {
  const { contents } = parseDocument(text);
  // 不是一份定义的原样交回，由 fileDef 拒
  if (!isMap(contents) || !contents.range) return text;
  const written = contents.get('enabled', true)?.range;
  if (written) return `${text.slice(0, written[0])}${enabled}${text.slice(written[1])}`;
  const [start] = contents.range;
  if (contents.flow) return `${text.slice(0, start + 1)}enabled: ${enabled}, ${text.slice(start + 1)}`;
  const [indent] = / *$/.exec(text.slice(0, start))!;
  return `${text.slice(0, start)}enabled: ${enabled}\n${indent}${text.slice(start)}`;
}

async function sha256(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}

export class WorkflowLoader {
  private storage: PluginDirStorage;
  private logger: Logger;
  private webui: Pick<BoundWebui, 'notify'>;
  private conflicts = new Set<string>();
  private loaded = new Map<string, LoadedDef>();
  /** 定义者（定义的那一轮的人）：不写进定义文件，记在运行历史文件的记录里（见 RunStore），空名单即匿名 */
  private definers = new Map<string, TurnPeople>();
  /** 每个 id 对应的文件（相对内容目录）。无效定义也占用 id，只有载入成功的定义能改写或删除原文件。 */
  private files = new Map<string, string>();
  /** 内存里的那份没写进文件的 id（`persist: false` 定义或覆盖的）：启停只改内存。覆盖了已有文件的，那个文件仍记在 files 里 */
  private memoryOnly = new Set<string>();
  /** 没有载入的文件（相对内容目录）各发一条「需要处理」。目录只在激活时扫描，改好或删掉的重载后随激活撤回；新定义写到这个文件上的当场撤回 */
  private notices = new Map<string, NoticeHandle>();

  constructor(storage: PluginDirStorage, logger: Logger, webui: Pick<BoundWebui, 'notify'>) {
    this.storage = storage;
    this.logger = logger;
    this.webui = webui;
  }

  /** 这个文件没有载入：记日志并发「需要处理」（只记日志用户看不到） */
  private reject(path: string, err: unknown): void {
    this.logger.warn(`加载工作流文件 ${fileOf(path)} 失败: ${err}`);
    this.notices.set(
      path,
      this.webui.notify({
        id: `invalid-workflow:${fileOf(path)}`,
        level: 'action',
        title: t('invalidFileTitle', { uri: this.storage.uri(path) }),
        detail: t('invalidFileDetail', { reason: textOf(err) }),
      }),
    );
  }

  list(): LoadedDef[] {
    return [...this.loaded.values()];
  }

  get(id: string): LoadedDef | undefined {
    return this.loaded.get(id);
  }

  /** 定义者，空名单即匿名 */
  definedBy(id: string): TurnPeople {
    return this.definers.get(id) ?? [];
  }

  /** 内存里的这份定义是不是写进了文件的那一份（载入的、保存时写了文件的） */
  persisted(id: string): boolean {
    return !this.memoryOnly.has(id);
  }

  assertDefinable(id: string) {
    if (this.conflicts.has(id)) throw new TextError(t('duplicateWorkflow', { id }));
    if (this.loaded.has(id)) return;
    const file = this.files.get(id);
    if (file) throw new TextError(t('invalidWorkflowFile', { id, file }));
    // 只有新定义用 id 作文件名。
    if (!validName(id)) throw new TextError(t('badId', { id }));
  }

  /** 已有定义写回原文件，新定义写入相对内容目录的 `<id>.yaml`。 */
  pathOf(id: string): string {
    return this.files.get(id) ?? newFileOf(id);
  }

  /**
   * 扫描存储 → 内存。失败的文件跳过，见 reject。返回扫描是否成功：目录不存在算成功（零定义），列目录失败或文件未能载入时无法认定其余定义已删除。
   * id 不按新定义的字符集拒（它不拼路径），只拒空的与带 `/`、`\`、NUL 的。
   * definerOf 按 id 与文件文本的哈希给出定义者，给不出的（手写的、被改过的）是空名单
   */
  async loadAll(definerOf: (id: string, sha256: string) => TurnPeople): Promise<boolean> {
    let entries: Array<{ name: string; isDirectory: boolean }>;
    try {
      const listed = await this.storage.list(DIR);
      entries = listed.entries.filter(e => !e.isDirectory && YAML_EXT.test(e.name));
    } catch (err) {
      if (isStorageNotFound(err)) return true;
      this.logger.warn(`扫描目录失败: ${err}`);
      return false;
    }
    let complete = true;
    for (const e of entries) {
      const path = `${DIR}/${e.name}`;
      try {
        const text = String(await this.storage.readFile(path, 'utf-8'));
        const raw = parse(text);
        const fallbackId = idFromFile(e.name);
        // 先登记再校验，让冲突判断不依赖扫描顺序。
        const id = isObject(raw) ? (raw.id ?? fallbackId) : undefined;
        if (typeof id === 'string') {
          const first = this.files.get(id);
          if (first || this.conflicts.has(id)) {
            const duplicate = new TextError(t('duplicateWorkflow', { id }));
            this.conflicts.add(id);
            this.removeMemory(id);
            if (first) this.reject(first, duplicate);
            throw duplicate;
          }
          this.files.set(id, path);
        }
        const def = fileDef(raw, fallbackId);
        this.putMemory(def, definerOf(def.id, await sha256(text)), true);
        this.logger.info(`已加载工作流: ${def.id} (${def.nodes.length} 节点, trigger=${def.trigger.type})`);
      } catch (err) {
        complete = false;
        this.reject(path, err);
      }
    }
    return complete;
  }

  /**
   * 写了文件的定义启停：读文件此刻的内容，只换 enabled。交回要写的文本、它的定义与改之前那份文本的摘要；文件不在、读不出、不是合法
   * 定义或换成了别的工作流的抛错。写入另经 saveDef
   */
  async toggled(id: string, enabled: boolean): Promise<{ def: LoadedDef; text: string; sha256: string }> {
    const path = this.pathOf(id);
    const file = fileOf(path);
    let before: string;
    let text: string;
    let def: LoadedDef;
    try {
      before = String(await this.storage.readFile(path, 'utf-8'));
      text = withEnabled(before, enabled);
      def = fileDef(parse(text), idFromFile(file));
    } catch (err) {
      throw new TextError(t('fileUnusable', { file, error: textOf(err) }));
    }
    if (def.id !== id) throw new TextError(t('fileTaken', { file, other: def.id, id }));
    return { def, text, sha256: await sha256(before) };
  }

  /** 写回原文件或新建，text 是要写的文本，不给时按定义写出；返回文件摘要。调用方经 putMemory 登记定义。 */
  async saveDef(def: LoadedDef, signal: AbortSignal, text = stringify(def)): Promise<string> {
    const path = this.pathOf(def.id);
    const digest = await sha256(text);
    await this.checkFile(def.id, path);
    signal.throwIfAborted();
    await this.storage.writeFile(path, text);
    this.files.set(def.id, path);
    this.notices.get(path)?.clear();
    return digest;
  }

  /** 保存、启停和删除都按操作前读到的文件核对归属。已载入的文件损坏时仍可修复或删除。 */
  private async checkFile(id: string, path: string): Promise<void> {
    const file = fileOf(path);
    let text: string;
    try {
      text = String(await this.storage.readFile(path, 'utf-8'));
    } catch (err) {
      if (isStorageNotFound(err)) return;
      throw err;
    }
    let raw: unknown;
    try {
      raw = parse(text);
    } catch {
      /* 新定义撞上无法解析的文件时按目录项判归属 */
    }
    let other = isObject(raw) && typeof raw.id === 'string' ? raw.id : undefined;
    if (this.files.has(id) && other !== id) {
      try {
        fileDef(raw, idFromFile(file));
      } catch {
        return;
      }
    }
    if (other === undefined) {
      const { entries } = await this.storage.list(DIR);
      const key = fileNameKey(file);
      const actual = entries.find(e => e.name === file) ?? entries.find(e => fileNameKey(e.name) === key);
      other = actual ? idFromFile(actual.name) : '?';
    }
    if (other !== id) throw new TextError(t('fileTaken', { file, other, id }));
  }

  /**
   * 从存储与内存删除已载入的定义（别的 id 不该走到这里，见 Workflows.remove）。有文件的定义删的是它自己的文件，删不掉（不是
   * 「不存在」）时抛错、内存不动——否则重启后定义又被载入；只在内存里的定义没有文件，不碰存储
   */
  async removeDef(id: string, signal: AbortSignal): Promise<void> {
    const path = this.files.get(id);
    if (path) {
      await this.checkFile(id, path);
      signal.throwIfAborted();
      try {
        await this.storage.delete(path);
      } catch (err) {
        if (!isStorageNotFound(err)) {
          throw new TextError(t('deleteFileFailed', { file: fileOf(path), error: textOf(err) }));
        }
      }
    }
    this.removeMemory(id);
  }

  private removeMemory(id: string): void {
    this.files.delete(id);
    this.definers.delete(id);
    this.loaded.delete(id);
    this.memoryOnly.delete(id);
  }

  /** 放入内存，定义者换成 definer（载入与定义都经它）；persisted 是这一份写没写进文件 */
  putMemory(def: LoadedDef, definer: TurnPeople, persisted: boolean): void {
    this.loaded.set(def.id, def);
    this.definers.set(def.id, definer);
    if (persisted) this.memoryOnly.delete(def.id);
    else this.memoryOnly.add(def.id);
  }
}
