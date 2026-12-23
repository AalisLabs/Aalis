import 'katex/dist/katex.min.css';
import { Component, memo, type ReactNode } from 'react';
import ReactMarkdown, { type Components, type ExtraProps, type Options, type UrlTransform } from 'react-markdown';
import rehypeHighlight from 'rehype-highlight';
import rehypeKatex from 'rehype-katex';
import remarkBreaks from 'remark-breaks';
import remarkGfm from 'remark-gfm';
import { CopyButton, canCopy } from '../components/CopyButton';
import { Picture } from '../components/Picture';
import { tr } from '../language';
import { isWebUrl, mediaUrl } from '../media';
import { mathAndTables } from './latex';
import { Mermaid, Streaming } from './Mermaid';
import './Markdown.css';

// 模型、插件与房间成员写的文字都不可信：原始 HTML 当文字显示；图片只认媒体地址，外站图片显示成链接、不发请求；
// 链接只许 http、https 与 mailto；公式不信任输入（\href 等不生效）。裸换行照写的换行显示。
// 单个 ~ 不是删除线（常用来写「约」）；公式的写法见 latex.ts。
// plain 只认段落与列表，其余写法在解析时关掉（micromark 的 disable），按原文显示；分隔线的检查也随之关掉，单独一行的
// `- - -` 会成为空的嵌套列表（指令回复不这样写）。
// article 是整篇文档的写法：段内的换行并成一段，原始 HTML 不显示；链接与图片都只认网址，别的（指包里文件的相对地址、媒体地址）只留文字；
// 这样排出来看得到的一样都没有时写一句话

const remarkPlugins = (streaming: boolean, breaks: boolean): Options['remarkPlugins'] => [
  [remarkGfm, { singleTilde: false }],
  ...(breaks ? [remarkBreaks] : []),
  [mathAndTables, { streaming }],
];
const PLAIN_DISABLED = [
  'attention',
  'autolink',
  'blockQuote',
  'characterEscape',
  'characterReference',
  'codeFenced',
  'codeIndented',
  'codeText',
  'definition',
  'hardBreakEscape',
  'headingAtx',
  'htmlFlow',
  'htmlText',
  'labelStartImage',
  'labelStartLink',
  'setextUnderline',
  'thematicBreak',
];
const PLAIN_REMARK_PLUGINS: Options['remarkPlugins'] = [
  function paragraphsAndLists(this: unknown) {
    // remark-parse 从处理器数据的 micromarkExtensions 取解析扩展
    const data = (this as { data(): { micromarkExtensions?: object[] } }).data();
    data.micromarkExtensions = [...(data.micromarkExtensions ?? []), { disable: { null: PLAIN_DISABLED } }];
  },
  remarkBreaks,
];
const REHYPE_PLUGINS: NonNullable<Options['rehypePlugins']> = [
  [rehypeHighlight, { plainText: ['mermaid'] }],
  [
    rehypeKatex,
    { strict: 'ignore', throwOnError: false, errorColor: 'inherit', output: 'htmlAndMathml', trust: false },
  ],
];

type Element = NonNullable<ExtraProps['node']>;
type ElementContent = Element['children'][number];

const isLink = (url: string) => /^(https?|mailto):/i.test(url);
const urlTransform: UrlTransform = (url, key) => (key !== 'href' || isLink(url) ? url : '');
const articleUrlTransform: UrlTransform = url => (isLink(url) ? url : '');

const headingsIn = (node: Pick<Element, 'children'>): Element[] =>
  node.children.flatMap(child =>
    child.type !== 'element' ? [] : /^h[1-6]$/.test(child.tagName) ? [child] : headingsIn(child),
  );

/** 整篇文档的标题：开头的一级标题去掉（外面已经有标题），其余最高的一级挪到 top 级，往下依次 */
const articleHeadings = (top: number) => (tree: Pick<Element, 'children'>) => {
  const start = tree.children.findIndex(node => node.type === 'element');
  if ((tree.children[start] as Element | undefined)?.tagName === 'h1') tree.children.splice(start, 1);
  const headings = headingsIn(tree);
  const levels = headings.map(heading => Number(heading.tagName[1]));
  const shift = top - Math.min(...levels);
  for (const [i, heading] of headings.entries()) heading.tagName = `h${Math.min(6, levels[i] + shift)}`;
};

/** 不当图片显示的图片写成什么字：替代文字；没写、只有空白的，外站图片写网址，别的没有字 */
const imageText = (src: string, alt = '') => alt.trim() || (isWebUrl(src) ? src : '');

/** 排出来看不看得到：字（代码、图、公式、表格里的都是），与图片写成的字；原始 HTML 与分隔线都不算 */
const isVisible = (node: ElementContent): boolean => {
  if (node.type === 'text') return node.value.trim() !== '';
  if (node.type !== 'element') return false;
  const { src, alt } = node.properties;
  return node.tagName === 'img' ? imageText(String(src), String(alt)) !== '' : node.children.some(isVisible);
};

/** 看得到的一样都没有的整篇文档换成一句话 */
const blankArticle = () => (tree: Pick<Element, 'children'>) => {
  if (tree.children.some(isVisible)) return;
  const text = { type: 'text' as const, value: tr('readmeBlank') };
  tree.children = [{ type: 'element', tagName: 'p', properties: { className: 'page-empty' }, children: [text] }];
};

