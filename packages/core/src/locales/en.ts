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
    '{instance} references secrets that have no value in {store}: {items, list}; enter the values again, or add them to {store} first',
  dangling:
    '{instance} references secrets that have no value in {store}: {items, list}; the plugin fails to activate, or whatever uses the secret does not work. Enter the values again, or add them to {store}',
  secretStore: 'the secret store',
  secretNotRemovable: 'Secret {key} is not in {store}, or is still referenced by the config, so it cannot be removed',
  secretStoreRejected: 'Cannot accept the contents of {store}: {reason}',
  serviceUnavailable: 'Service "{service}" is unavailable (nothing provides this dependency of "{consumer}" right now)',
  pinnedUnavailable:
    'Service "{service}" is unavailable (the registration of "{provider}" that "{consumer}" holds on to is gone; get a new handle for the current one with the same id)',
  exclusiveConflict: 'Service "{service}" is registered exclusively, so another provider cannot be added',
  provideInvalidDescriptor:
    'The first argument of provide is not a service descriptor (it must come from defineService)',
  provideEmpty: 'The implementation given to provide must not be empty',
  providePriority: 'The priority given to provide must be a finite number (got {priority})',
  serviceNameEmpty: 'The service name must not be empty',
  unknownIdentity: 'The identity given to the built-in service "{service}" does not belong to any live activation',
  usesNotPlain: 'uses of plugin "{plugin}" must be a plain object (not an array or a primitive)',
  usesReservedKey: 'uses of plugin "{plugin}" must not have a key named {key}',
  usesInvalidDescriptor:
    'uses.{key} of plugin "{plugin}" is not a service descriptor (it must come from defineService). When two copies of @aalis/kernel are installed, descriptors made by the other copy are rejected too; see https://aalis.acenyan.com/guide/third-party-plugin#two-cores',
  applyNotFunction: 'apply of plugin "{plugin}" must be a function',
  activationClosing: 'Activation "{instance}" is closing',
  logLevelLabel: 'Log level',
  logLevelDescription: 'Log output level',
  stopTimeoutSecondsLabel: 'Shutdown wait limit (seconds)',
  stopTimeoutSecondsDescription:
    'How long a shutdown or restart waits for plugins to finish closing. When the limit is reached, the plugins still closing are logged and the process exits; 0 waits without a limit',
  noteLabeled: '{label}: {description}',
  noteHinted: '{note} ({hints, list})',
  hintRequired: 'required',
  hintSecret: 'moved to {store} once filled in',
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
    'Applied at runtime, but writing the config file failed ({error}); the change stays in the document and is written with the next successful save; if the file is changed externally before then, its contents take effect and this change is not written (secret values already written to the secret store stay)',
});
