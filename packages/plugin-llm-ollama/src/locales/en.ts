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
  thinkingRejected:
    'this request sent thinking fields for level “{level}”: if model {model} does not take thinking fields, give it capabilities without thinking in the per-model capability overrides; if it only rejects this value, edit the thinking levels',
  baseUrlLabel: 'Ollama URL',
  baseUrlDescription: 'HTTP address of the local Ollama service',
  customModelsLabel: 'Custom models',
  customModelsDescription:
    'Model names added by hand (one per line or comma-separated), for models missing from the discovered list. Names that duplicate discovered models are flagged so you can remove them.',
  discoverModelsLabel: 'Discover models',
  discoverModelsDescription:
    'Query Ollama for installed models at startup; the WebUI can refresh them later. Turn it off when the service has no model list; only custom models (then required) are used and refreshing is not available.',
  modelCapabilitiesLabel: 'Per-model capability overrides',
  modelCapabilitiesDescription:
    'Capabilities per model, taking precedence over automatic detection; a listed model gets the capabilities written here plus the adapter default capabilities. Without tool_calling it gets no tools; without streaming its replies are not streamed.\nFormat: <modelId>: <cap1>,<cap2>,..., one per line. For example: nemotron3:33b: chat,tool_calling,streaming,vision',
  providerCapabilitiesLabel: 'Adapter default capabilities',
  providerCapabilitiesDescription:
    'Models whose capabilities cannot be detected get chat, tool_calling and streaming; capabilities written here are added to them, and to models with a per-model override. Comma-separated, usually left empty; filling it in may label models with capabilities they lack. For example: vision',
  timeoutLabel: 'Idle timeout (s)',
  timeoutDescription:
    'How long without new output counts as a timeout; steady output (thinking included) never times out, and a non-streaming request must receive the whole reply within this time. Raise it for large models, long contexts or long tool arguments. 0 = no limit.',
  temperatureLabel: 'Temperature',
  temperatureDescription: '0-2; higher is more random',
  maxTokensLabel: 'Max tokens',
  maxTokensDescription:
    'Maximum tokens generated per reply (num_predict), thinking included for models that think; must be a positive integer, otherwise the instance goes into error. It shares the context window with the system prompt, tools and history: the more it takes, the less is left for them',
  contextLengthLabel: 'Context length',
  contextLengthDescription:
    "Size of the model's context window. Only native requests include num_ctx. Audio requests use the compatibility endpoint. Larger windows require more memory. If loading fails for lack of memory, reduce the window. Adjust the reply limit separately with maxTokens",
  keepAliveLabel: 'Model keep-alive',
  keepAliveDescription:
    'How long the model stays in GPU memory, with a unit, such as 5m, 1h or 1h30m; 0 unloads it immediately and a negative duration (such as -1m) keeps it loaded. Numbers without a unit (such as -1 or 3600) are not accepted, otherwise the instance goes into error',
  thinkingLevelsLabel: 'Thinking levels',
  thinkingLevelsDescription:
    'Comma-separated, from lightest to deepest; each is the value sent as Ollama’s think: off and on turn it off and on, any other value is sent as is (such as low, medium and high for gpt-oss). Only for models whose capabilities include thinking. The session setting “Thinking” picks from these. Leave it empty for no adjustable level; requests then carry no think.',
  thinkingDefaultLabel: 'Default level',
  thinkingDefaultDescription:
    'Used when the session setting “Thinking” is unset or set to a level not among the thinking levels; must be one of the thinking levels, otherwise the instance goes into error. Not used when the thinking levels are empty.',
  thinkingBackgroundLabel: 'Background level',
  thinkingBackgroundDescription:
    'Used by background mechanical tasks such as summaries, session titles, information extraction and image recognition; must be one of the thinking levels, otherwise the instance goes into error. Not used when the thinking levels are empty.',
  requestTimeout: 'Ollama request timed out: no new output within {seconds} s; you can raise timeout in the config',
  pluginClosed: 'The Ollama plugin was disabled or reloaded; this request was not sent',
  pluginStopped: 'The Ollama plugin was disabled or reloaded; this request was stopped midway',
  unreachable: 'Ollama cannot reach the service: check baseUrl and the network; see the logs for details',
  connectionLost: 'Ollama lost the connection to the model service midway; see the logs for details',
  notJson: 'The Ollama response is not JSON ({status}); see the logs for details',
  discoveryNotJson: 'the response is not JSON: {excerpt}',
  discoveryNotList:
    'the response is not a model list (it needs a models array whose items each have a string name): {excerpt}',
  discoveryFailed: 'Model discovery failed for {url}: {error}',
  probeFailed: 'Could not ask for the model capabilities at {url}, using the default capabilities for now: {error}',
  emptyBody: 'The Ollama API returned an empty response body, so the stream cannot be read',
  streamError: 'Ollama reported an error in the response stream',
  responseError: 'Ollama reported an error in the response',
  imagesUnavailable: 'Could not get any of the images ({count} in total); refusing to fall back to a text-only request',
  audioDataUrlOnly:
    "Ollama's compatible API only accepts audio as data:audio/<format>;base64, (the plugin does not read local paths or links)",
  audioFormatUnsupported: "Ollama's compatible API does not accept {format} audio",
  customModelsRequired: 'required when discoverModels is off',
  noModelsDiscoveryFailed:
    'Could not get the Ollama model list, so there are no models to register: make sure Ollama is running and baseUrl is right, then reload this plugin, or list the models to use in customModels. Reason: {error}',
  noModels:
    'Ollama is connected at {baseUrl} but found no available models; download one with ollama pull first, or list the models to use in customModels',
  noChatModels:
    'Ollama is connected at {baseUrl} but has no usable chat model: none of {models} reports the chat capability (embedding models, for example); download a chat model with ollama pull first',
  refreshNoModels:
    'Ollama is connected at {baseUrl} but the model list has no chat model, so the registered model entries are kept; download a chat model with ollama pull, then refresh again',
});
