import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  displayName: 'Chat approval',
  request: 'Needs approval: {tool}',
  approverOwner: 'Who can approve: only the owner',
  approverLevel: 'Who can approve: level {level, number} or above',
  reason: 'Reason: {value}',
  asks: 'Requested access: {value}',
  factCommand: 'Command: {value}',
  factCwd: 'Directory: {value}',
  factFile: 'File: {value}',
  factPatch: 'Changes: {value}',
  factParams: 'Parameters: {value}',
  clipped: '{head}…({count, plural, one {# character} other {# characters}} omitted)…{tail}',
  howToAnswer:
    'This approval card expires in {seconds, plural, one {# second} other {# seconds}}. Reply “approve” to approve it; anything else counts as a denial.',
  howToAnswerGroup:
    'This approval card expires in {seconds, plural, one {# second} other {# seconds}}. Quote this card or @ me and reply “approve” to approve it; anything else that calls on me counts as a denial.',
  approveTurn: 'Reply “approve turn” and I will not ask again for this tool in this turn.',
  alreadySettled: 'This approval has already been handled.',
  answerRefused: '"{word}" from {who} did not take effect: {reason}',
  wordApprove: 'approve',
  wordApproveTurn: 'approve turn',
  unqualifiedOwner:
    'The requester cannot approve this, so it has been denied. It needs the owner: the owner can approve it in the web UI, or reply "approve" to the card here.',
  unqualifiedLevel:
    'The requester cannot approve this, so it has been denied. It needs someone at level {level, number} or above to reply "approve" to the card.',
  expired: 'The approval card for {tool} has expired, so it was not run.',
  cancelled: 'The approval for {tool} has been cancelled.',
  closed: 'The approval for {tool} can no longer be answered here.',
});
