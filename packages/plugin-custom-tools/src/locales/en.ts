import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  displayName: 'User tools',
  maxFileBytesLabel: 'Size limit per file (bytes)',
  maxFileBytesDescription:
    'A tool.yaml over this size is not registered; the tool-authoring tools refuse any file they would write over it.',
  maxOutputSizeLabel: 'Max characters per output stream',
  toolsGroupLabel: 'User tools',
  toolsGroupSummary: 'Command tools written as tool.yaml in the data directory and in projects',
  authoringGroupLabel: 'Tool authoring',
  authoringGroupSummary: 'Create, change, delete and show user tools, promote a project’s tool to global',
  invalidTitle: 'User tool {file} is not registered',
  invalidDetail: 'Fix this file; it is read again and registered at the next turn. Reason: {reason}',
});
