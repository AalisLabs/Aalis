import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  unsafePluginId: 'Invalid plugin id: {id}',
  noPluginDefinition: 'the entry has no default export of a plugin definition',
  definitionNameMismatch: 'the definition is named "{name}", which differs from the package name',
  unusablePackageName:
    'the package name cannot be a plugin name: it must not contain ":" and must not be "root", blank, or one of "__proto__" / "constructor" / "prototype"',
  notMapping: 'The config of plugin {instance} must be a mapping, not null, an array or a scalar',
  sectionNotMapping: '{at} in the config document is not a mapping (got {kind})',
  sectionNotList: '{at} in the config document is not a list (got {kind})',
  entryNotString: '{at} in the config document is not a string (got {kind})',
  noDefinition:
    'Plugin {instance} does not exist, and no definition of the same module is available to create it (the module must be registered and declare reusable)',
  plainSecret:
    'setPluginConfig only accepts the document form: raw values cannot be written to the secret fields of {instance} ({paths, list}); use applyPluginConfig to change the config',
  secretAt: '{path} (key {key})',
  danglingRejected:
    '{instance} references secrets that are missing from secrets.yaml or empty there: {items, list}; enter the values again, or add these keys to secrets.yaml first',
  dangling:
    '{instance} references secrets that are missing from secrets.yaml or empty there: {items, list}; plugins that read their config with parseConfig fail to activate. Enter the values again, or add these keys to secrets.yaml',
  secretNotRemovable:
    'Secret {key} is not in the secret store, or is still referenced by the config, so it cannot be removed',
  configHeader:
    'Whole-line comments between config lines are generated from the description of each item and are rewritten on save; put your own notes at the end of a line (key: value  # note)',
  noteLabeled: '{label}: {description}',
  noteHinted: '{note} ({hints, list})',
  hintRequired: 'required',
  hintSecret: 'moved to secrets.yaml once filled in',
  hintDefault: 'defaults to {value} when left empty',
  pluginsLabel: 'Plugin config',
  pluginsDescription: 'One section per plugin instance, named by the instance id',
  disabledPluginsLabel: 'Disabled plugins',
  disabledPluginsDescription: 'Instances listed here are registered but not activated',
  servicePreferencesLabel: 'Service preferences',
  servicePreferencesDescription:
    'Which provider to use when several provide the same service, written as "service name: provider id" (by default the id of the providing instance; an instance that provides several gives each its own id)',
  pluginServicePreferencesLabel: 'Per-plugin service preferences',
  pluginServicePreferencesDescription:
    'Service preferences that apply to one plugin only: the instance id of that plugin first, then "service name: provider id" under it',
  notWritten:
    'Applied at runtime, but not written to the config file ({error}); {reconcile, select, reload {once the file is fixed, it is reloaded from its contents} other {once the file is fixed, its contents take effect at the next restart}}',
  writeFailed:
    'Applied at runtime, but writing the config file failed ({error}); the change stays in the document and is written with the next successful save; if the file is changed externally before then, its contents take effect and this change is not written',
});
