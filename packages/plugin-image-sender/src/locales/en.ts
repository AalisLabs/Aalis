import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  displayName: 'Image sending',
  clearTypeImage: 'Image cache',
  clearTypeAudio: 'Voice cache',
  clearTypeVideo: 'Video cache',
  cleared: 'Cleared copies of sent local files ({count, plural, one {# file} other {# files}})',
  clearFailed: 'Failed to clear copies of sent local files: {error}',
  markupRefused:
    'Media tags in a reply cannot raise an approval card; ones that would ask or fall below the threshold are not sent',
});
