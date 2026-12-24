import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  displayName: 'Rewind checkpoints',
  rootDirLabel: 'Storage directory',
  rootDirDescription: 'Where checkpoints are stored, as a storage URI; data:/checkpoints by default.',
  maxFileSizeLabel: 'Per-file size limit (bytes)',
  maxFileSizeDescription: 'Files larger than this get no content snapshot and are only recorded as skipped.',
  keepSessionsLabel: 'Sessions to keep',
  keepSessionsDescription:
    'At most this many sessions keep checkpoints; after each turn is committed, those beyond this whose latest commit is oldest are deleted. 0 means no limit.',
  keepTurnsLabel: 'Turns to keep per session',
  keepTurnsDescription:
    'At most this many turns of checkpoints are kept per session; beyond it the oldest turns are deleted (with their backups), so only the most recent turns can be rewound. A turn that only talked still counts. 0 means no limit.',
  coverageLabel: 'Sessions with checkpoints',
  coverageDescription:
    "Which sessions get checkpoints for their turns; rewind relies on them. “By audience” only records in sessions whose audience is just you (WebUI, the terminal and your own private chats); group chats and other people's private chats are not recorded.",
  coverageOff: 'Off',
  coverageOwnerOnly: 'By audience (when it is just you)',
  coverageAll: 'On',
  rootDirNotUri: 'plugin-checkpoint config error: rootDir is not a storage URI; write it as <root>:/<path>',
  clearType: 'Checkpoints (conversation rewind saves)',
  clearedAll: 'Cleared all checkpoints ({count, plural, one {# session} other {# sessions}})',
  clearedSession: 'Cleared the checkpoints of this session ({count, plural, one {# turn} other {# turns}})',
  noneInSession: 'This session has no checkpoints',
  clearFailed: 'Clearing checkpoints failed: {error}',
  clearAllFailed: 'Checkpoints of {count, plural, one {# session} other {# sessions}} were not deleted',
  notSnapshotUnreadable: 'Not snapshotted (the original file could not be read; cannot be rewound)',
  notSnapshotDirectory: 'Not snapshotted (a directory, or reading failed)',
  notSnapshotSymlink:
    'Not snapshotted (this is a link; once deleted, rewinding does not bring it back, so recreate it by hand if needed)',
  tooLarge: 'File too large ({size} > {max})',
  movedThenGone: 'It was moved and is no longer there; without a backup it cannot be restored',
  movedThenChanged: 'It was moved and then changed; without a backup its original content cannot be restored',
  notSeen: 'It could not be examined when the turn ended; without a backup it may not be in its original state',
  originTaken: 'Something else is at its original location and was not overwritten',
  changedInside:
    'Not moved back, still at {at}: something inside it or inside its original place was changed later or could not be compared',
  notWritten: 'Not written back: something inside its original place was changed later or could not be compared',
  backupGone: 'Its backup is gone, so it cannot be restored',
  backupNotStored: 'The file was not touched: its backup was not saved. The log has the reason',
  foreignLarge:
    'A command replaced or changed it, and it is too large to back up, so it was neither overwritten nor deleted',
  parked: 'It couldn’t go back where it was, and the place it was moved from is taken too, so it stays here',
  parentAway: 'Not written back: the parent directory was not moved back and is still at {at}',
  behindLink: 'A parent directory was replaced by a link, so nothing was changed through it',
  noCheckpoint: 'The checkpoint does not exist',
  noCredential: 'Not written back: no reach credential from whoever is rewinding',
  deleteMessagesFailed: 'Deleting messages failed: {error}',
  messagesNotCaptured:
    "This turn's messages were not captured when it was committed; the conversation was not rolled back",
  alreadyRewound: "This turn's files have already been rewound; undo the last rewind first",
  rewinding: 'This session is already being rewound or undone',
  missedFiles:
    'The checkpoint plugin was disabled or reloaded during this turn; files that tools changed after that were not recorded and were not rewound',
  missedStates:
    'The checkpoint plugin was disabled or reloaded during this turn; state changed after that, such as the to-do list, was not recorded and was not rewound',
  noUndo: 'There is no rewind to undo',
  turnSaid: 'the turn “{said}”',
  turnAt: 'the turn at {at, datetime, short}',
  undoFirst:
    'Undo the rewind of {turn} first: it was rewound later and changed some of the same places. Nothing was changed this time',
  rollbackFirst:
    'Only one version can be kept of the places that both this and {turn} changed, and that turn’s version is there now; the one you are undoing is not lost. To switch, rewind the files of {turn} first, then undo this again. Nothing was changed this time',
  undoNotSaved: 'The files were rewound, but the undo record was not saved, so this rewind cannot be undone: {error}',
  undoNotCleared: 'The rewind was undone, but its undo record was not removed from the manifest: {error}',
  chatNotRewound: 'The checkpoint plugin is shutting down; the conversation was not rewound',
  stateNotRestored: "This conversation's state, such as its summary and to-do list, could not be written back: {error}",
  stateGone: 'the plugin that keeps this state was disabled',
  rangeTargetIncomplete: 'The target turn has no complete checkpoint',
  rangeTargetGone: 'The target input is no longer in history',
  rangeIncomplete: 'The range checkpoint is incomplete, or the preview has expired',
  rangePreviewExpired: 'The range preview has expired',
  rangeHistoryChanged: 'History changed during the range rewind',
  rangeUndoUnsafe: 'Rewound history has changed; undo would be unsafe',
});
