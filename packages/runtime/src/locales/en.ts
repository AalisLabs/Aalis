import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  configFile: 'config file',
  secretsFile: 'secrets file',
  configHeader:
    'Whole-line comments between config lines are generated from the description of each item and are rewritten on save; put your own notes at the end of a line (key: value  # note)',
  yamlSyntax: 'syntax error',
  yamlPosition: '{code} (line {line}, column {col})',
  yamlInexactInteger: 'The integer at {path} cannot be represented exactly; quote it to keep it as written',
  saveRefused:
    'The {file} has external changes that have not taken effect yet; this save was refused so they are not overwritten ({path})',
});
