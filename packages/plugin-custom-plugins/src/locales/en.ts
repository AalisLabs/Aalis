import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  displayName: 'Plugins in the data directory',
  noDirectorySource:
    'The host’s plugin source cannot load plugins from a directory outside the install set (no addDirectory), so this plugin cannot work',
});
