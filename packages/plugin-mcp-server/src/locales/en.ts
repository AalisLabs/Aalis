import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  displayName: 'MCP server',
  portLabel: 'Listening port',
  portDescription:
    'Must be 1-65535; an invalid value is reported as an error and the server does not start. To pause the service, disable this plugin in the plugin list.',
  bindLabel: 'Listening address',
  bindEmpty: 'bind must not be empty',
  tokenLabel: 'Access token',
  tokenDescription:
    'External MCP clients must send it in the header Authorization: Bearer <token>. At least 32 visible ASCII characters with no whitespace; can be generated with openssl rand -hex 32',
  tokenInvalid: 'must be at least 32 visible ASCII characters (no whitespace)',
  toolGroupsLabel: 'Allowed tool groups',
  toolGroupsDescription:
    "An empty list or ['*'] = expose tools of all groups (still subject to “Highest exposed threshold”).",
  maxLevelLabel: 'Highest exposed threshold',
  maxLevelDescription:
    "Only expose tools whose threshold is at most this level; defaults to 0. Owner-only tools (such as tools that touch this computer) are never exposed. Exposed tools are still judged by the caller's level, and tools that need confirmation are refused when called from here",
});
