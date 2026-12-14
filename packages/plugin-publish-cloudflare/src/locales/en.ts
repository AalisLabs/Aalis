import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  displayName: 'Cloudflare Pages publishing',
  accountIdLabel: 'Cloudflare account ID',
  accountIdDescription: 'The account that owns the Pages project',
  projectNameLabel: 'Pages project name',
  projectNameDescription: 'An existing Direct Upload project used only for works: each work is one of its branches',
  labelLabel: 'Destination name',
  labelDescription: 'The name shown when several Pages projects are in use',
  apiTokenLabel: 'API token',
  apiTokenDescription:
    'Grants Cloudflare Pages edit permission for this account only. ASCII letters, digits and -._~+/, optionally ending in =; leading and trailing whitespace is removed, none is allowed inside',
  apiBaseLabel: 'API base URL',
  apiBaseDescription: 'Usually left as is; tests point it at a local stand-in. No trailing /',
});
