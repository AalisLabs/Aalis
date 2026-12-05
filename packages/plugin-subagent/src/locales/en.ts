import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  displayName: 'Subagents',
  groupLabel: 'Subagents and messages between sessions',
  groupSummary: 'Dispatch subagents to work in parallel, and pass messages between sessions',
  enabledLabel: 'Enable subagent tools',
  maxWaitMsLabel: 'Max wait per call (ms)',
  modelLabel: 'Subagent model',
  modelDescription:
    'The model a subagent’s session uses, taken from the session that dispatches it and settable per group; a subagent type that names a model uses its own',
  modelUnset: 'Not set (same as this session)',
  idleLabel: 'Delete after idle once returned (hours)',
  idleDescription:
    'Once a turn of the subagent session ends and no new message arrives for this long, the session is deleted along with its conversation; each new message restarts the clock. 0 deletes it as soon as the result is returned. It is not deleted while background tasks are running',
  maxDepthLabel: 'Max subagent levels',
  maxDepthDescription:
    'A subagent dispatched by a root session is on level 1; a subagent on this level cannot dispatch more',
  maxConcurrentLabel: 'Max subagents running at once',
  maxConcurrentDescription: 'How many subagents in one session tree may be running at once; 0 for no limit',
  maxTokensLabel: 'Token limit per subagent',
  maxTokensDescription:
    'A dispatched subagent is stopped once it and the levels below it have used this many input plus output tokens; 0 for no limit',
  maxHopsLabel: 'Max hops of a message chain',
  maxHopsDescription:
    'Each message from one session to another, and each reply back, is a hop; once a chain is this long no more messages are passed on, and it waits for a person',
  resultNotice: '{names, list} finished a turn',
  idleNotice: '{name} is idle now',
});
