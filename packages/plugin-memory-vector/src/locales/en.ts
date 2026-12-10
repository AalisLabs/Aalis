import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  displayName: 'Vector memory',
  searchLabel: 'Search settings',
  topKLabel: 'Max results',
  topKDescription: 'Number of hits a semantic search returns (each comes with its context window)',
  timeWeightLabel: 'Time weight',
  timeWeightDescription: '0 = purely semantic, 1 = purely by recency',
  userPriorityBoostLabel: 'Same-user boost',
  userPriorityBoostDescription:
    'Hits said by someone speaking in this turn, or mentioning them, have their score multiplied by this factor (>1 means they come first, 1 means no boost)',
  perItemMaxCharsLabel: 'Per-message truncation length',
  perItemMaxCharsDescription:
    'Character limit for each message shown to the model; 0 = no truncation (recommended). Anything beyond is marked with “…[已截断，还剩 N 个字符未展示]”.',
  minScoreLabel: 'Minimum similarity',
  minScoreDescription:
    '0~1; hits whose score (the semantic score before time weighting) is below this are dropped. 0 means no filtering',
  contextExpandLabel: 'Context expansion',
  contextExpandDescription:
    'After a hit, fetch the neighboring messages before and after it in its original session to restore the context.',
  windowLabel: 'Expansion window',
  windowDescription: 'N messages are fetched on each side of a hit. 0 = the hit only; 2~5 recommended',
  crossSessionLabel: 'Expand across sessions too',
  crossSessionDescription: 'When a hit comes from another session, whether to fetch context from that session as well',
  indexingLabel: 'Indexing settings',
  indexingDescription:
    'Controls peak shaving and concurrency of background vector indexing. The search path is not affected by this queue.',
  concurrencyLabel: 'Max concurrent indexing tasks',
  concurrencyDescription:
    'Number of background embedding and write tasks running at once. 0 or negative means no limit; 2~10 recommended, as too many may overwhelm a local embedding service.',
  maxQueueSizeLabel: 'Max indexing queue length',
  maxQueueSizeDescription:
    'Limit of the queue of messages waiting to be indexed. 0 or negative means no limit; beyond it the oldest waiting messages are dropped so memory does not grow without bound.',
  recallRolesLabel: 'Recall roles',
  recallRolesDescription:
    "Whether the AI's own past replies take part in recall as hits. “Recall only the other party” lets only the other party's messages be hits, while messages expanded around a hit are not filtered; whatever the option, recalled AI replies are marked as the AI's own.",
  recallRolesAll: 'Recall both the other party and the AI itself',
  recallRolesOthers: "Recall only the other party (filter out the AI's own replies)",
  crossSessionRecallLabel: 'Cross-session recall',
  crossSessionRecallDescription:
    "Whether passive recall and memory_recall take memories from other sessions: when on, each hit from another session is judged by the rule for reading other sessions; when off, only this session and the subtasks it dispatched are recalled. Which sessions can be taken from: passive recall follows session management's “Sessions brought in automatically”, memory_recall follows “Readable sessions”",
  clearedAll: 'Cleared all vector memory',
  clearedSession: 'Cleared the vector memory of this session ({count, plural, one {# entry} other {# entries}})',
  clearUnsupported:
    'The current vector store cannot clear a single session, so vector memory was not cleared (use /clear all -t vector instead, or switch to a backend that can delete by condition)',
  clearFailed: 'Clearing vector memory failed: {error}',
});
