import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  displayName: 'Tool registry',
  backgroundLabel: 'Background tasks',
  holdingsLabel: 'background tasks',
  maxWaitSecondsLabel: 'Longest foreground wait (seconds)',
  maxWaitSecondsDescription:
    'How many seconds at most a tool call that can move to the background waits in the foreground; a waitSeconds from the model above this counts as this. If it has not finished by then, it moves to the background',
  maxPerSessionLabel: 'Concurrent limit per session',
  maxPerSessionDescription:
    'How many tool calls that can move to the background may run at once in one session, foreground and background counted together; once full, new calls are refused.',
  restarted: 'Still running when the application restarted; its last output may not have been kept',
  closed: 'Still running when the application stopped or the tool registry was disabled',
  withdrawn: 'Tool {name} was unregistered',
  textsNotCleared: 'Failed to clear the full text kept for tool calls: {error}',
  noticeCompleted: 'Background task {id} ({tool}) completed in {ms, duration}',
  noticeFailedExit: 'Background task {id} ({tool}) failed with exit code {code} after {ms, duration}',
  noticeFailed: 'Background task {id} ({tool}) failed after {ms, duration}',
  groupsLabel: 'Tool groups',
  groupsDescription:
    'The tool groups this session can use; * means all. Tool search and background task tools belong to no group and come along with the others',
  groupsUnset:
    'Sessions created on this machine (WebUI, terminal): all groups; other sessions: the groups on by default',
  groupsAll: 'all groups',
  groupsList: '{groups, list}',
  otherGroup: 'Other',
  otherGroupSummary: 'Tools whose plugin names no group',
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
  tools: 'Tools',
  noTools: 'No tools yet',
  name: 'Name',
  alias: 'Name pointing only to it',
  description: 'Description',
  source: 'Source',
  place: 'Place',
  yieldsTo: 'Yields to',
  groups: 'Groups',
  location: 'Location',
  command: 'Command',
  params: 'Parameters',
  delete: 'Delete',
  deleteConfirm: "Delete this tool's whole folder (including scripts)?",
  promote: 'Promote to global',
  toolMissing: 'Tool {name} does not exist',
  readOnly: 'Tool {name} comes from {source} and is read-only',
  notPromotable: 'Tool {name} cannot be promoted: only tools from a project folder can be promoted to global',
  deleted: 'Deleted tool {name}',
  deleteFailed: 'Failed to delete the tool folder {path}: {error}',
  promoted: 'Promoted tool {name} to global',
  promoteFailed: 'Failed to promote tool {name}: {error}',
  status: 'Status',
  summary: 'Summary',
  stateOn: 'On',
  stateOff: 'Off',
  stateSome: 'Partly on',
  toolSwitched:
    '{on, select, on {On, switched on} other {Off, switched off}}{byName, select, yes { (by name)} other {}}',
  toolGrouped: '{on, select, on {On, group on} other {Off, group off}}',
  toolFollows: 'Comes along with other tools',
  groupUnsetAt:
    '{byDefault, select, yes {When unset: on everywhere} other {When unset: on only in sessions created on this machine (WebUI, terminal)}}',
  turnOn: 'On',
  turnOff: 'Off',
  clearSwitch: 'Clear switch',
  inherit: 'Inherit',
  resetDefault: 'Reset to default',
  inheritDescription: 'Clear the tool groups and per-tool switches written at this layer',
  noLayer:
    'This session has no such layer: a child session has only its own layer, and an empty record kept by id or a session whose place has no record yet has no place layer',
  noPlaceLayer:
    'Nothing to list at this layer: a child session has only its own layer, and an empty record kept by id or a session whose place has no record yet has no place layer',
  childOnly: 'Nothing to list at this layer: a child session has only its own layer',
  groupNoBase:
    'Group {group} cannot be switched on its own: when neither this layer nor any above sets tool groups, first choose on or off for "All groups"',
});
