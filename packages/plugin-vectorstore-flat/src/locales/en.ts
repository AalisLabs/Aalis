import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  displayName: 'Flat vector store',
  pathLabel: 'Storage directory',
  pathDescription: 'Directory for the JSON vector file (storage URI). The old form “data/vectorstore” also works.',
  badShape: 'The vector store file does not contain an array',
  loadFailedTitle: 'The vector store file {uri} could not be read, so its contents were not loaded',
  loadFailedReading:
    'Make sure the root name in the path setting is right and this file can be read, then reload this plugin. Until it is fixed, newly indexed content is not saved; it is indexed again after the reload. Reason: {error}',
  loadFailedContent:
    "Fix this file, then reload this plugin; if you don't want its contents, move it away and reload. Until it is fixed, newly indexed content is not saved; it is indexed again after the reload. Reason: {error}",
});
