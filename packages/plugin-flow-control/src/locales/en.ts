import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  displayName: 'Message flow control',
  cooldownSecondsLabel: 'Cooldown after a reply (seconds)',
  rateLimitWindowLabel: 'Rate limit window (seconds, 0 = off)',
  rateLimitMaxRepliesLabel: 'Max replies within the window',
  callLimitWindowLabel: 'Window for counting calls from one person (minutes)',
  callLimitMaxCallsLabel: 'Max calls within the window; further ones count as ordinary messages (0 = no limit)',
  badShape: 'The top level of the mute table is not a JSON object',
  loadFailedTitle: 'The mute table {uri} could not be read, so the mutes in it are not in effect',
  loadFailedDetail:
    "Fix this file (readable, with intact JSON), then reload this plugin; if you don't want the mutes in it, move it away and reload. Until it is fixed, mutes set or lifted only take effect for this run. Reason: {error}",
});
