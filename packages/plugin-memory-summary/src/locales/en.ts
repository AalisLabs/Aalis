import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  compacting: 'Compacting the conversation',
  compacted: 'Conversation compacted',
  compactionFailed: 'Compaction failed',
  clearType: 'Session summaries',
  budgetRatioLabel: 'Summary budget',
  budgetRatioDescription:
    "Target length of the summary after compaction (including the kept original messages), as a share of this session's auto-compaction threshold. At least {min} tokens and at most a quarter of the threshold; see the docs for the other limits.",
  compressAtLabel: 'Auto-compaction threshold',
  compressAtDescription:
    'Compact when usage reaches this share of the context window; 0 turns off compaction by usage (the message-count threshold still applies)',
  sessionModelLabel: "Compact with the session's model",
  sessionModelDescription:
    "Compact by continuing this session's context: uses the session's model and can reuse its cache; the cost follows the session's model. When off, the model the llm service picks for this plugin is used",
  whenIdleLabel: 'Compact when idle',
  whenIdleDescription:
    "Compact once when a turn is followed by a quiet spell, so the history is not read again in full after the model service's cache expires",
  idleSecondsLabel: 'Compact when idle: quiet time (seconds)',
  idleSecondsDescription: 'Keep it shorter than the cache lifetime, e.g. 240 for a 5-minute cache',
  idleCompressAtLabel: 'Compact when idle: minimum usage',
  idleCompressAtDescription:
    'Compact only when usage reaches this share of the auto-compaction threshold and at least half of that can be compacted',
  displayName: 'Memory summary',
  compressionLabel: 'Session compaction',
  noChatModel: 'No chat model is available',
  modelFailed: 'The summary model call failed: {error}',
  filtered: 'The summary was filtered and cannot be used',
  outputTruncated:
    'The summary model stopped at its output limit before finishing; thinking counts toward the limit. If this keeps happening, lower its “Background level”, or raise its “Max tokens” (capped at a quarter of “Context length”, so raise that too if needed; no effect when the provider reports the limit)',
  emptySummary: 'The summary model returned empty content',
  windowTooSmall:
    "The summary model's context window ({contextLength}) cannot hold the prompt, the existing summary and the summary's output limit ({maxTokens})",
  clearedDuring: 'The session was cleared or rewound during compaction',
  invalidSummary: 'Invalid conversation summary or turn record',
  notRewindable:
    'The summary from that point was saved by an earlier version without recording how far it covers, so it cannot be restored',
  historyChanged: 'The history changed during compaction',
  busy: 'This session is being compacted; try again later',
  noMemory: 'No memory service',
  clearedAll: 'Cleared all session summaries',
  clearedSession: 'Cleared the summary of this session',
  clearFailed: 'Clearing summaries failed: {error}',
});
