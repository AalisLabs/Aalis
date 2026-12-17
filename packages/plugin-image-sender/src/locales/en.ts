import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  displayName: 'Image sending',
  groupLabel: 'Send files',
  groupSummary: 'Send images, audio, video and files, with a look at images before sending',
  markupRefused:
    'Media tags in a reply cannot raise an approval card; ones that would ask or fall below the threshold are not sent',
});
