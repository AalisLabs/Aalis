import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  displayName: 'Package manager',
  emptyName: 'The package name must be a non-empty string',
  badName: 'Invalid package name: {name}',
  badVersion: 'Invalid version: {name}@{version}',
  noTargets: 'No update targets given',
  duplicateTarget: 'The same package was given more than once: {name}',
  npmDisk: 'Not enough disk space (ENOSPC): free some space and retry',
  npmFileLocked:
    '{path} could not be replaced ({code}): it is in use, or the user running this application may not change it. On Windows, most likely this application itself has it loaded: stop the application, open a terminal, install or uninstall with npm in the installation directory, then start it again. If that does not help, check whether antivirus software or another program is holding it',
  npmSomeFile: 'A file in the installation directory',
  npmPermission:
    'No write permission (EACCES): give the project directory and the npm cache directory (see npm config get cache) back to the user running this application, then retry; do not use sudo',
  npmPlatform:
    'Dependency {pkg} does not support the system or CPU architecture of this machine (EBADPLATFORM); this plugin cannot be installed here',
  npmPlatformUnknown:
    'A dependency does not support the system or CPU architecture of this machine (EBADPLATFORM); this plugin cannot be installed here',
  npmPeer: 'Peer dependency conflict (market installs do not use legacy-peer-deps from .npmrc): {conflicts}',
  npmBrowser:
    'Downloading the browser failed: this plugin downloads Chrome while installing. Set a mirror (environment variable PUPPETEER_CHROME_DOWNLOAD_BASE_URL) in the environment this application is launched from, relaunch it and install again (an in-app restart keeps the previous environment variables)',
  npmNative:
    'Native module {pkg} failed to compile: this machine lacks C/C++ build tools. On macOS run xcode-select --install; on Linux install build-essential and python3; on Windows install Visual Studio “Desktop development with C++”; then retry',
  npmNativeUnknown:
    'A native module failed to compile: this machine lacks C/C++ build tools. On macOS run xcode-select --install; on Linux install build-essential and python3; on Windows install Visual Studio “Desktop development with C++”; then retry',
  npmMissing:
    'The registry has no such package or version ({code}): check the name and version; if you use a mirror it may not have synced yet, so retry later',
  npmNetwork: 'Cannot reach the npm registry ({code}): {fix}',
  npmTimedOut: 'Not finished after {minutes} minutes, so it was stopped: {fix}',
  npmNetworkFix:
    'check the network and proxy and retry; if the default registry is unreachable, run npm config set registry <registry URL> in a terminal to switch',
  npmNotFound:
    'npm was not found: neither the directory of the running Node ({dir}) nor any directory in PATH has node_modules\\npm\\bin\\npm-cli.js. Install Node.js with npm included, or add the directory that holds npm to PATH, then relaunch this application',
  npmOther:
    'npm failed: {error}. The full output is in the logs; see https://aalis.acenyan.com/guide/troubleshooting for common causes and fixes',
  needsPeer: '{dependent} needs {peer}',
  busy: 'A package operation is in progress ({operation}); retry in a moment',
  closing: 'The package manager is shutting down',
  abortedNoChange: 'Stopped; nothing was changed',
  interrupted:
    'Stopped before it took effect: package.json and the lockfile were restored to how they were before; node_modules may not match them, so run npm install in the install directory to bring it in line (any later install, uninstall or update from the market does that too)',
  interruptedRestoreFailed:
    'Stopped, but these files could not be restored to how they were before and must be restored by hand: {items, list}; node_modules may not match package.json and the lockfile, so after restoring them run npm install in the install directory to bring it in line',
  installRunning:
    '{target} is already running (running version: {version}). Installing can only reinstall that version; update it in the marketplace to change versions.',
  npmRestoreFailed: '{reason}. Restore these files manually because rollback failed: {items, list}',
  restoreFailedItem: '{path} ({error})',
  uninstallClosing: '{target} is still shutting down after the last uninstall. Try installing it again later.',
  directoryBusy:
    'Another instance is changing this installation directory. Try again later. If no other instance is running, the lock was left over: delete {path} and try again.',
  snapshotUnreadable: 'No changes made. Could not save a rollback snapshot of {path} because of {error}',
  installMismatch: 'Could not confirm that {spec} is installed and listed as a root dependency.',
  updateMismatch: 'Could not confirm that {name} is at version {version}. No restart was requested.',
  uninstallMismatch:
    'Could not confirm removal of {name} from root dependencies. Instances and configuration are unchanged.',
  opUpdate: 'updating {names, list}',
  opInstall: 'installing {name}',
  opUninstall: 'uninstalling {name}',
  installedErrored: 'Installed {target}, but activation failed and it is now in the error state ({error})',
  seeLogs: 'see the logs for details',
  installedActivating: 'Installed {target}; it is still activating; see the plugin list for the result',
  installedPending: 'Installed {target}; not active yet, waiting for its required dependencies',
  installedDisabled: 'Installed {target}, but it is disabled; it activates once enabled',
  installedNotWaited:
    'Installed {target}; the package manager is stopping and did not wait for it to load; see the plugin list for the result',
  installedLoaded: 'Installed and loaded: {target}',
  installedNotLoaded:
    'Installed into node_modules, but although it declares itself a plugin it was not loaded; check its keywords, its entry export, and that the name in its definition matches the package name',
  installedLoadFailed: 'Installed into node_modules, but it did not load: {reason}',
  installedNameTakenByHost:
    'Installed {target}, but the host has already registered a plugin of the same name directly, so this package was not loaded',
  installedNonPlugin: 'Installed {target} (not a plugin package, so it does not appear in the plugin list)',
  workspaceInstall:
    'The root dependencies use the workspace: protocol, so npm install is refused here (it would write package-lock.json and break the pnpm workspace)',
  workspaceUpdate: 'The root dependencies use the workspace: protocol, so npm install is refused here',
  noRootPackage: 'Cannot read the root package.json: {path}',
  notUpdatable:
    'These packages are not root dependencies (another plugin brought them in) or are not from the registry, so updating them alone would install a second copy; update the plugins that bring them in instead: {names, list}',
  downgradeItem: '{name} (installed {installed} → target {version})',
  unknown: 'unknown',
  notUpgrade:
    'These target versions are not higher than the installed ones (or the installed version cannot be read), so the update would be a downgrade and was refused: {items, list}',
  preflightRejected:
    'The dependency dry run did not pass; no files were changed. If it is a peer version requirement, select the depended-on packages too and retry.',
  preflightFailed: 'The dependency dry run could not run: {error}',
  installFailedRetry: 'Installation failed (the project was not restarted; deal with the cause, then retry): {error}',
  updated: 'Updated {specs, list}; restarting…',
  updatedReloaded: 'Updated {specs, list}; the new code is in use without a restart',
  updatedRestartUnavailable:
    'Updated {specs, list}, but the app cannot restart itself ({error}); restart it by hand for the update to take effect',
  importRolledBack:
    'The new version of {name} did not load ({reason}); the versions from before the update are back, and nothing was updated',
  importRolledBackRestarting:
    'The new version of {name} did not load ({reason}); the versions from before the update are back. {swapped, list} already switched to the new code and switch back with the restart; restarting…',
  importRolledBackRestartUnavailable:
    'The new version of {name} did not load ({reason}); the versions from before the update are back. {swapped, list} already switched to the new code and the app cannot restart itself ({error}); restart it by hand to switch back',
  importRestoreFailed:
    'The new version of {name} did not load ({reason}), and putting back the versions from before the update did not finish: these files could not be restored and need restoring by hand: {items, list}. After that, run {command} in the install directory to put the old versions back',
  importReinstallFailed:
    'The new version of {name} did not load ({reason}), and putting back the versions from before the update did not finish: package.json and the lockfile are restored, but installing the old versions failed ({error}). Run {command} in the install directory to put them back',
  swappedRestartAfter:
    '{swapped, list} already switched to the new code; restart the app after the old versions are back to switch them back',
  uninstallNotInstalled:
    '{name} is not a package in the install set but a plugin the host loads from elsewhere (such as one she wrote in self/custom-plugins in the data directory), so uninstalling does not apply: delete its folder to remove it',
  noPackageJson:
    'Cannot read the package.json of {name}, so the market cannot tell what it is and will not uninstall it; if you are sure, run npm uninstall {name} in the project directory and restart',
  lifeline:
    '{name} is hosting the market and management interface itself; uninstalling it would make this page unavailable at once, leaving only the terminal to recover. To switch implementations, install the replacement and switch to it in the service preferences under Settings “System” first, then come back and uninstall this one.',
  originWorkspace: 'it is a local source package in the workspace; remove it through git',
  originLink:
    'it points to a local directory through file:/link:; change that source and the dependency declaration to remove it',
  originGit:
    'it was installed from git, a URL or a user/repo shorthand; change the dependency declaration to remove it',
  originAlias: 'it is an npm: alias of another package; change the dependency declaration to remove it',
  originTransitive:
    'it is not a root dependency (another plugin brought it in) and npm prunes it along with the plugin that brought it in',
  notFromMarket: '{name} was not installed through the market: {why}.',
  breaksDependents:
    'Uninstalling would break dependencies: these plugins depend on services this plugin provides and no other plugin provides them: {dependents, list}. Disable them first, or enable or install an alternative provider.',
  uninstalledConfigUnsaved:
    'Plugin {name} was uninstalled (removed from the root dependencies and node_modules), but the config file could not be written ({error}): if needed, delete its config section and disabled flag from the config file by hand.',
  uninstalledFlagUnsaved:
    'Plugin {name} was uninstalled (removed from the root dependencies and node_modules), but the config file could not be written ({error}): if needed, delete its disabled flag from the config file by hand.',
  uninstalledNoDocument: 'Uninstalled {name}. No config document service. Config and secrets were left untouched.',
  uninstalledConfigRemoved:
    'Plugin {name} was uninstalled (removed from the root dependencies and node_modules). Its config was deleted from the config file, along with the secrets only it used; data written under state/ in the data directory and elsewhere is not deleted, so clean it up by hand if needed.',
  uninstalledConfigKept:
    'Plugin {name} was uninstalled (removed from the root dependencies and node_modules). Its config stays in the config file, so it starts with the same config if reinstalled; data written under state/ in the data directory and elsewhere is not deleted, so clean it up by hand if needed.',
  uninstalledNameTakenByHost:
    '{name} was uninstalled (removed from the root dependencies and node_modules). The host registered a plugin of the same name directly, so this package was never loaded; that plugin and the config file were left unchanged.',
  kindCore: 'core',
  kindRuntime: 'toolchain',
  kindApi: 'service contract',
  kindSchema: 'data schema',
  kindUtil: 'utility library',
  kindOther: 'non-plugin package',
  installUnmarked:
    '{name} ({kind}) is not a plugin that can be installed or uninstalled; the market does not install it. The market only installs packages with the aalis-plugin / aalis-interface keyword.',
  installBundled:
    '{name} ({kind}) is not a plugin that can be installed or uninstalled; the market does not install it. It is put in place by the scaffold or by the plugins that depend on it; to upgrade the installed version, select it in the market and submit with “Update selected”.',
  uninstallVital:
    '{name} ({kind}) is not a plugin that can be installed or uninstalled; the market does not uninstall it. Without the core (@aalis/core) or the host (@aalis/runtime) the instance cannot start and the market goes away too, leaving only the terminal to recover; if you really mean it, run npm uninstall by hand.',
  uninstallPruned:
    '{name} ({kind}) is not a plugin that can be installed or uninstalled; the market does not uninstall it. npm prunes it automatically along with the plugins that depend on it; to remove it on its own, run npm uninstall by hand.',
});
