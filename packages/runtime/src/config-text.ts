import {
  type CST,
  Document,
  isMap,
  isScalar,
  isSeq,
  type Node,
  Pair,
  parseDocument,
  Scalar,
  stringify,
  YAMLMap,
  YAMLSeq,
} from 'yaml';

// ============================================================
// config-text —— 主配置文件的文本
//
// 值以交来的文档为准；键上方的整行注释按说明生成；上一份文本里只留用户的两样：各映射里键的次序、写在值后面的行尾注释。
// 上一份文本里别的整行注释（文件开头、键上方、段末）都不留：那个位置归说明。
//
// 值不变的论证：映射与序列逐层照文档建节点，叶子交给 yaml 的 createNode，与整份 stringify 走的是同一个建法；不同的只有
// 映射里键的先后（读回来的值与先后无关）与 nullStr（空值写成空，读回来仍是空值）。分段里空的一段写成空值是例外：读回来是
// 空值而不是空映射，只给读入时两者同义的映射用（见 KeyNote.sections）。
//
// 写两遍不变的论证：输出只取决于文档、说明、键序与行尾注释。第二遍从第一遍的文本里取回的键序就是第一遍排定的次序
// （这时每个键都在文件里，不再有要插的键），取回的行尾注释就是第一遍写上去的那些（整行注释不取回），所以两遍相同。
// 两条都由用例的随机比对守着。
// ============================================================

/** 一个键的说明 */
export interface KeyNote {
  key: string;
  /** 键上方的整行注释：已渲染成一种语言，每项一行、不含换行、不带 `#` */
  lines: readonly string[];
  /** 文档里没有这个键时写成注释掉的键：说明之后再加一行 `# <键>:`，去掉 `#` 填上值即生效 */
  commentWhenAbsent?: boolean;
  /**
   * 值这个映射是分段的（各插件的段）：段与段之间空一行；空的一段有注释掉的子键要写时，写成空值、子键缩进写在它下面，
   * 去掉 `#` 就成了映射。读入时空值与空映射同义的映射才能标
   */
  sections?: boolean;
  /** 值是映射时里面各键的说明；先后就是文档里新出现的键参照的次序 */
  children?: readonly KeyNote[];
}

/** 整份文件的说明 */
export interface ConfigNotes {
  /** 文件开头的整行注释，写法同 {@link KeyNote.lines} */
  header: readonly string[];
  /** 顶层各键的说明 */
  keys: readonly KeyNote[];
}

/**
 * 上一份文本里归用户的东西。路径从根起，一段是 `/` 加映射的键（JSON 写法），或 `/` 加序列元素的值（键排过序的 JSON）
 * 再加 `#` 与它在同值元素里的第几个：序列元素按值认，前面的元素删了，注释仍跟着原来那个元素
 */
interface Carried {
  /** 映射的路径 → 它在文件里的键序 */
  order: Map<string, string[]>;
  /** 值的路径 → 它后面的行尾注释（`#` 之后的原文） */
  trailing: Map<string, string>;
}

type Plain = Record<string, unknown>;

