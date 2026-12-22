import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  defaultWorkspace: 'Default workspace',
  sessionName: 'Session {t, datetime, short}',
  subtaskName: 'Child session {t, time, short}',
  accessUnknown: "The session's origin cannot be determined, so nothing is read or operated across sessions",
});
