import type { Network } from '@aalis/api-network';
import type { BoundTools } from '@aalis/api-tools';
import type { MediaFormatName } from '@aalis/util-file-signature';
import PptxGenJS from 'pptxgenjs';
import type { DocSessionManager } from '../session.js';
import {
  type CellValue,
  cellRow,
  checkImageSize,
  documentPath,
  loadImage,
  type OfficeLocal,
  saveLocal,
  saveParameters,
  xmlText,
} from '../utils.js';

/** PPT 能嵌入的图片格式（文件头判定的格式名）；别的嵌进去打不开，报错 */
const PPTX_IMAGE_FORMATS: ReadonlySet<MediaFormatName> = new Set(['PNG', 'JPEG', 'GIF']);

interface PptState {
  pptx: PptxGenJS;
  slides: PptxGenJS.Slide[];
  masterNames: Set<string>;
  /** 幻灯片宽度（英寸） */
  slideW: number;
  /** 幻灯片高度（英寸） */
  slideH: number;
}

const chartTypes = ['bar', 'bar3d', 'line', 'pie', 'doughnut', 'area', 'scatter'] as const;

const shapes = ['rect', 'ellipse', 'roundRect', 'triangle', 'diamond', 'line', 'arrow'] as const;

/** 各 layout 对应的尺寸（英寸） */
const LAYOUT_DIMS: Record<string, [number, number]> = {
  LAYOUT_16x9: [10, 5.625],
  LAYOUT_4x3: [10, 7.5],
  LAYOUT_WIDE: [13.33, 7.5],
};

type Bounds = { x: number; y: number; w: number; h: number };
type TextStyle = Pick<PptxGenJS.TextPropsOptions, 'color' | 'fontSize' | 'bold'>;
type ElementArgs = { docId: string; slideNumber?: number } & Partial<Bounds>;

const textStyle = ({ color, fontSize, bold }: TextStyle) => ({ color, fontSize, bold });

