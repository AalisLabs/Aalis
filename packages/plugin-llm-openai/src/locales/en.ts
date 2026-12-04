import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  baseUrlInvalid: 'baseUrl is not a valid URL; write it as a full address, such as https://api.openai.com/v1',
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
    'this request sent thinking fields for level “{level}”: if model {model} does not take thinking fields, give it capabilities without thinking in the per-model capability overrides; if it only rejects this value, edit the thinking levels, or switch the thinking level format',
  apiKeyDescription: 'OpenAI API key (may be left empty for local services)',
  baseUrlLabel: 'API URL',
  baseUrlDescription:
    "Write it up to the version segment, such as https://api.openai.com/v1; the plugin appends /chat/completions and /models. Any compatible service's address works too.",
  customModelsLabel: 'Custom models',
  customModelsDescription:
    'Model names added by hand (one per line or comma-separated), for models missing from the discovered list. Names that duplicate discovered models are flagged so you can remove them.',
  discoverModelsLabel: 'Discover models',
  discoverModelsDescription:
    'Query the service for available models at startup; the WebUI can refresh them later. Turn it off when the service has no model list; only custom models (then required) are used and refreshing is not available.',
  modelCapabilitiesLabel: 'Per-model capability overrides',
  modelCapabilitiesDescription:
    'Capabilities per model. A model not listed gets chat, tool_calling, streaming and thinking; a listed model gets the capabilities written here; both also get the adapter default capabilities. A model that does not take thinking fields is written without thinking, and no thinking fields are sent to it; a model that can see images must be written with vision.\nFormat: <modelId>: <cap1>,<cap2>,..., one per line. For example: gpt-4o: chat,tool_calling,streaming,vision\nAvailable capabilities: chat / tool_calling / vision / streaming / thinking and so on.',
  providerCapabilitiesLabel: 'Adapter default capabilities',
  providerCapabilitiesDescription:
    'Capabilities added to every model, comma-separated. For example: chat,tool_calling,streaming',
  timeoutLabel: 'Idle timeout (s)',
  timeoutDescription:
    'How long without new output counts as a timeout; steady output never times out, and a non-streaming request must receive the whole reply within this time. Raise it when the model does not stream its thinking or the input is long. 0 = no limit.',
  temperatureLabel: 'Temperature',
  temperatureDescription:
    "0-2; higher is more random. Left empty, no temperature is sent, not even one a background task puts in its own request, and the endpoint's default applies; once set, a request that carries its own temperature is sent with it and the others use this value. OpenAI's official reasoning models only accept the default temperature, so leave it empty.",
  maxTokensLabel: 'Max tokens',
  maxTokensDescription:
    'Maximum tokens generated per reply; must be a positive integer, otherwise the instance goes into error',
  maxTokensParamLabel: 'Output limit field',
  maxTokensParamDescription:
    "The field “Max tokens” is written to. Most compatible endpoints take max_tokens; OpenAI's official reasoning models only take max_completion_tokens.",
  contextLengthLabel: 'Context length',
  contextLengthDescription: "Size of the model's context window",
  thinkingParamLabel: 'Thinking level format',
  thinkingParamEffort: 'reasoning_effort: the level is sent as is (official OpenAI and most compatible endpoints)',
  thinkingParamThinking:
    'thinking.type: off turns thinking off and on turns it on; any other value turns it on and is sent as reasoning_effort (DeepSeek-style endpoints or relays)',
  thinkingParamDescription:
    'How the thinking level is written into requests. When switching formats, change the thinking levels, default level and background level together: the thinking.type format usually uses off, on, with default on and background off.',
  thinkingLevelsLabel: 'Thinking levels',
  thinkingLevelsDescription:
    'Comma-separated, from lightest to deepest; each is the value sent to the endpoint, written into the request in the thinking level format. The session setting “Thinking” picks from these. Leave it empty for no adjustable level; requests then carry no thinking fields.',
  thinkingDefaultLabel: 'Default level',
  thinkingDefaultDescription:
    'Used when the session setting “Thinking” is unset or set to a level not among the thinking levels; must be one of the thinking levels, otherwise the instance goes into error. Not used when the thinking levels are empty.',
  thinkingBackgroundLabel: 'Background level',
  thinkingBackgroundDescription:
    'Used by background mechanical tasks such as summaries, session titles, information extraction and image recognition; must be one of the thinking levels, otherwise the instance goes into error. Not used when the thinking levels are empty.',
  requestTimeout: 'LLM request timed out: no new output within {seconds} s; you can raise timeout in the config',
  pluginClosed: 'The LLM plugin was disabled or reloaded; this request was not sent',
  pluginStopped: 'The LLM plugin was disabled or reloaded; this request was stopped midway',
  unreachable: 'LLM cannot reach the service: check baseUrl and the network; see the logs for details',
  connectionLost: 'LLM lost the connection to the model service midway; see the logs for details',
  notJson: 'The LLM response is not JSON ({status}); see the logs for details',
  discoveryNotJson: 'the response is not JSON: {excerpt}',
  discoveryNotList:
    'the response is not a model list (it needs a data array whose items each have a string id): {excerpt}',
  discoveryFailed: 'Model discovery failed for {url}: {error}',
  emptyChoices: 'LLM returned empty choices',
  emptyBody: 'The LLM API returned an empty response body, so the stream cannot be read',
  imagesUnavailable: 'Could not get any of the images ({count} in total); refusing to fall back to a text-only request',
  apiKeyRequired: 'required when using the official OpenAI API',
  customModelsRequired: 'required when discoverModels is off',
  noModelsDiscoveryFailed:
    'Could not get the model list, so there are no models to register: check apiKey, baseUrl and the network, then reload this plugin, or list the models to use in customModels. Reason: {error}',
  noModels: 'Connected to {baseUrl} but found no available models; you can list the models to use in customModels',
});
