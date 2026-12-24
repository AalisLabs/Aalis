import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  hintAuth: 'invalid key or no permission',
  hintPayment: 'insufficient balance or payment required',
  hintNotFound: 'wrong model or address',
  hintRateLimit: 'too many requests or quota exhausted',
  hintUpstream: 'upstream service failure',
  apiError: '{provider} API error ({status})',
  apiErrorHint: '{provider} API error ({status}): {hint}',
  upstreamMessage: 'upstream message: {message}',
  seeLogs: 'see the logs for details',
  requestTimeout: '{provider} request timed out: no new output within {seconds} s; you can raise timeout in the config',
  pluginClosed: 'The {provider} plugin was disabled or reloaded; this request was not sent',
  pluginStopped: 'The {provider} plugin was disabled or reloaded; this request was stopped midway',
  unreachable: '{provider} cannot reach the service: check baseUrl and the network; see the logs for details',
  connectionLost: '{provider} lost the connection to the model service midway; see the logs for details',
  notJson: 'The {provider} response is not JSON ({status}); see the logs for details',
  discoveryNotJson: 'the response is not JSON: {excerpt}',
  discoveryNotList:
    'the response is not a model list (it needs a data array whose items each have a string id): {excerpt}',
  discoveryFailed: 'Model discovery failed for {url}: {error}',
  emptyChoices: '{provider} returned empty choices',
  emptyBody: 'The {provider} API returned an empty response body, so the stream cannot be read',
  streamError: '{provider} reported an error in the response stream',
  responseError: '{provider} reported an error in the response',
  brokenOff: '{provider} stopped before finishing this reply, and the provider gave no reason. Try again later',
  outOfResources:
    '{provider} stopped before finishing this reply: the provider ran out of inference resources. Try again later',
  interrupted: '{provider} stopped before finishing this reply: the provider interrupted it. Try again later',
  imagesUnavailable: 'Could not get any of the images ({count} in total); refusing to fall back to a text-only request',
  toolNameClash:
    'Function names sent to {provider} may use only letters, digits, _ and -, up to {limit} characters, and the tools {first} and {second} are both sent as {name}, so the model’s calls could not be told apart; this request was not sent. Rename one of the tools',
  apiKeyRequired: 'required when using the official OpenAI API',
  customModelsRequired: 'required when discoverModels is off',
  noModelsDiscoveryFailed:
    'Could not get the model list, so there are no models to register: check apiKey, baseUrl and the network, then reload this plugin, or list the models to use in customModels. Reason: {error}',
  noModels: 'Connected to {baseUrl} but found no available models; you can list the models to use in customModels',
  modelListMissing: 'The model list has not been fetched yet',
  modelListReloading:
    'The plugin keeps trying in the background, and the models work once it gets the list. Reason: {error}',
  modelListStopped: 'No more automatic tries: fix the cause, then reload this plugin. Reason: {error}',
  refreshNoModels:
    'Connected to {baseUrl} but the model list is empty, so the registered model entries are kept; refresh again once the endpoint has models',
});
