import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  displayName: 'Tool search',
  enabledLabel: 'Enable the tool search layer',
  enabledDescription: 'When off, all tools are sent to the model directly, without the search layer',
  showToolNamesLabel: 'Show the capability catalog',
  showToolNamesDescription:
    "When on, the search_tools description lists this turn's available capabilities, without parameter definitions; when off, the model has to search to know which tools exist.",
  maxDirectToolsLabel: 'Direct pass threshold',
  maxDirectToolsDescription:
    'When the total number of registered tools does not exceed this value, the search layer is skipped and all tools are sent to the model directly',
  maxSearchResultsLabel: 'Max search results',
  maxSearchResultsDescription: 'Maximum number of tools returned per search; 0 = no limit',
  alwaysDirectToolsLabel: 'Always-direct tools',
  alwaysDirectToolsDescription:
    'Even with the tool search layer on, the full definitions of these tools are always exposed directly. Enter tool names, such as web_search.',
  maxDiscoveredKeepLabel: 'Discovered tool queue limit',
  maxDiscoveredKeepDescription:
    'With stable tool dispatch off, how many searched or called tools each session carries directly, keeping the most recent ones; 0 = no limit.',
  stableDispatchLabel: 'Stable tool dispatch',
  stableDispatchDescription:
    'Call all tools through a fixed dispatch_tool entry to keep the top-level tool definitions stable.',
});
