import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  displayName: 'Image generation',
  groupSummary: 'Draw photos and illustrations with an image model, or edit images from the session',
  modelLabel: 'Model',
  modelDescription:
    'Name of the image model. It has to support the OpenAI image API (images/generations and images/edits).',
  qualityLabel: 'Quality',
  qualityDescription:
    'Passed to the provider as is, for example low, medium or high; higher costs more and takes longer. When left empty it is not sent and the provider decides.',
});
