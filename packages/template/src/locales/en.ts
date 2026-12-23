import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  tierBare: 'bare: only core and runtime (a starting point for full customization)',
  tierMinimal:
    'minimal: the smallest chat instance (gateway, agent, permissions, sessions, chat model, platforms and memory backend)',
  tierStandard:
    'standard: the usual set (minimal plus personas, memory enhancements, tools, scheduling, skills, diagnostics and more; semantic memory optional)',
  tierFull: 'full: every published official plugin (looked up on npm live, including web search)',
  localNoKey: '{name} (runs locally, no key needed)',
  platformWebui: 'WebUI admin console',
  platformOnebot: 'OneBot (QQ and others)',
  memorySqlite: 'SQLite (local file, recommended)',
  memoryInMemory: 'In memory (lost on restart)',
  memoryMongodb: 'MongoDB (needs an external service)',
  memoryFiles: 'Plain files (open, search and edit by hand)',
  vectorstoreFlat: 'Flat (built in, no dependencies)',
  vectorstoreLancedb: 'LanceDB (high performance)',
  pullChat: 'ollama pull <chat model name>    # pull a chat model first',
  pullEmbedding: 'ollama pull {model}    # the embedding model for semantic memory',
  nextSteps: 'Next steps:',
  indented: '  {line}',
  unfilledKeys: 'Keys not filled in yet (their plugins cannot start until they are):',
  unfilledKey: '  {key} for {plugin}',
  keyWhereWebui:
    '  Where: open the plugin in the WebUI plugin area after starting, or fill in its section under plugins in data/aalis.config.yaml',
  keyWhere: '  Where: fill in its section under plugins in data/aalis.config.yaml',
  fullOthers:
    'Other plugins that need credentials, addresses or paths: after starting, Needs attention in the WebUI lists them as needing configuration or failed; configure them from there.',
  firstRun: 'First run: {url}',
  morePluginsWebui:
    'More plugins: search for and install them in the WebUI plugin market after starting; or npm install @aalis/plugin-<name>, then restart the instance or use Rescan plugin folders in the plugin area.',
  morePlugins: 'More plugins: npm install @aalis/plugin-<name>; they load after you restart the instance.',
});
