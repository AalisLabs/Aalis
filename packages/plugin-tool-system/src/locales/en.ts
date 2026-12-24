import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  displayName: 'System tools',
  groupSummary: 'System-level tools: shell commands, file operations, system information and HTTP requests',
  shellLabel: 'Shell tools',
  shellEnabledLabel: 'Enable shell tools',
  maxOutputSizeLabel: 'Max characters per output stream',
  fileLabel: 'File tools',
  fileEnabledLabel: 'Enable file tools',
  maxReadSizeLabel: 'Max read bytes',
  maxSearchBytesLabel: 'Max bytes scanned per search',
  maxWriteSizeLabel: 'Max write bytes',
  systemEnabledLabel: 'Enable system tools',
  httpLabel: 'HTTP tools',
  httpEnabledLabel: 'Enable HTTP tools',
  defaultTimeoutLabel: 'Default timeout (ms)',
  defaultTimeoutDescription:
    "Default timeout of http_request; http_download has no timeout of its own, how long it waits is governed by the tool executor's yield limit",
  maxResponseSizeLabel: 'Max response bytes',
  toolsDescription: 'List all registered machine interaction tools',
  toolsHeading: 'Machine interaction tools:',
  diffDescription: 'Show git status and diff of the working tree',
  diffHeading: 'git working tree: {dir}',
  diffMore: '{count, plural, one {# more line} other {# more lines}} not listed.',
  diffAsk: '{asks}. Run {command}?',
  diffDeclined: 'Not confirmed; nothing was run.',
  diffNoGit:
    'Could not start git: git is not installed on this machine or not on the command PATH, or the current directory {dir} no longer exists.',
});