// 库直接拼接母版名和字体名，正文、图表文字和文档属性由库转义。
function xmlAttribute(name: string) {
  return xmlText(name)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

/** 将元素位置和尺寸限制在幻灯片可见区域内 */
function clampBounds(state: PptState, bounds: Partial<Bounds>, defaults: Bounds) {
  let { x: ex = defaults.x, y: ey = defaults.y, w: ew = defaults.w, h: eh = defaults.h } = bounds;

  if (![ex, ey, ew, eh].every(Number.isFinite) || ew < 0 || eh < 0) throw new Error('坐标必须有限，宽高不能为负');
  // 确保宽高不超过幻灯片尺寸
  ew = Math.min(ew, state.slideW);
  eh = Math.min(eh, state.slideH);

  // 确保 x+w 不超出右边界
  if (ex + ew > state.slideW) ex = state.slideW - ew;
  // 确保 y+h 不超出下边界
  if (ey + eh > state.slideH) ey = state.slideH - eh;

  // 确保起点非负
  ex = Math.max(0, ex);
  ey = Math.max(0, ey);

  return { x: ex, y: ey, w: ew, h: eh };
}

// ===== 预设模板系统 =====

interface TemplateColors {
  /** 主色调（用于标题栏、强调元素） */
  primary: string;
  /** 辅助色（用于装饰条、图标背景等） */
  secondary: string;
  /** 主文字色 */
  text: string;
  /** 背景色 */
  background: string;
  /** 写在主色/辅色底上的文字色（母版标题与结束页文字） */
  title: string;
  /** 副标题/浅色文字 */
  subtitle: string;
}

interface PresetTemplate {
  description: string;
  colors: TemplateColors;
  /** 母版定义（传给 defineSlideMaster 的参数数组） */
  masters: Array<{
    title: string;
    background: PptxGenJS.BackgroundProps;
    objects: PptxGenJS.SlideMasterProps['objects'];
  }>;
}

/**
 * 根据颜色主题生成标准母版集（title / content / section / end）
 * 母版使用基于 16:9 页面的固定英寸坐标，不随布局缩放
 */
function buildTemplateMasters(c: TemplateColors): PresetTemplate['masters'] {
  return [
    // 封面页
    {
      title: 'title',
      background: { color: c.primary },
      objects: [
        { rect: { x: 0, y: 4.4, w: 10, h: 1.23, fill: { color: c.secondary } } },
        {
          text: {
            text: '',
            options: {
              x: 0.6,
              y: 1.2,
              w: 8.8,
              h: 1.5,
              color: c.title,
              fontSize: 36,
              bold: true,
              placeholder: 'title',
            },
          },
        },
        {
          text: {
            text: '',
            options: { x: 0.6, y: 2.9, w: 8.8, h: 0.8, color: c.subtitle, fontSize: 18, placeholder: 'subtitle' },
          },
        },
      ],
    },
    // 内容页
    {
      title: 'content',
      background: { color: c.background },
      objects: [
        { rect: { x: 0, y: 0, w: 10, h: 0.8, fill: { color: c.primary } } },
        {
          text: {
            text: '',
            options: {
              x: 0.6,
              y: 0.1,
              w: 8.8,
              h: 0.6,
              color: c.title,
              fontSize: 20,
              bold: true,
              placeholder: 'title',
            },
          },
        },
      ],
    },
    // 分节页（章节过渡）
    {
      title: 'section',
      background: { color: c.secondary },
      objects: [
        { rect: { x: 0.5, y: 2.0, w: 2, h: 0.06, fill: { color: c.background } } },
        {
          text: {
            text: '',
            options: {
              x: 0.5,
              y: 2.2,
              w: 9,
              h: 1.2,
              color: c.title,
              fontSize: 32,
              bold: true,
              placeholder: 'title',
            },
          },
        },
      ],
    },
    // 结束页
    {
      title: 'end',
      background: { color: c.primary },
      objects: [
        {
          text: {
            text: 'Thank You',
            options: { x: 0, y: 1.8, w: 10, h: 1.5, color: c.title, fontSize: 40, bold: true, align: 'center' },
          },
        },
        {
          text: {
            text: '',
            options: {
              x: 0,
              y: 3.5,
              w: 10,
              h: 0.8,
              color: c.subtitle,
              fontSize: 16,
              align: 'center',
              placeholder: 'subtitle',
            },
          },
        },
      ],
    },
  ];
}

/** 由一份颜色生成预设：母版从颜色派生 */
function preset(description: string, colors: TemplateColors): PresetTemplate {
  return { description, colors, masters: buildTemplateMasters(colors) };
}

const PRESET_TEMPLATES: Record<string, PresetTemplate> = {
  clean: preset('简洁白色主题。白底配蓝色标题栏，适合商务汇报、技术分享、日常演示等通用场景。', {
    primary: '2B579A',
    secondary: '1A3A6B',
    text: '333333',
    background: 'FFFFFF',
    title: 'FFFFFF',
    subtitle: 'D0D8E8',
  }),
  dark: preset('深色科技主题。深蓝黑背景配亮色文字，适合科技产品发布、AI/数据、技术演讲等现代感场景。', {
    primary: '0D1117',
    secondary: '161B22',
    text: 'E6EDF3',
    background: '0D1117',
    title: 'FFFFFF',
    subtitle: '8B949E',
  }),
  corporate: preset('企业蓝色主题。经典蓝色调，沉稳专业，适合企业年报、战略规划、投资路演、正式汇报等商务场景。', {
    primary: '1F4E79',
    secondary: '2E75B6',
    text: '333333',
    background: 'FFFFFF',
    title: 'FFFFFF',
    subtitle: 'BDD7EE',
  }),
  minimal: preset('极简主题。纯白背景，黑色文字，几乎无装饰。适合学术报告、论文答辩、内容密集型演示。', {
    primary: '222222',
    secondary: '444444',
    text: '222222',
    background: 'FFFFFF',
    title: 'FFFFFF',
    subtitle: 'AAAAAA',
  }),
  nature: preset('自然绿色主题。绿色调，清新自然，适合环保、农业、健康、教育等主题的演示。', {
    primary: '2D6A4F',
    secondary: '40916C',
    text: '333333',
    background: 'FFFFFF',
    title: 'FFFFFF',
    subtitle: 'B7E4C7',
  }),
  warm: preset('暖色橙红主题。温暖活泼，适合创意展示、市场营销、品牌推广、活动策划等需要活力感的场景。', {
    primary: 'C0392B',
    secondary: 'E74C3C',
    text: '333333',
    background: 'FFFFFF',
    title: 'FFFFFF',
    subtitle: 'FADBD8',
  }),
};

export function registerPptTools(
  tools: BoundTools,
  sessions: DocSessionManager,
  local: OfficeLocal,
  network: Pick<Network, 'fetchUntrusted'>,
) {
  function requireState(docId: string): PptState {
    return sessions.require(docId, 'pptx').doc as PptState;
  }

  function getSlide(state: PptState, slideNumber?: number): PptxGenJS.Slide {
    const number = slideNumber === undefined ? state.slides.length : slideNumber;
    if (number < 1 || number > state.slides.length) throw new Error(`幻灯片 ${number} 不存在`);
    return state.slides[number - 1];
  }

  // ---- ppt_list_templates ----
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'ppt_list_templates',
        description:
          '列出所有可用的 PPT 预设模板及其描述。创建 PPT 前调用此工具了解可选模板，帮助选择最适合演示主题的模板。',
        parameters: { type: 'object', properties: {}, required: [] },
      },
    },
    policy: { level: 0, confirm: false },
    async handler() {
      const list = Object.entries(PRESET_TEMPLATES).map(([name, t]) => ({
        name,
        description: t.description,
        colors: { primary: t.colors.primary, text: t.colors.text, background: t.colors.background },
        masters: t.masters.map(m => m.title),
      }));
      return JSON.stringify({
        templates: list,
        message:
          '创建 PPT 时通过 template 参数指定模板名称。模板会自动注册母版（title / content / section / end），添加幻灯片时通过 masterName 参数引用。',
      });
    },
  });

  // ---- ppt_create ----
  const templateNames = Object.keys(PRESET_TEMPLATES);
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'ppt_create',
        description: [
          '创建一个新的 PowerPoint 演示文稿，返回 docId。',
          `可通过 template 参数选择预设模板（如 ${templateNames.join('/')}），模板会自动注册母版页。`,
          '使用模板后，添加幻灯片时用 masterName 引用母版：title（封面）、content（内容）、section（分节）、end（结束）。',
          '该 docId 全局共享，子任务直接用任务指令里给的 docId，不另建。',
        ].join('\n'),
        parameters: {
          type: 'object',
          properties: {
            filename: {
              type: 'string',
              description: '保存到哪：文件名或相对当前目录的路径（如 report.pptx），或绝对路径',
            },
            title: { type: 'string', description: '演示文稿标题' },
            author: { type: 'string', description: '作者' },
            layout: {
              type: 'string',
              enum: Object.keys(LAYOUT_DIMS),
              description: '幻灯片比例，默认 LAYOUT_16x9',
            },
            template: {
              type: 'string',
              enum: templateNames,
              description: '预设模板名称。选择后自动注册 title/content/section/end 四种母版页',
            },
          },
          required: ['filename'],
        },
      },
    },
    policy: { level: 0, confirm: false },
    async handler(args) {
      type Create = { filename: string; title?: string; author?: string; layout?: string; template?: string };
      const { filename, title, author, layout = 'LAYOUT_16x9', template } = args as Create;
      documentPath(filename);
      const pptx = new PptxGenJS();
      if (title) pptx.title = xmlText(title);
      if (author) pptx.author = xmlText(author);
      pptx.layout = layout;
      const [slideW, slideH] = LAYOUT_DIMS[layout];

      const masterNames = new Set<string>();
      let templateInfo: string | undefined;
      if (template) {
        const tpl = PRESET_TEMPLATES[template];
        for (const { title, background, objects } of tpl.masters) {
          pptx.defineSlideMaster({ title, background, objects });
          masterNames.add(title);
        }
        templateInfo = `已应用模板 "${template}"（${tpl.description}）。可用母版：${[...masterNames].join('、')}。颜色参考 — 主色: ${tpl.colors.primary}, 文字色: ${tpl.colors.text}, 背景色: ${tpl.colors.background}`;
      }

      const state: PptState = { pptx, slides: [], masterNames, slideW, slideH };
      const docId = sessions.create('pptx', filename, state);

      const result: Record<string, unknown> = {
        docId,
        filename,
        slideWidth: slideW,
        slideHeight: slideH,
        message: `PPT 已创建（${slideW}×${slideH} 英寸）。所有元素的 x/y/w/h 均以英寸为单位，请确保 x+w ≤ ${slideW}，y+h ≤ ${slideH}`,
      };
      if (templateInfo) result.template = templateInfo;
      return JSON.stringify(result);
    },
  });

  // ---- ppt_add_slide ----
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'ppt_add_slide',
        description: [
          '向 PPT 添加新幻灯片。返回幻灯片编号（从 1 开始）。',
          '支持 count 参数一次性批量添加多张幻灯片。',
          '',
          '【子任务协作模式】如果计划将文稿分给多个子任务并行编辑：',
          '1. 先在主会话中用 count 参数一次性预创建所有幻灯片',
          '2. 将具体的幻灯片编号范围分配给各子任务（如"负责幻灯片 1-3"）',
          '3. 子任务不应调用 ppt_add_slide，只操作已分配的幻灯片编号',
          '这样可避免并发添加导致的页面顺序混乱。',
        ].join('\n'),
        parameters: {
          type: 'object',
          properties: {
            docId: { type: 'string', description: '文档会话 ID' },
            masterName: { type: 'string', description: '母版名称（可选）' },
            background: {
              type: 'object',
              description: '幻灯片背景',
              properties: {
                color: { type: 'string', description: '背景色（十六进制如 "003366"）' },
              },
            },
            count: {
              type: 'integer',
              description: '批量添加的幻灯片数量（1 到 50 的整数，默认 1）。用于子任务协作前预创建所有页面。',
            },
          },
          required: ['docId'],
        },
      },
    },
    policy: { level: 0, confirm: false },
    async handler(args) {
      type SlideArgs = { docId: string; count?: number; masterName?: string; background?: { color?: string } };
      const { docId, count = 1, masterName, background } = args as SlideArgs;
      const state = requireState(docId);
      if (count < 1 || count > 50) throw new Error('幻灯片数量必须是 1 到 50 的整数');
      if (masterName !== undefined && !state.masterNames.has(masterName)) throw new Error(`未定义母版 "${masterName}"`);
      const opts = masterName === undefined ? {} : { masterName: xmlAttribute(masterName) };

      const added: number[] = [];
      for (let i = 0; i < count; i++) {
        const slide = state.pptx.addSlide(opts);
        if (background?.color) slide.background = { color: background.color };
        state.slides.push(slide);
        added.push(state.slides.length);
      }

      if (count === 1) {
        return JSON.stringify({ slideNumber: added[0], message: `幻灯片 ${added[0]} 已添加` });
      }
      return JSON.stringify({
        slideNumbers: added,
        total: state.slides.length,
        message: `已批量添加 ${count} 张幻灯片（编号 ${added[0]}-${added[added.length - 1]}），共 ${state.slides.length} 张`,
      });
    },
  });

  // ---- ppt_add_text ----
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'ppt_add_text',
        description: `在 PPT 幻灯片上添加文本框。坐标/尺寸以英寸为单位，会自动钳制到幻灯片范围内。16:9 页面为 ${LAYOUT_DIMS.LAYOUT_16x9.join('×')} 英寸。建议标题 y=0.3~0.5，正文 y=1.5~2，留 0.3~0.5 英寸页边距。`,
        parameters: {
          type: 'object',
          properties: {
            docId: { type: 'string', description: '文档会话 ID' },
            slideNumber: { type: 'integer', description: '幻灯片编号（从 1 开始），默认最后一张' },
            text: { type: 'string', description: '文本内容（简单文本时使用）' },
            richText: {
              type: 'array',
              description: '富文本段落数组（与 text 二选一）',
              items: {
                type: 'object',
                properties: {
                  text: { type: 'string' },
                  bold: { type: 'boolean' },
                  italic: { type: 'boolean' },
                  fontSize: { type: 'number', description: '字号（磅）' },
                  fontFace: { type: 'string' },
                  color: { type: 'string', description: '十六进制颜色' },
                  breakLine: { type: 'boolean', description: '后跟换行' },
                },
              },
            },
            x: { type: 'number', description: 'X 位置（英寸），默认 0.5' },
            y: { type: 'number', description: 'Y 位置（英寸），默认 0.5' },
            w: { type: 'number', description: '宽度（英寸），默认 9' },
            h: { type: 'number', description: '高度（英寸），默认 1' },
            align: { type: 'string', enum: ['left', 'center', 'right'], description: '对齐方式' },
            valign: { type: 'string', enum: ['top', 'middle', 'bottom'], description: '垂直对齐' },
            fontSize: { type: 'number', description: '默认字号' },
            fontFace: { type: 'string', description: '默认字体' },
            color: { type: 'string', description: '默认颜色' },
            bold: { type: 'boolean' },
          },
          required: ['docId'],
        },
      },
    },
    policy: { level: 0, confirm: false },
    async handler(args) {
      type TextArgs = ElementArgs &
        TextStyle &
        Pick<PptxGenJS.TextPropsOptions, 'align' | 'valign' | 'fontFace'> & {
          text?: string;
          richText?: (TextStyle & { text?: string; fontFace?: string; italic?: boolean; breakLine?: boolean })[];
        };
      const { docId, slideNumber, text = '', richText, ...options } = args as TextArgs;
      const state = requireState(docId);
      const slide = getSlide(state, slideNumber);
      const bounds = clampBounds(state, options, { x: 0.5, y: 0.5, w: 9, h: 1 });
      const opts: PptxGenJS.TextPropsOptions = {
        ...bounds,
        align: options.align,
        valign: options.valign,
        fontFace: options.fontFace ? xmlAttribute(options.fontFace) : undefined,
        ...textStyle(options),
      };
      if (richText?.length) {
        const parts: PptxGenJS.TextProps[] = richText.map(rt => ({
          text: xmlText(rt.text ?? ''),
          options: {
            ...textStyle(rt),
            italic: rt.italic,
            fontFace: rt.fontFace ? xmlAttribute(rt.fontFace) : undefined,
            breakLine: rt.breakLine,
          },
        }));
        slide.addText(parts, opts);
      } else {
        slide.addText(xmlText(text), opts);
      }

      return JSON.stringify({
        success: true,
        message: `文本已添加到幻灯片 ${slideNumber || state.slides.length}`,
      });
    },
  });

  // ---- ppt_add_image ----
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'ppt_add_image',
        description:
          '在 PPT 幻灯片上添加图片。坐标/尺寸以英寸为单位，会自动钳制到幻灯片范围内。建议图片宽度不超过 9 英寸（16:9 留边距），高度不超过 4 英寸。',
        parameters: {
          type: 'object',
          properties: {
            docId: { type: 'string', description: '文档会话 ID' },
            slideNumber: { type: 'integer', description: '幻灯片编号' },
            source: {
              type: 'string',
              description: '图片来源（PNG、JPEG、GIF）：网址，或本机的绝对路径、相对当前目录的路径',
            },
            x: { type: 'number', description: 'X 位置（英寸），默认 0.5' },
            y: { type: 'number', description: 'Y 位置（英寸），默认 0.5' },
            w: { type: 'number', description: '宽度（英寸），默认 5' },
            h: { type: 'number', description: '高度（英寸），默认 3.75' },
          },
          required: ['docId', 'source'],
        },
      },
    },
    policy: { level: 'owner', inScope: 0, confirm: false },
    touches: ['local:read', 'local:network'],
    async handler(args, callCtx) {
      const { docId, slideNumber, source, ...position } = args as ElementArgs & { source: string };
      const state = requireState(docId);
      const slide = getSlide(state, slideNumber);
      checkImageSize(position.w, position.h);
      const { buffer, format } = await loadImage(local, network, source, callCtx);
      callCtx.signal?.throwIfAborted();
      if (!PPTX_IMAGE_FORMATS.has(format.format)) throw new Error(`PPT 不支持 ${format.format} 图片`);

      const bounds = clampBounds(state, position, { x: 0.5, y: 0.5, w: 5, h: 3.75 });

      sessions.require(docId);
      slide.addImage({
        data: `${format.mime};base64,${buffer.toString('base64')}`,
        ...bounds,
      });

      return JSON.stringify({ success: true, message: `图片已添加`, position: bounds });
    },
  });

  // ---- ppt_add_shape ----
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'ppt_add_shape',
        description: '在 PPT 幻灯片上添加形状（矩形、圆形、箭头等）。坐标/尺寸以英寸为单位，会自动钳制到幻灯片范围内。',
        parameters: {
          type: 'object',
          properties: {
            docId: { type: 'string', description: '文档会话 ID' },
            slideNumber: { type: 'integer', description: '幻灯片编号' },
            shape: {
              type: 'string',
              enum: shapes,
              description: '形状类型',
            },
            x: { type: 'number', description: 'X 位置（英寸），默认 1' },
            y: { type: 'number', description: 'Y 位置（英寸），默认 1' },
            w: { type: 'number', description: '宽度（英寸），默认 2' },
            h: { type: 'number', description: '高度（英寸），默认 2' },
            fill: { type: 'string', description: '填充色（十六进制）' },
            line: { type: 'object', properties: { color: { type: 'string' }, width: { type: 'number' } } },
            text: { type: 'string', description: '形状内的文字' },
          },
          required: ['docId', 'shape'],
        },
      },
    },
    policy: { level: 0, confirm: false },
    async handler(args) {
      type ShapeArgs = ElementArgs & {
        shape: (typeof shapes)[number];
        line?: { color?: string; width?: number };
        fill?: string;
        text?: string;
      };
      const { docId, slideNumber, shape, line, fill, text, ...position } = args as ShapeArgs;
      const state = requireState(docId);
      const slide = getSlide(state, slideNumber);
      const shapeType = state.pptx.ShapeType[shape === 'arrow' ? 'rightArrow' : shape];
      const bounds = clampBounds(state, position, { x: 1, y: 1, w: 2, h: 2 });
      const opts: PptxGenJS.ShapeProps = {
        ...bounds,
        fill: fill ? { color: fill } : undefined,
        line: line ? { color: line.color || undefined, width: line.width || undefined } : undefined,
      };
      slide.addShape(shapeType, opts);

      if (text) {
        slide.addText(xmlText(text), {
          ...bounds,
          align: 'center',
          valign: 'middle',
        });
      }

      return JSON.stringify({ success: true, message: `形状 ${shape} 已添加`, position: bounds });
    },
  });

  // ---- ppt_add_chart ----
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'ppt_add_chart',
        description: '在 PPT 幻灯片上添加图表。坐标/尺寸以英寸为单位，会自动钳制到幻灯片范围内。',
        parameters: {
          type: 'object',
          properties: {
            docId: { type: 'string', description: '文档会话 ID' },
            slideNumber: { type: 'integer', description: '幻灯片编号' },
            chartType: {
              type: 'string',
              enum: chartTypes,
              description: '图表类型',
            },
            title: { type: 'string', description: '图表标题' },
            data: {
              type: 'array',
              description: '数据系列',
              items: {
                type: 'object',
                properties: {
                  name: { type: 'string', description: '系列名' },
                  labels: { type: 'array', items: { type: 'string' }, description: '分类标签' },
                  values: { type: 'array', items: { type: 'number' }, description: '数据值' },
                },
                required: ['name', 'labels', 'values'],
              },
            },
            x: { type: 'number', description: 'X 位置（英寸），默认 0.5' },
            y: { type: 'number', description: 'Y 位置（英寸），默认 1' },
            w: { type: 'number', description: '宽度（英寸），默认 9' },
            h: { type: 'number', description: '高度（英寸），默认 5' },
            showLegend: { type: 'boolean', description: '显示图例' },
            showValue: { type: 'boolean', description: '显示数值标签' },
          },
          required: ['docId', 'chartType', 'data'],
        },
      },
    },
    policy: { level: 0, confirm: false },
    async handler(args) {
      type ChartArgs = ElementArgs & {
        chartType: (typeof chartTypes)[number];
        data: { name: string; labels: string[]; values: number[] }[];
        title?: string;
        showLegend?: boolean;
        showValue?: boolean;
      };
      const { docId, slideNumber, chartType, data, title, showLegend, showValue, ...position } = args as ChartArgs;
      const state = requireState(docId);
      const slide = getSlide(state, slideNumber);
      const bounds = clampBounds(state, position, { x: 0.5, y: 1, w: 9, h: 5 });
      if (!data.length) throw new Error('图表至少需要一个数据系列');
      if ((chartType === 'pie' || chartType === 'doughnut') && data.length > 1)
        throw new Error('饼图和环形图只能有一个数据系列');

      // 编辑表共用第一列。散点图按横坐标数值比较，其余图表按分类文字比较。
      const first = data[0].labels;
      const coordinate = (label: string) => (label.trim() ? Number(label) : NaN);
      const x = chartType === 'scatter' ? first.map(coordinate) : undefined;
      if (
        (x && !x.every(Number.isFinite)) ||
        data.some(
          ({ labels }, index) =>
            index > 0 &&
            (labels.length !== first.length || labels.some((v, i) => (x ? coordinate(v) !== x[i] : v !== first[i]))),
        )
      )
        throw new Error(x ? '散点图各系列的标签须为同一组数值' : '图表各系列的分类标签须相同且顺序一致');
      if (!first.length || data.some(({ values }) => values.length !== first.length))
        throw new Error('图表系列的数据值不能为空，且须与分类标签数量一致');

      const categories = x ? undefined : first.map(xmlText);
      // 库把分类图的数值零写成空单元格，传入字符串 '0' 时数据表和图表缓存都写入数值零。
      const series: PptxGenJS.OptsChartData[] = data.map(({ name, values }) => ({
        name: xmlText(name),
        labels: categories,
        values: x ? values : (values.map(v => (v === 0 ? '0' : v)) as number[]),
      }));
      if (x) series.unshift({ name: 'X', values: x });
      slide.addChart(state.pptx.ChartType[chartType], series, {
        ...bounds,
        showTitle: !!title,
        title: title ? xmlText(title) : undefined,
        showLegend: showLegend ?? true,
        showValue: showValue ?? false,
      });
      return JSON.stringify({ success: true, message: `图表已添加`, position: bounds });
    },
  });

  // ---- ppt_add_table ----
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'ppt_add_table',
        description: '在 PPT 幻灯片上添加表格。坐标/尺寸以英寸为单位，会自动钳制到幻灯片范围内。',
        parameters: {
          type: 'object',
          properties: {
            docId: { type: 'string', description: '文档会话 ID' },
            slideNumber: { type: 'integer', description: '幻灯片编号' },
            headers: { type: 'array', items: { type: 'string' }, description: '表头' },
            rows: { type: 'array', items: cellRow, description: '数据行' },
            x: { type: 'number', description: 'X 位置（英寸），默认 0.5' },
            y: { type: 'number', description: 'Y 位置（英寸），默认 1' },
            w: { type: 'number', description: '宽度（英寸），默认 9' },
            headerColor: { type: 'string', description: '表头背景色' },
            headerFontColor: { type: 'string', description: '表头文字颜色，默认白色' },
            fontSize: { type: 'number', description: '字号' },
          },
          required: ['docId', 'rows'],
        },
      },
    },
    policy: { level: 0, confirm: false },
    async handler(args) {
      type TableArgs = ElementArgs & {
        headers?: string[];
        rows: CellValue[][];
        headerColor?: string;
        headerFontColor?: string;
        fontSize?: number;
      };
      const {
        docId,
        slideNumber,
        headers,
        rows,
        headerColor,
        headerFontColor,
        fontSize: size,
        x,
        y,
        w,
      } = args as TableArgs;
      const state = requireState(docId);
      const slide = getSlide(state, slideNumber);
      const tableRows: PptxGenJS.TableRow[] = [];
      // 库按第一行的格数定列，短的行补空格子
      const columns = Math.max(headers?.length ?? 0, ...rows.map(row => row.length));
      const padded = (row: CellValue[]) => Array.from({ length: columns }, (_, i) => xmlText(String(row[i] ?? '')));

      if (headers) {
        tableRows.push(
          padded(headers).map(text => ({
            text,
            options: {
              bold: true,
              fill: { color: headerColor || '4472C4' },
              color: headerFontColor || 'FFFFFF',
            },
          })),
        );
      }

      for (const row of rows) {
        tableRows.push(padded(row).map(text => ({ text })));
      }

      // 每行按一行文字加上下各 0.05 英寸的默认内边距估算，表头也占一行。
      const fontSize = size || 12;
      const bounds = clampBounds(
        state,
        { x, y, w },
        {
          x: 0.5,
          y: 1,
          w: 9,
          h: tableRows.length * (fontSize / 72 + 0.1),
        },
      );

      slide.addTable(tableRows, {
        x: bounds.x,
        y: bounds.y,
        w: bounds.w,
        fontSize,
        border: { type: 'solid', pt: 0.5, color: 'CCCCCC' },
      });

      return JSON.stringify({
        success: true,
        message: `表格已添加`,
        position: { x: bounds.x, y: bounds.y, w: bounds.w },
      });
    },
  });

  // ---- ppt_set_transition ----
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'ppt_set_transition',
        description:
          '提示：pptxgenjs 不支持幻灯片切换效果。如需切换效果，建议在 PPT 编辑器中手动设置。此工具仅作占位。',
        parameters: {
          type: 'object',
          properties: {
            docId: { type: 'string', description: '文档会话 ID' },
            slideNumber: { type: 'integer', description: '幻灯片编号' },
            type: { type: 'string', enum: ['fade', 'push', 'wipe', 'zoom', 'none'], description: '切换类型' },
            speed: { type: 'number', description: '切换速度（秒），默认 1' },
          },
          required: ['docId', 'type'],
        },
      },
    },
    policy: { level: 0, confirm: false },
    async handler(args) {
      return JSON.stringify({
        success: false,
        message: `pptxgenjs 不支持设置幻灯片切换效果。建议在 PowerPoint 中手动设置 "${args.type}" 切换。`,
      });
    },
  });

  // ---- ppt_set_animation ----
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'ppt_set_animation',
        description:
          '提示：pptxgenjs 不完全支持单个元素动画。如需动画效果，建议在 PPT 编辑器中手动设置。此工具仅作占位。',
        parameters: {
          type: 'object',
          properties: {
            docId: { type: 'string', description: '文档会话 ID' },
            slideNumber: { type: 'integer' },
            effect: { type: 'string', enum: ['appear', 'fadeIn', 'flyIn', 'zoomIn'] },
          },
          required: ['docId', 'effect'],
        },
      },
    },
    policy: { level: 0, confirm: false },
    async handler(args) {
      return JSON.stringify({
        success: false,
        message: `pptxgenjs 暂不支持单元素动画。建议在 PowerPoint 编辑器中手动为元素添加 "${args.effect}" 动画效果。`,
      });
    },
  });

  // ---- ppt_set_master ----
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'ppt_set_master',
        description:
          '定义一个幻灯片母版/模板，之后可在添加幻灯片时引用。支持设置背景、固定元素等。元素坐标会自动钳制到幻灯片范围内。',
        parameters: {
          type: 'object',
          properties: {
            docId: { type: 'string', description: '文档会话 ID' },
            name: { type: 'string', description: '母版名称' },
            background: { type: 'object', properties: { color: { type: 'string' } } },
            objects: {
              type: 'array',
              description: '母版上的固定元素',
              items: {
                type: 'object',
                properties: {
                  type: { type: 'string', enum: ['text', 'rect'] },
                  text: { type: 'string' },
                  x: { type: 'number' },
                  y: { type: 'number' },
                  w: { type: 'number' },
                  h: { type: 'number' },
                  color: { type: 'string' },
                  fontSize: { type: 'number' },
                  bold: { type: 'boolean' },
                  fill: { type: 'string' },
                },
              },
            },
          },
          required: ['docId', 'name'],
        },
      },
    },
    policy: { level: 0, confirm: false },
    async handler(args) {
      type MasterArgs = {
        docId: string;
        name: string;
        background?: { color?: string };
        objects?: (Partial<Bounds> & TextStyle & { type?: 'text' | 'rect'; text?: string; fill?: string })[];
      };
      const { docId, name, background, objects } = args as MasterArgs;
      const state = requireState(docId);
      // 库按名称取最先定义的那一个，重名的后一份用不上
      if (state.masterNames.has(name)) throw new Error(`母版 "${name}" 已定义，请换一个名称`);
      const masterObjects: PptxGenJS.SlideMasterProps['objects'] = [];
      if (objects) {
        for (const obj of objects) {
          const b = clampBounds(state, obj, {
            x: 0,
            y: 0,
            w: state.slideW,
            h: 0.5,
          });
          if (obj.type === 'text') {
            masterObjects.push({
              text: {
                text: xmlText(obj.text ?? ''),
                options: { ...b, ...textStyle(obj) },
              },
            });
          } else if (obj.type === 'rect') {
            masterObjects.push({
              rect: {
                ...b,
                fill: obj.fill ? { color: obj.fill } : undefined,
              },
            });
          }
        }
      }

      state.pptx.defineSlideMaster({
        title: xmlAttribute(name),
        background: background?.color ? { color: background.color } : undefined,
        objects: masterObjects.length > 0 ? masterObjects : undefined,
      });
      state.masterNames.add(name);

      return JSON.stringify({
        success: true,
        message: `母版 "${name}" 已定义。添加幻灯片时可通过 masterName 参数引用。`,
      });
    },
  });

  // ---- ppt_save ----
  tools.register({
    definition: {
      type: 'function',
      function: {
        name: 'ppt_save',
        description: '保存 PPT 演示文稿到文件并释放文档会话。在子任务里不调用，由派发方在全部子任务完成后保存。',
        parameters: saveParameters(),
      },
    },
    policy: { level: 'owner', inScope: 0, confirm: false },
    touches: ['local:write'],
    async handler(args, callCtx) {
      const { docId, filename } = args as { docId: string; filename?: string };
      using session = sessions.beginSave(docId, 'pptx');
      const state = session.doc as PptState;
      const buffer = (await state.pptx.write({ outputType: 'nodebuffer' })) as Buffer;
      const path = await saveLocal(local, callCtx, session, buffer, filename);
      const slideCount = state.slides.length;
      sessions.remove(docId);
      return JSON.stringify({
        success: true,
        path,
        slides: slideCount,
        size: buffer.length,
        message: `PPT 已保存: ${path}`,
      });
    },
  });
}
