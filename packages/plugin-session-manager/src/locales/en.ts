import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  displayName: 'Session management',
  takeScopeLabel: 'Scope for taking from other sessions',
  takeScopeDescription:
    "Which sessions count as in range when taking from other sessions: in range uses the tool's in-range threshold, out of range uses its regular threshold and asks for approval when that is not met. This session covers only this session and the subtasks it dispatched; same platform covers sessions on the same platform (the terminal client connects through WebUI and shares its platform); all has no limit. One-to-one private chats and sessions the owner created ignore this setting and go by whose they are. An invalid value counts as this session",
  takeScopeSession: 'This session',
  takeScopePlatform: 'Same platform',
  takeScopeAll: 'All',
  childrenDeleted: '{count, plural, one {Deleted # child session} other {Deleted # child sessions}}',
  deleteFailed: '{count, plural, one {# error} other {# errors}} while deleting sessions',
});
