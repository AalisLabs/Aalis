import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  displayName: 'Default agent',
  systemPromptLabel: 'Behavior guidelines prompt',
  systemPromptDescription:
    "Defines the agent's behavior guidelines. When a persona plugin is present, the persona provides the identity description and this is only appended as behavioral instructions.",
  memoryTokenBudgetLabel: 'Budget for injected system messages (share of the model window)',
  memoryTokenBudgetDescription:
    'If trimming history leaves the request over budget, the agent shortens injected system messages (skills, summaries, memories, etc.) proportionally when their estimated token count exceeds this share of the model window (0 to 1). It keeps at least 200 characters per block or the entire block if shorter, so the total may exceed this share. It removes blocks only if the request still exceeds the budget.',
  promptBuildTimeoutMsLabel: 'Prompt contribution build timeout (ms)',
  promptBuildTimeoutMsDescription:
    'How long to wait for each block while assembling the prompt; a block that times out is left out of this turn while the rest proceed. 0 means no limit.',
  toolResultMaxRatioLabel: 'Maximum tool result ratio',
  toolResultMaxRatioDescription:
    'The largest share of the context window a single tool result may take (0~1), estimated in tokens; anything beyond is truncated. For example, 0.15 means 15%',
  trimThresholdRatioLabel: 'Trim threshold ratio',
  trimThresholdRatioDescription:
    'Share of the context window used as the trim budget, minus the max output, a safety margin and tool definitions. The default 1.0 uses the whole window; lower it to trim earlier. When to compact is set in the session settings “Auto-compaction threshold” and “History limit”.',
  systemNotice: '[System] {why}',
  contextFull: 'The input and tool calls still exceed the context window ({limit} tokens) after trimming.',
  outputUsedUp:
    'The model hit its output limit before finishing the reply, most likely because thinking used up most of it. Try again; if this keeps happening, lower the thinking level, or raise this model’s “Max tokens” (capped at a quarter of “Context length”, so raise that too if needed; no effect when the provider reports the limit)',
  outputFiltered:
    'This reply was blocked by the model provider’s content filter. Rephrase and try again, or switch to another model',
  cutOff: ' (cut off at the length limit)',
  filteredOff: ' (cut off by the provider’s content filter)',
  turnError: '[Error] {error}',
  turnInterrupted: '[Interrupted] {error}',
  agentStopped: 'The plugin handling messages stopped',
  modelStopped: 'The model plugin was disabled or reloaded',
  llmNone: 'No model with the chat capability was found — none of the enabled model providers offers a chat model.',
  llmNotFound: 'The model the configuration points to does not exist: {wanted}. Available now: {models, list}{more}.',
  llmMore: ' ({count, number} in total; use the model command to see all)',
  llmUnresolved:
    'Model resolution failed: {count, plural, one {# entry is} other {# entries are}} available after capability filtering, but none was obtained during resolution (the service may be loading or unloading; try again later).',
  partHistory: 'History',
  partToolResults: 'Tool results',
  partToolDefs: 'Tool definitions',
  partPersona: 'Persona',
  partMemorySummary: 'Conversation summary',
  partMemoryVector: 'Vector memory',
  partSkills: 'Skills',
  partPlatform: 'Platform prompt',
  partSystemOther: 'Other system prompts',
  llmLabel: 'Model',
  llmDescription:
    'The chat model this session uses. When unset it follows the service preference: the preference set for this plugin first, then the global preference, and failing both the first available chat model',
  llmUnset: 'Follow the service preference',
  thinkLabel: 'Thinking',
  thinkDescription:
    'The available levels depend on the model in use; when unset, or when the current model lacks the level, the model’s default level is used',
  thinkUnset: 'The model’s default level',
  whileBusyLabel: 'When a message arrives mid-turn',
  whileBusyDescription:
    'What happens to a message that arrives while a turn is running. Add while working: it joins the running turn and is included in the next model call. Add after it finishes: it waits and opens the next turn. Interrupt: the running turn is stopped (same as the stop button; the unfinished reply is dropped) and the message opens the next turn; anyone’s message in this session can interrupt. Inputs that are not typed by a person, such as scheduled tasks and notices, are not affected and always wait; turns they start are not interrupted either, and new messages wait for them to finish',
  whileBusyJoin: 'Add while working',
  whileBusyQueue: 'Add after it finishes',
  whileBusyInterrupt: 'Interrupt',
  maxToolIterationsLabel: 'Max tool iterations',
  maxToolIterationsDescription:
    'The maximum number of tool-call rounds in one turn. Unset means no limit, and a turn stuck in tool calls can only be stopped by hand',
  maxToolIterationsUnset: 'No limit',
  historyLimitLabel: 'History limit',
  historyLimitDescription:
    'At most this many messages of the conversation history are sent to the model; beyond it the oldest half is dropped (the conversation history itself is kept). With the summary plugin installed, the session is compacted at this count. 0 means no count limit, compacting only by the auto-compaction threshold',
  stopDescription:
    'Stop the turn running in this session; queued messages start the next turn as usual. Anyone who has spoken in this turn, and the owner, can stop it',
  stopped: 'Stopped this turn',
  stopIdle: 'No turn is running',
  stopDenied: 'Only those who have spoken in this turn and the owner can stop it',
  bgDescription:
    'Move running tool calls to the background; only those of this turn running in the foreground that can run in the background move, and the turn goes on. When more calls of the same step are waiting their turn, the next one starts once one has moved; send the command again to move it too. Anyone who has spoken in this turn, and the owner, can use it',
  bgMoved: 'Moved {count, plural, one {# tool call} other {# tool calls}} to the background',
  bgNone: 'No tool call running in the foreground can move to the background',
  bgDenied: 'Only those who have spoken in this turn and the owner can move tool calls to the background',
  holdingsLabel: 'running turns',
  modelDescription: 'List or search available chat models. Paged, -p turns the page',
  personaDescription: 'List or search available personas. Paged, -p turns the page',
  pageOptionDescription: 'Page number (default 1)',
  modelsLabel: 'available models',
  personasLabel: 'available personas',
  pagedNoMatch: 'No {label} match “{keyword}”',
  pagedNone: '(No {label})',
  pagedHeader: 'Showing {label} ({count, number} in total, page {page, number}/{pages, number}):',
  pagedHeaderMatching:
    'Showing {label} containing “{keyword}” ({count, number} in total, page {page, number}/{pages, number}):',
  pagedHint: '—— Next page: {command} -p {next}  Search: {command} <keyword>',
  pagedHintMatching: '—— Next page: {command} {keyword} -p {next}',
  imagesUnviewable:
    "[{count, plural, one {# image} other {# images}} attached, cannot be seen: this turn's main model is not registered as able to see images and no image recognition plugin is installed; if it can, list all its capabilities, vision included, under 'Per-model capability overrides' of the plugin that provides it; if it cannot, or that plugin has no such setting, install Multimodal media recognition and choose a vision model]",
  imagesUnreadable:
    '[{count, plural, one {# image could not be read and was} other {# images could not be read and were}} not handed to you]',
  toolCallsWithoutCalls: 'The reply ended with a tool call but included no call',
  retryToolCallRejected: 'The reply to a format retry included a tool call',
  reportOnlyRejected:
    'In a turn that only relays a host result, the reply called a tool, was empty or left out a link the host gave',
});
