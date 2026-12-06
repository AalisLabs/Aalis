import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  displayName: 'File memory',
  pathLabel: 'Location',
  pathDescription:
    'Storage URI of the directory holding the message and metadata files, such as data:/memory. When empty, data:/memory is used.',
  rangeQueryLimitLabel: 'Range query limit',
  rangeQueryLimitDescription:
    'Maximum messages returned by one range query (such as context-window expansion for vector recall). Results beyond the limit are cut off silently',
  crossSessionMaxLimitLabel: 'Cross-session query limit',
  crossSessionMaxLimitDescription:
    'Maximum messages a cross-session recent-messages query may return; larger requests are narrowed to this limit',
  pathUnresolvable: 'Cannot resolve the location {uri} (check the path config item): {error}',
  lineUnreadable: 'Line {line} of the message file {file} is not a JSON object with a numeric timestamp',
  fileChanged: 'The message file {file} changed while it was being updated; this update was not written',
  metadataFileUnreadable: 'The metadata file {file} is not a JSON object',
  metadataUnreadable: 'The data of metadata {namespace}/{key} is not an object',
});
