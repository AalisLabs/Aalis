import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  displayName: 'Tool registry',
  backgroundLabel: 'Background tasks',
  maxWaitSecondsLabel: 'Longest foreground wait (seconds)',
  maxWaitSecondsDescription:
    'How many seconds at most a tool call that can move to the background waits in the foreground; a waitSeconds from the model above this counts as this. If it has not finished by then, it moves to the background',
  maxPerSessionLabel: 'Concurrent limit per session',
  maxPerSessionDescription:
    'How many tool calls that can move to the background may run at once in one session, foreground and background counted together; once full, new calls are refused.',
  restarted: 'Still running when the application restarted',
  closed: 'Still running when the application stopped or the tool registry was disabled',
  withdrawn: 'Tool {name} was unregistered',
  noticeCompleted: 'Background task {id} ({tool}) completed in {ms, duration}',
  noticeFailedExit: 'Background task {id} ({tool}) failed with exit code {code} after {ms, duration}',
  noticeFailed: 'Background task {id} ({tool}) failed after {ms, duration}',
  groupsLabel: 'Tool groups',
  groupsDescription:
    'The tool groups this session can use; * means all. Tools that belong to no group are always given',
  groupsUnset: 'Sessions created on this machine (WebUI, terminal): all groups; other sessions: none',
  groupsAll: 'all groups',
  groupsNone: 'none',
  switchesLabel: 'Per-tool switches',
  switchesDescription:
    'Turn a tool on or off regardless of tool groups: the key is a tool name (all tools with that name) or the name with its hash (only that one), the value is on or off; when both are written, the one with the hash wins',
  switchesInvalid: 'Values can only be on or off',
  reservedParamTitle: 'Tool {name} was not registered',
  reservedParamDetail:
    'Tool {name} registered by {plugin} has the reserved parameter {param}, which the executor uses for approval reasons. Rename that parameter and re-enable {plugin}',
  shadowedTitle: 'Tool {name} has a duplicate name',
  shadowedDetail:
    'Tool {name}{place, select, none {} other { (only in sessions of {place})}} registered by {plugin} has the same name as the one registered by {winner} and comes after it, so the model sees it as {exposed}. Rename one of them, or disable one of them',
});
