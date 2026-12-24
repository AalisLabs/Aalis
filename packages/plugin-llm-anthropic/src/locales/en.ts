import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  hintAuth: 'invalid key or no permission',
  hintPayment: 'insufficient balance or payment required',
  hintNotFound: 'wrong model or address',
  hintRateLimit: 'too many requests or quota exhausted',
  hintUpstream: 'upstream service failure',
  apiError: 'Anthropic API error ({status})',
  apiErrorHint: 'Anthropic API error ({status}): {hint}',
  streamError: 'Anthropic reported an error mid-reply ({type})',
  schemaFailed:
    'Anthropic could not finish this reply: the tool arguments did not match the required format, so the whole reply was discarded. Try again; if this keeps happening, switch to another model',
  upstreamMessage: 'upstream message: {message}',
  seeLogs: 'see the logs for details',
  thinkingRejected:
    'if the thinking fields were what got rejected (this request sent them for level “{level}”): when model {model} does not take them, give it capabilities without thinking in the per-model capability overrides; when it only rejects this value, edit the thinking levels',
  apiKeyDescription: 'Anthropic API key',
  baseUrlLabel: 'API URL',
  baseUrlDescription:
    'Service address without a version segment; the plugin appends /v1/messages and /v1/models/<model> to it. Through a relay, write the relay’s address (it must accept the key as Authorization: Bearer)',
  modelsLabel: 'Models',
  modelsDescription: 'Model ids to use, one per line or comma-separated',
  modelCapabilitiesLabel: 'Per-model capability overrides',
  modelCapabilitiesDescription:
    'Capabilities per model; a model listed here gets exactly these. Other models follow the Models API report (vision, thinking), or chat, tool_calling, streaming and thinking when there is no report. Without tool_calling a model gets no tools; without streaming its replies show only once complete. Without the thinking capability, the plugin omits thinking, output_config.effort and the thinking-binding-controls-2026-08-01 beta. The service decides whether and how deeply to think. List vision for models that can see images.\nFormat: <modelId>: <cap1>,<cap2>,..., one per line, e.g. claude-opus-5-5: chat,tool_calling,streaming,vision,thinking\nAvailable capabilities: chat / tool_calling / vision / streaming / thinking, etc.',
  timeoutLabel: 'Idle timeout (seconds)',
  timeoutDescription:
    'How long without new generated content counts as a timeout; continuous output (including thinking) does not. chat counts the same way. 0 means no limit.',
  maxTokensLabel: 'Max tokens',
  maxTokensDescription:
    'Most tokens a single reply may generate when the Models API does not report the model’s output limit; must be a positive integer, otherwise the instance goes into error',
  contextLengthLabel: 'Context length',
  contextLengthDescription: 'Used when the Models API does not report the model’s context window',
  thinkingLevelsLabel: 'Thinking levels',
  thinkingLevelsDescription:
    'Comma-separated, shallow to deep, written as the thinking effort sent to the model service (output_config.effort; the official values are low, medium, high, xhigh and max, and models support different ones). The session setting “Thinking” picks from these. Leave empty if the level cannot be adjusted; requests then carry no thinking effort.',
  thinkingDefaultLabel: 'Default level',
  thinkingDefaultDescription:
    'Used when the session setting “Thinking” is unset or names a level not in the thinking levels; must be one of the thinking levels, otherwise the instance goes into error. Unused when the thinking levels are empty.',
  thinkingBackgroundLabel: 'Background level',
  thinkingBackgroundDescription:
    'Used for mechanical background tasks such as summaries, session titles, information extraction and image recognition; must be one of the thinking levels, otherwise the instance goes into error. Unused when the thinking levels are empty.',
  fallbacksLabel: 'Server-side fallback',
  fallbacksDescription:
    'When the model declines for safety-policy reasons, the service lets its default fallback model continue (the request carries fallbacks: "default"). Applies only to models the service reports as having fallback models; most relays report none, so requests through them do not carry it. If requests are still rejected over fallbacks (400), turn this off.',
  eagerToolInputLabel: 'Stream tool input as generated',
  eagerToolInputDescription:
    'Tool input streams back as it is generated (tool definitions carry eager_input_streaming), so long input (such as file contents to write) does not arrive only after it is complete: the idle timeout does not misfire and the tool card shows progress. A relay may reject the field with a 400; turn this off then.',
  requestTimeout:
    'Anthropic request timed out: no new generated content within {seconds} seconds; you can raise timeout in the config',
  pluginClosed: 'The Anthropic plugin has been disabled or reloaded; this request was not sent',
  pluginStopped: 'The Anthropic plugin has been disabled or reloaded; this request stopped partway',
  unreachable: 'Anthropic cannot reach the service: check baseUrl and the network; see the logs for details',
  connectionLost: 'The connection between Anthropic and the model service dropped partway; see the logs for details',
  imagesUnavailable: 'Failed to fetch all images ({count} in total); refusing to fall back to a text-only request',
  toolNameClash:
    'Function names sent to Anthropic may use only letters, digits, _ and -, up to {limit} characters, and the tools {first} and {second} are both sent as {name}, so the model’s calls could not be told apart; this request was not sent. Rename one of the tools',
  modelsRequired: 'list at least one model',
});
