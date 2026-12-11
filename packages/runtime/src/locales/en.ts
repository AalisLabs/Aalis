import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  configFile: 'config file',
  secretsFile: 'secrets file',
  yamlSyntax: 'syntax error',
  yamlPosition: '{code} (line {line}, column {col})',
  saveRefused:
    'The {file} has external changes that have not taken effect yet; this save was refused so they are not overwritten ({path})',
});
