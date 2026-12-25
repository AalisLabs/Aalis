import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  displayName: 'Message gateway',
  agentUnavailable:
    '[System] The agent service is unavailable or still reloading, so this message was not handled; say it again in a moment. If it keeps happening, use the doctor command to see why.',
  noAdapterNote: '[Delivery report] The last message was not sent: no platform adapter took it.',
});
