import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  displayName: 'Vector memory',
  groupLabel: 'Long-term memory',
  groupSummary: 'Find earlier conversations by keyword',
  searchLabel: 'Search settings',
  topKLabel: 'Recall count',
  topKDescription:
    'Maximum hits for passive recall, and the default count for active recall when none is given. Active recall returns at most 15 hits; values above 15 count as 15 there. Negative values count as zero. Zero returns no hits.',
  timeWeightLabel: 'Time weight',
  timeWeightDescription: '0 = purely semantic, 1 = purely by recency',
  userPriorityBoostLabel: 'Same-user boost',
  userPriorityBoostDescription:
    'For hits by or mentioning a current speaker, multiply positive scores and divide negative scores by this factor. Zero stays zero. Values up to 1 give no boost.',
  perItemMaxCharsLabel: 'Per-message truncation length',
  perItemMaxCharsDescription:
    'Character limit for each message shown to the model; 0 = no truncation (recommended). Anything beyond is marked with “…[已截断，还剩 N 个字符未展示]”.',
  minScoreLabel: 'Minimum similarity',
  minScoreDescription:
    'Minimum semantic score from 0 to 1. Zero accepts negative scores. Non-finite scores are always excluded.',
  contextExpandLabel: 'Context expansion',
  contextExpandDescription:
    'After a hit, fetch the neighboring messages before and after it in its original session to restore the context.',
  windowLabel: 'Expansion window',
  windowDescription: 'N messages are fetched on each side of a hit. 0 = the hit only; 2~5 recommended',
  crossSessionLabel: 'Expand across sessions too',
  crossSessionDescription: 'When a hit comes from another session, whether to fetch context from that session as well',
  recallRolesLabel: 'Recall roles',
  recallRolesDescription:
    "Whether the AI's own past replies take part in recall as hits. “Recall only the other party” lets only the other party's messages be hits, while messages expanded around a hit are not filtered; whatever the option, recalled AI replies are marked as the AI's own.",
  recallRolesAll: 'Recall both the other party and the AI itself',
  recallRolesOthers: "Recall only the other party (filter out the AI's own replies)",
  crossSessionRecallLabel: 'Cross-session recall',
  crossSessionRecallDescription:
    'When enabled, passive recall uses “Sessions brought in automatically” and memory_recall searches “Readable sessions”; naming any other session needs approval. When disabled, both are limited to the same session tree (this session, its parents, and child sessions they started). Without session management, both recall only this session.',
  clearedAll: 'Cleared all vector memory',
  clearedSession: 'Cleared the vector memory of this session ({count, plural, one {# entry} other {# entries}})',
  clearFailed: 'Clearing vector memory failed: {error}',
});
