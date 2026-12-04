import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  hostPath: 'Enter a storage URI here (<root>:/<path>, e.g. {example}), not a local path “{path}”',
});
