import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  thinkingRejected:
    'if the thinking fields were what got rejected (this request sent them for level “{level}”): when model {model} does not take them, give it capabilities without thinking in the per-model capability overrides; when it only rejects this value, edit the thinking levels',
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
    'Capabilities per model. A model not listed gets chat, tool_calling, streaming and thinking; a listed model gets the capabilities written here; both also get the adapter default capabilities. Without tool_calling a model gets no tools; without streaming its replies are not streamed. A model that does not take thinking fields is written without thinking, and no thinking fields are sent to it; a model that can see images must be written with vision.\nFormat: <modelId>: <cap1>,<cap2>,..., one per line. For example: deepseek-flash: chat,tool_calling,streaming,thinking,vision\nAvailable capabilities: chat / tool_calling / vision / streaming / thinking and so on.',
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
    'Maximum tokens generated per reply, thinking included for models that think; at most a quarter of the context length. Set it lower when the endpoint allows less. Must be a positive integer, otherwise the instance goes into error',
  contextLengthLabel: 'Context length',
  contextLengthDescription: "Size of the model's context window. Set it lower when the endpoint's window is smaller",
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
});
