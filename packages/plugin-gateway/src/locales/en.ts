import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  displayName: 'Message gateway',
  agentUnavailable: '[System] No agent service; check the plugin configuration, or use the doctor command to see why.',
  noAdapterNote: '[Delivery report] The last message was not sent: no platform adapter took it.',
});
