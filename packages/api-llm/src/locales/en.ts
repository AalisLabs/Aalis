import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  withCause: '{error} ← {detail}',
  incompleteStream: 'The model response stream is incomplete or missing its end marker',
  levelOff: 'Off',
  levelOn: 'On',
  levelMinimal: 'Minimal',
  levelLow: 'Low',
  levelMedium: 'Medium',
  levelHigh: 'High',
  levelXhigh: 'Extra high',
  levelMax: 'Max',
  levelRepeated: 'The thinking level “{level}” is listed twice',
  defaultNotListed: 'The default level “{level}” is not among the thinking levels ({levels})',
  backgroundNotListed: 'The background level “{level}” is not among the thinking levels ({levels})',
  noSuchLevel: 'Model {model} has no thinking level “{level}”',
  badModelRef: 'must be an object with provider and model, both non-empty strings',
  imageStatus: 'The image request was answered with {status}',
  imageEmpty: 'The image response is empty',
  imageTooLarge: 'The image is larger than the limit of {max} bytes',
  retryWaiting: 'Lost the connection to the model; retry {n} in {seconds} s',
  retryRecovered: 'Connection to the model restored',
  retryFailed: 'Retry {n} failed',
  retryStopped: 'Retrying stopped',
});
