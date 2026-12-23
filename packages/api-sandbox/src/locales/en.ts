import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  created:
    'These appeared, were replaced or were removed while the command was running (possibly by another program). Approve to leave them as they are now; otherwise what appeared is renamed and the original link is restored. {ask}',
  createdReason:
    'Only detectable after the command ended: the sandbox on this system cannot block creation as it happens',
});
