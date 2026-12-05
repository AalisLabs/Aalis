import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  displayName: 'User skills',
  groupLabel: 'Skill authoring',
  groupSummary:
    'Create, change and delete user skills and the files attached to them, promote a project’s skill to global',
});
