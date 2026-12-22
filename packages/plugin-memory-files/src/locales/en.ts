import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  displayName: 'File memory',
  pathLabel: 'Location',
  pathDescription:
    'Storage URI of the directory holding the message and metadata files, such as data:/memory. When empty, data:/memory is used.',
  rangeQueryLimitLabel: 'Range query limit',
  rangeQueryLimitDescription:
    'Maximum messages returned by one range query. Results beyond the limit are cut off silently. This limit does not apply to pages that keep each millisecond together.',
  crossSessionMaxLimitLabel: 'Cross-session query limit',
  crossSessionMaxLimitDescription:
    'Maximum messages a cross-session recent-messages query may return; larger requests are narrowed to this limit',
  pathUnresolvable: 'Cannot resolve the location {uri} (check the path config item): {error}',
  lineUnreadable: 'Line {line} of the message file {file} is not a valid message record',
  fileChanged: 'The message file {file} changed while it was being updated; this update was not written',
  halfLineLeft:
    'Appending to the message file {file} failed partway ({error}), and restoring its original length failed too ({truncateError}): it may end with half a line, which has to be deleted before this conversation can be read or written again',
  metadataUnreadable: 'Cannot read metadata {namespace}/{key} (file {file}): {reason}',
  notJsonObject: 'the content is not a JSON object',
  dataMissing: 'data is missing',
  dataNotObject: 'data is not an object',
});
