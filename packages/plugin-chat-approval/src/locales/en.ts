import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  displayName: 'Chat approval',
  request: 'Needs approval: {tool}',
  asker: 'Asked by: {who}',
  askerSeveral: 'Asked by: several people in this turn',
  approverOwner: 'Who can approve: only the owner',
  approverLevel: 'Who can approve: level {level, number} or above',
  reason: 'Reason: {value}',
  asks: 'Requested access: {value}',
  subtask: 'Subtask: {chain}',
  chainStep: '{head} › {tail}',
  factCommand: 'Command: {value}',
  factCwd: 'Directory: {value}',
  factFile: 'File: {value}',
  factPatch: 'Changes: {value}',
  factParams: 'Parameters: {value}',
  clipped: '{head}…({count, plural, one {# character} other {# characters}} omitted)…{tail}',
  howToAnswer:
    'Anyone who can approve may quote this message and reply “approve”{turn, select, yes { or “approve turn” (no more asking for this tool in this turn)} other {}}, or “deny” followed by a reason; the person who asked can reply “deny” to withdraw it. It expires if there is no answer within {minutes, plural, one {# minute} other {# minutes}}.',
  howToAnswerSeveral:
    'Anyone who can approve may quote this message and reply “approve”{turn, select, yes { or “approve turn” (no more asking for this tool in this turn)} other {}}, or “deny” followed by a reason. It expires if there is no answer within {minutes, plural, one {# minute} other {# minutes}}.',
  answerElsewhere: 'This approval cannot be answered here; handle it in the WebUI or the terminal.',
  alreadySettled: 'This approval has already been handled.',
  answerRefused: '"{word}" from {who} did not take effect: {reason}',
  wordApprove: 'approve',
  wordApproveTurn: 'approve turn',
  wordDeny: 'deny',
  unqualifiedOwner:
    'The requester cannot approve this, so it has been denied. It needs the owner: the owner can approve it in the web UI, or reply "approve" to the card here.',
  unqualifiedLevel:
    'The requester cannot approve this, so it has been denied. It needs someone at level {level, number} or above to reply "approve" to the card.',
  expired: 'The approval for {tool} has expired.',
  cancelled: 'The approval for {tool} has been cancelled.',
  closed: 'The approval for {tool} can no longer be answered here.',
});
