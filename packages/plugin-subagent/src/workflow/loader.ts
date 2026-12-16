// ============================================================
// 编排定义的载入与写回：内容目录 self:/subagent/workflows/*.yaml（位置固定），只在激活时读
// ============================================================

import type { TurnPeople } from '@aalis/api-authority';
import { isStorageNotFound, type PluginDirStorage } from '@aalis/api-storage';
import type { Logger } from '@aalis/core';
import { TextError, textOf, toSource } from '@aalis/schema-i18n';
import { parse, stringify } from 'yaml';
import { t } from '../texts.js';
import { validName } from '../types.js';
import { validateGraph } from './engine.js';
import { isObject, type WorkflowDef } from './spec.js';

/** 定义所在的目录：内容目录下的 workflows/ */
const DIR = 'workflows';

export const fileNameKey = (name: string) => name.normalize().toLowerCase();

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

async function sha256(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}

export class WorkflowLoader {
  private storage: PluginDirStorage;
  private logger: Logger;
  private conflicts = new Set<string>();
  private loaded = new Map<string, LoadedDef>();
  /** 定义者（定义的那一轮的人）：不写进定义文件，记在运行历史文件的记录里（见 RunStore），空名单即匿名 */
  private definers = new Map<string, TurnPeople>();
  /** 每个 id 对应的文件（相对内容目录）。无效定义也占用 id，只有载入成功的定义能改写或删除原文件。 */
  private files = new Map<string, string>();

  constructor(storage: PluginDirStorage, logger: Logger) {
    this.storage = storage;
    this.logger = logger;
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
    return this.files.get(id) ?? `${DIR}/${id}.yaml`;
  }

  /**
   * 扫描存储 → 内存。失败的文件记 warn 跳过。返回扫描是否成功：目录不存在算成功（零定义），列目录失败或文件未能载入时无法认定其余定义已删除。
   * id 不按新定义的字符集拒（它不拼路径），只拒空的与带 `/`、`\`、NUL 的。
   * definerOf 按 id 与文件文本的哈希给出定义者，给不出的（手写的、被改过的）是空名单
   */
  async loadAll(definerOf: (id: string, sha256: string) => TurnPeople): Promise<boolean> {
    let entries: Array<{ name: string; isDirectory: boolean }>;
    try {
      const listed = await this.storage.list(DIR);
      entries = listed.entries.filter(e => !e.isDirectory && /\.(ya?ml)$/i.test(e.name));
    } catch (err) {
      if (isStorageNotFound(err)) return true;
      this.logger.warn(`扫描目录失败: ${err}`);
      return false;
    }
    let complete = true;
    for (const e of entries) {
      try {
        const path = `${DIR}/${e.name}`;
        const text = String(await this.storage.readFile(path, 'utf-8'));
        const raw = parse(text);
        const fallbackId = e.name.replace(/\.(yaml|yml)$/i, '');
        // 先登记再校验，让冲突判断不依赖扫描顺序。
        const id = isObject(raw) ? (raw.id ?? fallbackId) : undefined;
        if (typeof id === 'string') {
          if (this.files.has(id) || this.conflicts.has(id)) {
            this.conflicts.add(id);
            this.removeMemory(id);
            this.logger.warn(`多个文件声明同一编排，不载入：${id}`);
            complete = false;
            continue;
          }
          this.files.set(id, path);
        }
        const def = normalizeDef(raw, fallbackId);
        if (!def) {
          this.logger.warn(`workflow 文件格式不合法: ${e.name}`);
          complete = false;
          continue;
        }
        if (!def.id || /[/\\\0]/.test(def.id)) {
          this.logger.warn(`workflow 文件 ${e.name} 的 id 为空或带 /、\\、NUL，不载入: ${JSON.stringify(def.id)}`);
          complete = false;
          continue;
        }
        const err = validateGraph(def);
        if (err) {
          this.logger.warn(`workflow "${def.id}" 校验失败: ${toSource(err)}`);
          complete = false;
          continue;
        }
        this.putMemory(def, definerOf(def.id, await sha256(text)));
        this.logger.info(`已加载 workflow: ${def.id} (${def.nodes.length} 节点, trigger=${def.trigger.type})`);
      } catch (err) {
        complete = false;
        this.logger.warn(`加载 workflow 文件 ${e.name} 失败: ${err}`);
      }
    }
    return complete;
  }

  /**
   * 保存定义到存储，返回写进文件的文本的哈希；放进内存另经 putMemory。有文件的定义写回它自己的文件；新定义按 `<id>.yaml` 起名，
   * 这个文件已经存在、存的是另一个 id 的定义时（另一条定义的文件名恰好是它，或卷不分大小写与字形、另一个 id 的文件被它命中）
   * 报错、不写
   */
  async saveDef(def: LoadedDef, signal: AbortSignal): Promise<string> {
    const path = this.files.get(def.id) ?? (await this.newFile(def.id));
    const text = stringify(def);
    const digest = await sha256(text);
    signal.throwIfAborted();
    await this.storage.writeFile(path, text);
    this.files.set(def.id, path);
    return digest;
  }

  /** 新定义的文件：`<id>.yaml`，已经存在的按实际读到的文件判归属 */
  private async newFile(id: string): Promise<string> {
    const file = `${id}.yaml`;
    const path = `${DIR}/${file}`;
    let text: string;
    try {
      text = String(await this.storage.readFile(path, 'utf-8'));
    } catch (err) {
      if (isStorageNotFound(err)) return path;
      throw err;
    }
    let raw: unknown;
    try {
      raw = parse(text);
    } catch {
      /* 不能解析的文件按目录项判归属 */
    }
    let other = isObject(raw) && typeof raw.id === 'string' ? raw.id : undefined;
    if (other === undefined) {
      const { entries } = await this.storage.list(DIR);
      const key = fileNameKey(file);
      const actual = entries.find(e => e.name === file) ?? entries.find(e => fileNameKey(e.name) === key);
      other = actual?.name.replace(/\.yaml$/i, '') ?? '?';
    }
    if (other !== id) throw new TextError(t('fileTaken', { file, other, id }));
    return path;
  }

  /**
   * 从存储与内存删除已载入的定义（别的 id 不该走到这里，见 removeWorkflow）。有文件的定义删的是它自己的文件，删不掉（不是
   * 「不存在」）时抛错、内存不动——否则重启后定义又被载入；只在内存里的定义没有文件，不碰存储
   */
  async removeDef(id: string): Promise<void> {
    const path = this.files.get(id);
    if (path) {
      try {
        await this.storage.delete(path);
      } catch (err) {
        if (!isStorageNotFound(err)) {
          throw new TextError(
            t('deleteFileFailed', { file: path.slice(path.lastIndexOf('/') + 1), error: textOf(err) }),
          );
        }
      }
    }
    this.removeMemory(id);
  }

  private removeMemory(id: string): void {
    this.files.delete(id);
    this.definers.delete(id);
    this.loaded.delete(id);
  }

  /** 放入内存，定义者换成 definer（载入与定义都经它） */
  putMemory(def: LoadedDef, definer: TurnPeople): void {
    this.loaded.set(def.id, def);
    this.definers.set(def.id, definer);
  }
}
