import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  displayName: 'Session management',
  takeScopeLabel: 'Scope for taking from other sessions',
  takeScopeDescription:
    'Which sessions original text can be taken from. This session takes only from this session and the subtasks it dispatched; same platform takes only from sessions on the same platform (WebUI and the terminal each count as one platform); all has no limit. An invalid value counts as this session',
  takeScopeSession: 'This session',
  takeScopePlatform: 'Same platform',
  takeScopeAll: 'All',
  childrenDeleted: '{count, plural, one {Deleted # child session} other {Deleted # child sessions}}',
  scopeSession: 'Taking from other sessions is limited to this session',
  scopePlatform: 'Taking from other sessions is limited to the same platform',
  scopeUnknown:
    'Session settings are unavailable, so the scope for taking from other sessions cannot be read; nothing is taken across sessions',
  deleteFailed: '{count, plural, one {# error} other {# errors}} while deleting sessions',
});
