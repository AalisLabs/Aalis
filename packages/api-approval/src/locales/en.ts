import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  serviceAbsent: 'No approval service',
  settledUnqualified: 'The requester cannot approve it',
  settledAbsent: 'Nobody present',
  settledSubtask: 'No approval cards inside child sessions',
  settledTimeout: 'Timed out',
  settledNextMessage: 'Another message came in while the card was waiting',
  settledSettingsChanged: 'The session’s access tier, approval settings or permissions changed',
  settledTurnEnded: 'The call was stopped',
  settledShutdown: 'Approval service stopped',
});
