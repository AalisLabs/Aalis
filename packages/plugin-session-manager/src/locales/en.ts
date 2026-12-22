import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  displayName: 'Session management',
  scopeReadLabel: 'Read other sessions',
  scopeReadRule:
    'When reading chat history, memories, the relation graph or attachments from other sessions: the session tree this session is in (the child sessions it dispatched and the session that dispatched it included) and sessions in the same place (the same chat window, or the same workspace in the web UI or terminal) are always within scope; in other places, group windows and other multi-party windows follow which types of which platforms are ticked in “Readable sessions”, while one-to-one private windows and the owner’s web UI and terminal sessions are outside scope',
  scopeOperateLabel: 'Act on other sessions',
  scopeOperateRule:
    'The session tree this session is in and sessions in the same place (the same chat window, or the same workspace in the web UI or terminal) are within scope; everything else is outside scope',
  scopeWhere:
    'The “Readable sessions” session setting: global, platform, platform type, place and this session can each set it; only the owner can change it',
  readScopeLabel: 'Readable sessions',
  passiveScopeLabel: 'Sessions brought in automatically',
  allScopesLabel: 'All',
  childrenDeleted: '{count, plural, one {Deleted # child session} other {Deleted # child sessions}}',
  deleteFailed: '{count, plural, one {# error} other {# errors}} while deleting sessions',
  noHoldings:
    'No contribution points service, so what is running under the session can’t be stopped; the session isn’t deleted for now',
  holdingsUnstopped: 'No contribution points service, so what was running under the session wasn’t stopped',
  historyClearFailed: 'Failed to clear the session’s message history: {error}',
  attachmentsLabel: 'Session attachments',
  retentionDaysLabel: 'Attachment retention (days)',
  retentionDaysDescription:
    'Attachments sent, received and produced in sessions are deleted once they are older than this many days, checked at the cleanup interval; 0 turns this off',
  maxTotalMBLabel: 'Attachment total limit (MB)',
  maxTotalMBDescription:
    'When attachments across all sessions add up to more than this many MB, the earliest received are deleted first, checked at the cleanup interval; 0 turns this off',
  intervalHoursLabel: 'Attachment cleanup interval (hours)',
  intervalHoursDescription:
    'How often attachments are cleaned by retention days and the total limit: once on activation, then every this many hours; 1 to 168',
  clearTypeImage: 'Image cache',
  clearTypeAudio: 'Voice cache',
  clearTypeVideo: 'Video cache',
  clearTypeFile: 'File cache',
  kindImage: 'images',
  kindAudio: 'voice messages',
  kindVideo: 'videos',
  kindFile: 'files',
  attachmentsCleared: 'Cleared {kind} from session attachments ({count, plural, one {# file} other {# files}})',
  attachmentsFailed: 'Failed to clear {kind} from session attachments: {error}',
  attachmentsCommandDescription: 'Session attachment maintenance',
  cleanDescription:
    'Delete attachments received in a date range. It covers all sessions; dates are YYYY-MM-DD in local time, and both end days are included; attachments still on the way and files without valid metadata are kept, and session directories left without attachments are removed',
  cleanFrom: 'Start date (YYYY-MM-DD), included',
  cleanTo: 'End date (YYYY-MM-DD), included',
  cleanUsage:
    'Give a start date and an end date, the start no later than the end: {prefix}attachments clean <start date> <end date>. Dates are YYYY-MM-DD in local time, and both end days are included',
  cleaned:
    '{count, plural, one {Deleted # session attachment} other {Deleted # session attachments}} received from {from} to {to}, {bytes, size} in total',
  readme:
    'This directory holds attachments sent, received and produced in session "{title}".\nSession id: {id}\n{hasPlatform, select, yes {Platform: {platform}\n} other {}}Place: {place} ({placeKind, select, window {chat window} other {workspace}})\n\nEach attachment is named "original name.content hash.extension"; the file next to it with the same name plus .json holds its metadata: original name, size, kind, format, where it came from, who sent it and when it was received. This note is rewritten when the session or its place is renamed.\n',
});