/** 看得见的文字：公式另有给读屏的一份（katex-mathml，带着源码），不算 */
function textOf(node: ElementContent | undefined): string {
  if (!node) return '';
  if (node.type === 'text') return node.value;
  if (node.type !== 'element' || String(node.properties.className).includes('katex-mathml')) return '';
  return node.children.map(textOf).join('');
}

/** 代码块写明的语言：code 元素的 language-* 类名 */
function languageOf(code: ElementContent | undefined): string | undefined {
  if (code?.type !== 'element' || code.tagName !== 'code') return undefined;
  const name = String(code.properties.className ?? '')
    .split(/[\s,]+/)
    .find(token => token.startsWith('language-'));
  return name?.slice('language-'.length);
}

/** 单元格里的长串：连着 21 个以上英文、数字与符号（路径、哈希、网址）。英文词最长也就二十来个字母，金额、写到秒的时刻更短 */
const LONG_RUN = /[!-~]{21}/;
/** 单元格的字数超过它时给一个最小宽度，这时它本来就比那更宽，不会把短的格子撑宽 */
const WIDE = 12;

/** 单元格怎么折行、留多宽（Markdown.css）：里面有没有长串，字多不多 */
function shapeOf(cell: Element | undefined) {
  const text = textOf(cell);
  return { 'data-long': LONG_RUN.test(text) || undefined, 'data-wide': text.length > WIDE || undefined };
}

const COMPONENTS: Components = {
  th: ({ node, ...props }) => <th {...props} {...shapeOf(node)} />,
  td: ({ node, ...props }) => <td {...props} {...shapeOf(node)} />,
  a: ({ href, children }) =>
    href ? (
      <a href={href} {...(isWebUrl(href) ? { target: '_blank', rel: 'noopener noreferrer' } : {})}>
        {children}
      </a>
    ) : (
      <span>{children}</span>
    ),
  img: ({ src, alt }) => {
    const url = typeof src === 'string' ? mediaUrl(src) : undefined;
    if (url) return <Picture src={url} alt={alt ?? ''} />;
    if (typeof src === 'string' && isWebUrl(src)) {
      return (
        <a href={src} target="_blank" rel="noopener noreferrer">
          {imageText(src, alt)}
        </a>
      );
    }
    return <span>{alt}</span>;
  },
  pre: ({ node, children }) => {
    const code = node?.children[0];
    const language = languageOf(code);
    if (language === 'mermaid') return <Mermaid chart={textOf(code).replace(/\n$/, '')} />;
    return (
      <CodeBlock text={textOf(code)} language={language}>
        {children}
      </CodeBlock>
    );
  },
};

/** 代码块：上方一条细的标题行写语言名与复制按钮，不压住代码；两样都没有时没有这一行 */
function CodeBlock({ text, language, children }: { text: string; language?: string; children: ReactNode }) {
  return (
    <div className="markdown-code">
      {(language || canCopy()) && (
        <div className="markdown-code-head">
          {language}
          <CopyButton text={text} label={tr('copyCode')} />
        </div>
      )}
      <pre>{children}</pre>
    </div>
  );
}

interface MarkdownProps {
  text: string;
  /** 这段还在输出 */
  streaming?: boolean;
  /** 只认段落与列表：转述了别人原话的文字（如指令的回复）用它，写法照原文显示 */
  plain?: boolean;
  /** 整篇文档（如包的 README）用它，值是正文里最高一级标题的级数：接在所在那一块的标题下面，读屏能按标题跳 */
  article?: number;
}

interface SourceProps {
  text: string;
  children: ReactNode;
}
interface SourceState {
  /** 出错的是这一次的 children */
  children?: ReactNode;
  failed?: boolean;
}

/** 渲染出错（如嵌套几千层的列表用光调用栈）时照原文显示：没有它，一段出错整个界面都卸掉。文字变了，children 是新的，再试一次 */
class SourceOnError extends Component<SourceProps, SourceState> {
  state: SourceState = {};
  static getDerivedStateFromProps({ children }: SourceProps, state: SourceState): SourceState | null {
    return children === state.children ? null : { children, failed: false };
  }
  static getDerivedStateFromError(): SourceState {
    return { failed: true };
  }
  render() {
    return this.state.failed ? <p className="markdown-source">{this.props.text}</p> : this.props.children;
  }
}

/** 一段 Markdown：字号与行高跟着外面 */
export const Markdown = memo(function Markdown({ text, streaming = false, plain = false, article }: MarkdownProps) {
  const isArticle = article !== undefined;
  return (
    <div className="markdown" data-article={isArticle || undefined}>
      <Streaming.Provider value={streaming}>
        <SourceOnError text={text}>
          <ReactMarkdown
            remarkPlugins={plain ? PLAIN_REMARK_PLUGINS : remarkPlugins(streaming, !isArticle)}
            rehypePlugins={
              plain ? [] : isArticle ? [...REHYPE_PLUGINS, [articleHeadings, article], blankArticle] : REHYPE_PLUGINS
            }
            components={COMPONENTS}
            urlTransform={isArticle ? articleUrlTransform : urlTransform}
            skipHtml={isArticle}
          >
            {text}
          </ReactMarkdown>
        </SourceOnError>
      </Streaming.Provider>
    </div>
  );
});
