import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  lacking: 'missing service {service} ({trace})',
  failed: '{path} failed: {reason}',
  reasonInLog: 'see the logs for the reason',
  disabled: '{path} is disabled',
  starting: 'waiting for {instance} to start',
  withdrawn: '{path} is running but does not provide {service}',
  unprovided: 'no installed plugin provides it',
  unprovidedVia: '{path} → no installed plugin provides {service}',
  cycle: 'waiting on each other in a cycle: {instances, list}',
  cycleVia: '{path} → waiting on each other in a cycle: {instances, list}',
});
