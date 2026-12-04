import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  baseUrlInvalid: 'baseUrl is not a valid URL; write it as a full address, such as https://api.deepseek.com',
  baseUrlQuery:
    'baseUrl cannot contain a query string or fragment (anything after ? or #): the plugin appends paths to it',
  baseUrlCredentials: 'baseUrl cannot contain a user name or password (user:pass@); put the key in apiKey',
  withCause: '{error} ← {detail}',
  hintAuth: 'invalid key or no permission',
  hintPayment: 'insufficient balance or payment required',
  hintNotFound: 'wrong model or address',
  hintRateLimit: 'too many requests or quota exhausted',
  hintUpstream: 'upstream service failure',
  apiError: '{provider} API error ({status})',
  apiErrorHint: '{provider} API error ({status}): {hint}',
  upstreamMessage: 'upstream message: {message}',
  seeLogs: 'see the logs for details',
  thinkingRejected:
    'this request sent thinking fields for level “{level}”: if model {model} does not take thinking fields, give it capabilities without thinking in the per-model capability overrides; if it only rejects this value, edit the thinking levels',
  apiKeyDescription: 'DeepSeek API key',
  baseUrlLabel: 'API URL',
  baseUrlDescription:
    'Full prefix of the API endpoint (the official one has no version segment); the plugin only appends /chat/completions and /models to it',
  customModelsLabel: 'Custom models',
  customModelsDescription:
    'Model names added by hand (one per line or comma-separated), for models missing from the discovered list. Names that duplicate discovered models are flagged so you can remove them.',
  discoverModelsLabel: 'Discover models',
  discoverModelsDescription:
    'Query the service for available models at startup. Turn it off when the service has no model list; only custom models are then used, and they are required.',
  modelCapabilitiesLabel: 'Per-model capability overrides',
  modelCapabilitiesDescription:
    'Capabilities per model. A model not listed gets chat, tool_calling, streaming and thinking; a listed model gets the capabilities written here; both also get the adapter default capabilities. A model that does not take thinking fields is written without thinking, and no thinking fields are sent to it; a model that can see images must be written with vision.\nFormat: <modelId>: <cap1>,<cap2>,..., one per line. For example: deepseek-chat: chat,tool_calling,streaming\nAvailable capabilities: chat / tool_calling / vision / streaming / thinking and so on.',
  providerCapabilitiesLabel: 'Adapter default capabilities',
  providerCapabilitiesDescription:
    'Capabilities added to every model, comma-separated. For example: chat,tool_calling,streaming',
  timeoutLabel: 'Idle timeout (s)',
  timeoutDescription:
    'How long without new output counts as a timeout; steady output (thinking included) never times out, and a non-streaming request must receive the whole reply within this time. 0 = no limit.',
  temperatureLabel: 'Temperature',
  temperatureDescription: '0-2; higher is more random',
  maxTokensLabel: 'Max tokens',
  maxTokensDescription:
    'Maximum tokens generated per reply; must be a positive integer, otherwise the instance goes into error',
  contextLengthLabel: 'Context length',
  contextLengthDescription: "Size of the model's context window",
  strictToolCallsLabel: 'Strict tool calls',
  strictToolCallsDescription:
    'When on, every tool definition uses strict mode, so the arguments the model gives strictly follow the JSON Schema.',
  forceJsonOutputLabel: 'Force JSON output',
  forceJsonOutputDescription:
    "When on, requests without tools ask the model for JSON output, for use with a persona card's output format. The system prompt must contain the word json.",
  thinkingLevelsLabel: 'Thinking levels',
  thinkingLevelsDescription:
    'Comma-separated, from lightest to deepest; each is the value sent to DeepSeek: off turns thinking off; on turns it on without naming an effort; any other value turns thinking on and is sent as reasoning_effort (the official API takes low, high and max). The session setting “Thinking” picks from these. Leave it empty for no adjustable level; requests then carry no thinking fields.',
  thinkingDefaultLabel: 'Default level',
  thinkingDefaultDescription:
    'Used when the session setting “Thinking” is unset or set to a level not among the thinking levels; must be one of the thinking levels, otherwise the instance goes into error. Not used when the thinking levels are empty.',
  thinkingBackgroundLabel: 'Background level',
  thinkingBackgroundDescription:
    'Used by background mechanical tasks such as summaries, session titles, information extraction and image recognition; must be one of the thinking levels, otherwise the instance goes into error. Not used when the thinking levels are empty.',
  requestTimeout: 'DeepSeek request timed out: no new output within {seconds} s; you can raise timeout in the config',
  pluginClosed: 'The DeepSeek plugin was disabled or reloaded; this request was not sent',
  pluginStopped: 'The DeepSeek plugin was disabled or reloaded; this request was stopped midway',
  unreachable: 'DeepSeek cannot reach the service: check baseUrl and the network; see the logs for details',
  connectionLost: 'DeepSeek lost the connection to the model service midway; see the logs for details',
  notJson: 'The DeepSeek response is not JSON ({status}); see the logs for details',
  discoveryNotJson: 'the response is not JSON: {excerpt}',
  discoveryNotList:
    'the response is not a model list (it needs a data array whose items each have a string id): {excerpt}',
  discoveryFailed: 'Model discovery failed for {url}: {error}',
  emptyChoices: 'DeepSeek returned empty choices',
  emptyBody: 'The DeepSeek API returned an empty response body, so the stream cannot be read',
  imagesUnavailable: 'Could not get any of the images ({count} in total); refusing to fall back to a text-only request',
  customModelsRequired: 'required when discoverModels is off',
  noModelsDiscoveryFailed:
    'Could not get the model list, so there are no models to register: check apiKey, baseUrl and the network, then reload this plugin, or list the models to use in customModels. Reason: {error}',
  noModels: 'Connected to {baseUrl} but found no available models; you can list the models to use in customModels',
});
