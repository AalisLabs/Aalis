import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  displayName: 'Session management',
  scopeLabel: "Other sessions' content",
  scopeRule:
    'When taking chat history, memories, the relation graph or attachments from other sessions: the session tree this session is in (the subtasks it dispatched and the session that dispatched it included) is always within scope; a one-to-one private window counts only for a turn of the person at its other end alone, and sessions the owner created count for nobody; group windows and other multi-party windows follow “Scope for taking from other sessions”: this session, same platform or all',
  scopeWhere:
    'The “Scope for taking from other sessions” session setting (advanced): global, platform, platform type, place and this session can each set it; only the owner can change it',
  takeScopeLabel: 'Scope for taking from other sessions',
  takeScopeDescription:
    "Which sessions count as in range when this session takes from other sessions (reading history, recent messages, vector recall, relation graph, files and media). It only governs what this session takes; whether other sessions can take from this one depends on their own setting. For tools, in range uses the tool's in-range threshold, out of range uses its regular threshold and asks for approval when that is not met; passive injection (recent messages, vector recall, relation graph injection) only takes what is in range, and private windows also depend on “Passive taking includes private chats”. This session covers only this session and the subtasks it dispatched; same platform covers sessions on the same platform (the terminal client connects through WebUI and shares its platform); all has no limit. When tools take from one-to-one private chats and sessions the owner created, this setting is ignored and they go by whose they are. An invalid value counts as this session",
  takeScopeSession: 'This session',
  takeScopePlatform: 'Same platform',
  takeScopeAll: 'All',
  passiveTakePrivateLabel: 'Passive taking includes private chats',
  passiveTakePrivateDescription:
    'Whether passive taking (recent message injection, passive vector recall, relation graph injection) takes from in-range private windows (one-to-one private chats and sessions the owner created): when on, they are taken; when off, these three take nothing from private windows and still take from groups. Taking that someone asks for (tools) is not affected. An invalid value counts as off',
  childrenDeleted: '{count, plural, one {Deleted # child session} other {Deleted # child sessions}}',
  deleteFailed: '{count, plural, one {# error} other {# errors}} while deleting sessions',
  noHoldings:
    'No contribution points service, so what is running under the session can’t be stopped; the session isn’t deleted for now',
  holdingsUnstopped: 'No contribution points service, so what was running under the session wasn’t stopped',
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
