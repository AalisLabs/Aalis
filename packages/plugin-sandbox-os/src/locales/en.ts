import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  displayName: 'System sandbox',
  noPlatform: 'This system ({platform}) has no sandbox yet; this version supports macOS, Linux and Windows',
  seatbeltFailed:
    'sandbox-exec did not run within 5 seconds ({reason}): it ships with macOS; make sure /usr/bin/sandbox-exec can run, then reload this plugin',
  bwrapFailed:
    'bubblewrap did not run within 5 seconds ({reason}): install it, or upgrade it if it is older than 0.5 (apt install bubblewrap on Debian and Ubuntu); if it is already new enough, the system most likely does not let ordinary users create isolated environments, see this plugin’s documentation; then reload this plugin',
  windowsFailed:
    'Microsoft’s MXC component did not run within 20 seconds ({reason}): the first run after installing waits for antivirus software to scan its files, so reload this plugin and try again. If that does not help, it needs Windows 11 24H2 or later with the updates released since October 2026, and Aalis running in a signed-in desktop session (not started as a service or over a remote terminal); fix that, then reload this plugin',
  windowsMissing:
    'Microsoft’s MXC component is not installed: it comes with this plugin, but when the package registry does not have it (a mirror may lag behind) the package manager skips it without an error, as it does when optional dependencies are turned off. Switch to the official registry (https://registry.npmjs.org), install the project’s dependencies again in the project directory, then reload this plugin. An instance run from source does not have the component',
  notEnforced:
    'the test run was not denied what the sandbox should deny; sandbox rules are not taking effect on this machine',
  killed: 'terminated by signal {signal}',
  exitCode: 'exit code {code}',
  exitCodeSaid: 'exit code {code}: {said}',
  tooMany:
    'Too many places need separate protection, more than the system sandbox can cover at once, so the command was not run: {inside} in writable directories, {outside} elsewhere. If most are in writable directories, narrow the working directory to the part you need; on Linux, when requesting to write a path that does not exist yet, every entry in its nearest existing parent counts, so request writing that parent instead, or use a directory with fewer entries. Those elsewhere are files protected by name in the user’s home and toolchain directories: remove the ones no longer needed, or drop categories you do not need from the reach plugin’s setting “Paths needing approval to read or write”; on Windows every folder in the root of each drive also counts, so move the extra ones into one folder',
  moving:
    'Paths in the working directory keep changing, so the sandbox could not mount them reliably and the command was not run: another command is probably renaming directories or swapping links over and over; wait for it to stop, then run this again',
  unmountable:
    'The sandbox cannot protect {path}: its name, or that of a directory on its path, is not UTF-8, so the command was not run. Rename or move it outside the sandbox first',
  held: 'Another program has {path} open exclusively, and the Windows sandbox cannot start while it does; the command was not run. Run it again once that program lets go',
  writeOnly:
    'Only writing was approved for {paths, list}, and reading it also needs approval: the sandbox on this system cannot separate the two, so the command was not run. Request read and write together, then run it again',
  socket:
    '{paths, list}: a socket opened by another program, which the sandbox cannot connect to, so the command was not run. To use it, request running the command on this machine',
  lineTooLong:
    'The command line is too long: the sandbox on Windows takes about eight thousand characters, so it was not run. Put it in a script file and run that',
  notRun: 'The sandbox did not start, so the command was not run: {reason}',
  noCwd: 'The working directory {path} does not exist; the command was not run',
  remoteCwd:
    'The working directory {path} is on the network, which commands in the Windows sandbox cannot start in, so the command was not run. Use a working directory on a local drive; to use files on the network, request running the command on this machine and write their full paths',
  hiddenCwd:
    'The working directory {path} cannot be read inside the sandbox, so the command was not run. Use one that can be read, or request reading it, or request running the command on this machine',
  unavailable: 'The sandbox is unavailable: {reason}',
  notCredential: 'Starting a command in the sandbox requires a credential issued by the reach plugin',
});
