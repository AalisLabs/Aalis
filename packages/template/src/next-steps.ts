// 生成之后在终端里打印的「下一步」
import { type TextRef, textLines } from '@aalis/schema-i18n';
import { FIRST_RUN_URL } from './files.js';
import {
  KNOWN_CONFIG,
  OLLAMA_EMBEDDING,
  OLLAMA_EMBEDDING_MODEL,
  OLLAMA_LLM,
  type Picks,
  type Tier,
  WEBUI,
} from './plugins.js';
import { t } from './texts.js';

/** 用到 Ollama 时启动前要拉的模型（命令带说明）：探不到时不知道里面有什么，照样提示 */
export function ollamaSteps(picks: Picks, probe: { models: string[]; chat: boolean } | null): TextRef[] {
  const models = probe?.models ?? [];
  const steps: TextRef[] = [];
  if (picks.chat === OLLAMA_LLM && !probe?.chat) steps.push(t('pullChat'));
  if (
    picks.semantic?.embedding === OLLAMA_EMBEDDING &&
    !models.some(m => m === OLLAMA_EMBEDDING_MODEL || m.startsWith(`${OLLAMA_EMBEDDING_MODEL}:`))
  ) {
    steps.push(t('pullEmbedding', { model: OLLAMA_EMBEDDING_MODEL }));
  }
  return steps;
}

/** 结尾的「下一步」：进目录、Ollama 要拉的模型、启动，再点名要密钥的插件还要填的键与去哪填 */
export function renderNextSteps(o: {
  dir: string;
  installed: boolean;
  enabled: Set<string>;
  /** ollamaSteps 算出的命令 */
  ollama: TextRef[];
  tier: Tier;
}): TextRef {
  const hasWebui = o.enabled.has(WEBUI);
  const lines: Array<string | TextRef> = [
    t('nextSteps'),
    `  cd ${o.dir}${o.installed ? '' : ' && npm install'}`,
    ...o.ollama.map(step => t('indented', { line: step })),
    '  npm start',
  ];
  const unfilled = [...o.enabled]
    .sort()
    .flatMap(name => (KNOWN_CONFIG[name] ?? []).map(key => t('unfilledKey', { plugin: name, key })));
  if (unfilled.length > 0) {
    lines.push('', t('unfilledKeys'), ...unfilled, t(hasWebui ? 'keyWhereWebui' : 'keyWhere'));
  }
  // full 档另装了不少要手配的插件（OneBot 的连接、MongoDB 的 uri 等），上面点名的不是全部
  if (o.tier === 'full') lines.push('', t('fullOthers'));
  lines.push('', t('firstRun', { url: FIRST_RUN_URL }));
  if (o.tier !== 'full') lines.push(t(hasWebui ? 'morePluginsWebui' : 'morePlugins'));
  return textLines([...lines, '']);
}