function isPlain(value: unknown): value is Plain {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 序列元素的值：映射的键排序后的 JSON，键的先后不同的同一个映射认成同一个元素 */
function identity(value: unknown): string {
  return JSON.stringify(value, (_key, v) =>
    isPlain(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : v,
  );
}

/** 这一串记号里第一个换行之前的注释：与值同在一行的才是行尾注释，换行之后的是整行注释 */
function trailingIn(tokens: readonly CST.Token[] | undefined): string | undefined {
  for (const token of tokens ?? []) {
    if (token.type === 'newline') return undefined;
    if (token.type === 'comment') return token.source.slice(1);
  }
  return undefined;
}

/** 值自己那一行的行尾注释：标量与流式集合在收尾的记号里，块标量在头上；块映射、块序列自己不占一行 */
function ownTrailing(node: unknown): string | undefined {
  const token = (node as { srcToken?: CST.Token } | null)?.srcToken;
  if (!token) return undefined;
  if (token.type === 'block-scalar') return trailingIn(token.props);
  return 'end' in token ? trailingIn(token.end) : undefined;
}

function collect(doc: Document, node: unknown, path: string, out: Carried): void {
  if (isMap(node)) {
    // 读成值时标量键一律成了字符串：写成数字、布尔的也照此认；`1` 与 `"1"` 读成同一个键，只记一次。集合作键的不认
    const keys = new Set<string>();
    for (const pair of node.items) {
      if (!isScalar(pair.key)) continue;
      const key = String(pair.key.value);
      const child = `${path}/${JSON.stringify(key)}`;
      keys.add(key);
      // 键那一行的行尾（值在下面几行，或是空值）先认，没有再认值自己那一行的
      const own = trailingIn((pair as { srcToken?: CST.CollectionItem }).srcToken?.sep) ?? ownTrailing(pair.value);
      if (own !== undefined) out.trailing.set(child, own);
      collect(doc, pair.value, child, out);
    }
    out.order.set(path, [...keys]);
  } else if (isSeq(node)) {
    const values = node.toJS(doc) as unknown[];
    const seen = new Map<string, number>();
    for (const [index, item] of node.items.entries()) {
      const id = identity(values[index]);
      const nth = seen.get(id) ?? 0;
      seen.set(id, nth + 1);
      const child = `${path}/${id}#${nth}`;
      const own = ownTrailing(item);
      if (own !== undefined) out.trailing.set(child, own);
      collect(doc, item, child, out);
    }
  }
}

/** 上一份文本解析不了（它是盘上的原文，可能被手改坏）时当作没有上一份 */
function carry(previous: string | null): Carried {
  const carried: Carried = { order: new Map(), trailing: new Map() };
  if (previous === null) return carried;
  // logLevel 设为 error：警告不经 process.emitWarning 连同原文打到 stderr（原文可能含密钥）
  const doc = parseDocument(previous, { keepSourceTokens: true, logLevel: 'error' });
  if (doc.errors.length === 0) collect(doc, doc.contents, '', carried);
  return carried;
}

/** 整行注释的文本：yaml 给每一行前面加 `#`，这里补上 `#` 后的那个空格；空串那一项写出来是一个空行。一行都没有时是空串，yaml 当作没有注释 */
function commentText(lines: readonly string[]): string {
  return lines.map(line => (line === '' ? '' : ` ${line}`)).join('\n');
}

/**
 * 映射里键的先后：文件里已有的保持文件里的次序；没有的，有说明的按说明的次序逐个插在它前面最近的那个已有键之后
 * （前面没有已有的键就放最前），没有说明的按文档里的次序排在最后
 */
function orderKeys(
  keys: readonly string[],
  inFile: readonly string[] | undefined,
  noteIndex: ReadonlyMap<string, number>,
): string[] {
  const present = new Set(keys);
  const ordered = (inFile ?? []).filter(key => present.has(key));
  const placed = new Set(ordered);
  const fresh = new Set(keys.filter(key => !placed.has(key)));
  // noteIndex 是按说明的次序建的，照它的次序走
  for (const [key, mine] of noteIndex) {
    if (!fresh.delete(key)) continue;
    let after = -1;
    let nearest = -1;
    for (const [at, other] of ordered.entries()) {
      const theirs = noteIndex.get(other);
      if (theirs !== undefined && theirs < mine && theirs > nearest) {
        nearest = theirs;
        after = at;
      }
    }
    ordered.splice(after + 1, 0, key);
  }
  return [...ordered, ...fresh];
}

/**
 * 主配置文件的文本。`value` 是要写的文档（纯数据：映射、序列、标量）；`previous` 是盘上现在的那一份文本，没有时为 null；
 * `notes` 是各键的说明
 */
export function renderConfigText(value: Plain, previous: string | null, notes: ConfigNotes): string {
  const carried = carry(previous);
  const doc = new Document(null);

  /** 把行尾注释挂到它原来的位置：非空的标量与空集合挂在值后面，空值与非空集合挂在键那一行（序列元素没有键那一行，不挂） */
  function attach(node: Node, key: Scalar | undefined, path: string): void {
    const own = carried.trailing.get(path);
    if (own === undefined) return;
    if (isScalar(node) ? node.value !== null : (node as YAMLMap | YAMLSeq).items.length === 0) {
      // 空集合显式写成流式：块式的空集合后面挂注释，yaml 会把 `[]` 折到下一行
      if (!isScalar(node)) (node as YAMLMap | YAMLSeq).flow = true;
      node.comment = own;
    } else if (key) key.comment = own;
  }

  function valueNode(item: unknown, note: KeyNote | undefined, section: boolean, path: string): Node {
    if (isPlain(item)) {
      const map = mapNode(item, note?.children ?? [], note?.sections === true, note?.sections === true, path);
      if (map.items.length > 0) return map;
      // 空映射：只有分段里的一段把注释掉的子键写在空值下面，别处的空映射照写成 {}（在 {} 下面去掉 # 不成映射）
      const absent = map.comment;
      map.comment = undefined;
      if (!section || !absent) return map;
      // 挂在空值的上方而不是后面：挂在后面时，只有一行的注释会被 yaml 接到键那一行的行尾
      const empty = new Scalar(null);
      empty.commentBefore = absent;
      return empty;
    }
    if (Array.isArray(item)) {
      const seq = new YAMLSeq(doc.schema);
      const seen = new Map<string, number>();
      for (const element of item) {
        const id = identity(element);
        const nth = seen.get(id) ?? 0;
        seen.set(id, nth + 1);
        const child = `${path}/${id}#${nth}`;
        const node = valueNode(element, undefined, false, child);
        attach(node, undefined, child);
        seq.items.push(node);
      }
      return seq;
    }
    return doc.createNode(item) as Node;
  }

  /** `spaced`：键与键之间空一行；`sections`：子键各是一段（见 KeyNote.sections） */
  function mapNode(
    record: Plain,
    keyNotes: readonly KeyNote[],
    spaced: boolean,
    sections: boolean,
    path: string,
  ): YAMLMap {
    const map = new YAMLMap(doc.schema);
    const noteIndex = new Map(keyNotes.map((note, index) => [note.key, index]));
    // 值是 undefined 的键不写，与整份 stringify 同一规则
    const keys = orderKeys(
      Object.keys(record).filter(key => record[key] !== undefined),
      carried.order.get(path),
      noteIndex,
    );
    // 注释掉的键：挂在说明次序里下一个已有的键上方，后面没有已有的键就留到段末
    const present = new Set(keys);
    const above = new Map<string, string[][]>();
    let pending: string[][] = [];
    for (const note of keyNotes) {
      if (present.has(note.key)) {
        above.set(note.key, pending);
        pending = [];
      } else if (note.commentWhenAbsent) {
        pending.push([...note.lines, `${stringify(note.key).trimEnd()}:`]);
      }
    }
    // 键之间空一行的映射里，注释掉的键同样自成一段（留到段末的那几个，前面也空一行）
    const join = (blocks: readonly (readonly string[])[]): string =>
      commentText(blocks.flatMap((block, i) => (spaced && i > 0 ? ['', ...block] : block)));
    for (const [index, key] of keys.entries()) {
      const note = keyNotes[noteIndex.get(key) ?? -1];
      const child = `${path}/${JSON.stringify(key)}`;
      const keyNode = doc.createNode(key) as Scalar;
      // 自己的说明排在最后一段，一行都没有也占一段：键之间空一行的映射里，上面注释掉的键与这个键之间照样空一行
      keyNode.commentBefore = join([...(above.get(key) ?? []), note?.lines ?? []]);
      if (spaced && index > 0) keyNode.spaceBefore = true;
      const node = valueNode(record[key], note, sections, child);
      attach(node, keyNode, child);
      map.items.push(new Pair(keyNode, node));
    }
    map.comment = join(spaced ? [[], ...pending] : pending);
    return map;
  }

  doc.contents = mapNode(value, notes.keys, true, false, '');
  doc.commentBefore = commentText(notes.header);
  return doc.toString({ lineWidth: 0, nullStr: '' });
}
