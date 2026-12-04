import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  displayName: 'System sandbox',
  noPlatform: 'This system ({platform}) has no sandbox yet; this version supports macOS only',
  probeFailed:
    'sandbox-exec cannot run ({reason}): it ships with macOS; make sure /usr/bin/sandbox-exec can run, then reload this plugin',
  killed: 'terminated by signal {signal} (including the 5-second timeout)',
  exitCode: 'exit code {code}',
  unavailable: 'The sandbox is unavailable: {reason}',
  notCredential: 'Starting a command in the sandbox requires a credential issued by the reach plugin',
});
