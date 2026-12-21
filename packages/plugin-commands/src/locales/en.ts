import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  unknownCommand: 'Unknown command: {command}. Type {prefix}help for help.',
  needsAuthority:
    'Command {command} needs a permission check or confirmation, but the permission plugin @aalis/plugin-authority is not installed; refused',
  failed: 'Command failed: {error}',
  aborted: 'Command {command} was aborted',
  group: '{name} command group',
  noCommand: 'No command {path}. Type {prefix}help to see the available commands.',
  unknownOption: 'Unknown option: {option}',
  missingValue: 'Option {option} is missing a value',
  missingOption: 'Missing required option: {option}',
  extraArgument: 'Unknown subcommand or extra argument: {token}. Type {prefix}help {command} for usage.',
  extraArgumentUnlisted: 'Unknown subcommand or extra argument: {token}.',
  missingArgument: 'Missing required argument: {name}',
  unclosedSingle:
    'Unclosed single quote; the command was not run. If it is an apostrophe, put that part in double quotes.',
  unclosedDouble:
    'Unclosed double quote; the command was not run. A backslash right before a quote keeps it from closing: write that backslash twice.',
  optionNumber: 'Option {option} needs a number, got “{value}”',
  optionChoices: 'Option {option} must be one of: {choices}',
  argumentNumber: 'Argument {name} needs a number, got “{value}”',
  confirmIntent:
    '{question} Reply y to confirm, anything else to cancel; no reply within {seconds, plural, one {# second} other {# seconds}} also cancels.',
  confirmCommand: 'Run {command}?',
  overview: 'Available commands ({count, number}):',
  overviewHint: 'Details: {prefix}help followed by a command name, or add -h after a command',
  children: '{count, plural, one {# subcommand} other {# subcommands}}',
  notesSeparator: ', ',
  usage: 'Usage: {usage}',
  spaced: '{head} {tail}',
  subcommandSlot: '<subcommand>',
  optionsSlot: '[options]',
  examples: 'Examples:',
  arguments: 'Arguments:',
  options: 'Options:',
  subcommands: 'Subcommands:',
  described: '{item}: {description}',
  displayName: 'Built-in commands',
  prefixLabel: 'Command prefix',
  prefixDescription: 'Prefix that triggers commands; set it to an empty string to trigger with bare keywords',
  helpDescription: 'Lists the commands you can use; add a command name for usage details',
  helpName: 'Command name; separate subcommands with spaces or dots, such as clear all',
  statusDescription: 'Show the system status',
  statusTitle: 'System status:',
  statusPlugins: '- Plugins: {active, number} running, {error, number} failed',
  statusTools: '- Registered tools: {count, number}',
  statusCommands: '- Registered commands: {count, number}',
  statusDoctor: 'For item-by-item checks, use {prefix}doctor',
  shutdownDescription: 'Shut down the application',
  shuttingDown: 'Shutting down the application…',
  restartDescription: 'Restart the application',
  restarting: 'Restarting the application…',
  clearDescription:
    'Clear the memory of this session; use --type to pick what to clear, such as messages, summaries, vectors and images',
  clearAllDescription: '[Danger] Clears all sessions by --type; clears every type when none is given',
  clearTypeDescription: 'Types to clear; repeat the option or separate them with commas',
  clearTypeAll: 'All types',
  typeContext: 'Message history and session context (including summaries and to-dos)',
  unknownClearType: 'Unknown clear type: {type}. Available types: {types}. See {prefix}help clear',
  noMemoryBackend:
    'No memory backend is running, so nothing was cleared: enable one in the WebUI plugin area (such as SQLite memory), or remove it from disabledPlugins in the config file; if it still fails to start, use {prefix}doctor to see why.',
  unhandledType: '{type}: no enabled plugin handles this type, so it was not cleared',
  nothingCleared: 'No memory module to clear.',
  historyClearedAll: 'Cleared all message history and archives',
  historyClearedSession: "Cleared this session's message history",
  clearFailed: 'Failed to clear: {error}',
  memoryGone: 'The memory service went offline during clearing',
  memoryDescription: 'Memory service maintenance',
  memoryCopyDescription:
    'Copy all of one memory service into another; the target must be empty, and afterwards both sides are compared: messages of each session, their archived state, and metadata',
  memoryCopyFrom: 'The memory service to copy from',
  memoryCopyTo: 'The memory service to copy into; it must be empty',
  memoryCopyPick:
    'Give two different memory services, the source and the target: {prefix}memory copy <source> <target>. Available: {providers}',
  memoryCopyUnknown: 'There is no memory service {id}. Available: {providers}',
  memoryCopyNoProviders: 'No memory service is running, so there is nothing to copy.',
  memoryCopyTargetNotEmpty:
    'The target {target} is not empty: it has {sessions, number} sessions and {namespaces, number} metadata namespaces. Nothing was copied.',
  memoryCopyCounts:
    'Copied {source} to {target}. The source has {sessions, number} sessions, {messages, number} messages ({archived, number} of them archived), and {metadata, number} metadata entries in {namespaces, number} namespaces.',
  memoryCopyUnreadable:
    '{count, number} of the metadata entries could not be read (corrupt data or not an object) and were not copied.',
  memoryCopyMatched: 'Comparison: both sides are the same.',
  memoryCopyMismatchSession:
    'Comparison: the two sides differ; the first difference is in session {id}. This also happens when the source is written to during the copy.',
  memoryCopyMismatchNamespace:
    'Comparison: the two sides differ; the first difference is in metadata namespace {id}. This also happens when the source is written to during the copy.',
  memoryCopyFailed: 'The copy failed: {error}. Whatever was already written to the target stays there.',
});
