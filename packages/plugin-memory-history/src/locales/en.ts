import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  displayName: 'Cross-session history context',
  groupLabel: 'Session history reading',
  groupSummary: 'Read session history, and find exact wording by text, speaker or time, to check what was said before',
  injectEnabledLabel: 'Inject into the prompt',
  injectEnabledDescription:
    "Automatically inject recent messages from other sessions before every model call; the recent_messages tool is not governed by this and is switched by the “Session history reading” tool group. Which sessions can be taken from is set by session management's “Sessions brought in automatically”.",
  limitLabel: 'Injected message limit',
  limitDescription: 'Maximum messages per injection; also used when a tool call does not specify limit.',
  maxAgeMinutesLabel: 'Time window (minutes)',
  maxAgeMinutesDescription: 'Only take messages from the last N minutes; 0 means no time limit.',
  perSessionLimitLabel: 'Max messages per session',
  perSessionLimitDescription:
    'At most N messages from each session, so one busy group cannot fill the injected message limit. 0 = no limit.',
  excludeCurrentSessionLabel: 'Exclude the current session',
  excludeCurrentSessionDescription:
    'Exclude the current session when injecting and querying, so it does not repeat the session history the chat agent already reads.',
  headerTextLabel: 'Injected header text',
  headerTextDescription: 'The explanatory text at the start of the injected block.',
});
