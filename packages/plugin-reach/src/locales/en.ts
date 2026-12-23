import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  displayName: 'Reach',
  scopeReadLabel: 'Read local files',
  scopeReadRule:
    "Reads the tier allows are within scope: the read-only, workspace and whole-machine tiers read the whole machine, the isolated tier reads the session's directories (the chat window's folder or the workspace, the extra directories, the git directories of the repositories they are in, the session temp area and directories that plugins share read-only). Protected locations are outside scope except in the whole-machine tier",
  scopeWriteLabel: 'Write local files',
  scopeWriteRule:
    "Writes the tier allows are within scope: only the session temp area in the read-only tier, the session's directories in the isolated and workspace tiers (the chat window's folder or the workspace, the extra directories, the git directories of the repositories they are in and the session temp area), the whole machine in the whole-machine tier. Protected locations are outside scope except in the whole-machine tier",
  scopeExecLabel: 'Run local commands',
  scopeExecRule:
    'Commands the tier allows are within scope: in the sandbox for the read-only, isolated and workspace tiers, on this machine for the whole-machine tier; leaving the sandbox is outside scope',
  scopeNetworkLabel: 'Network access',
  scopeNetworkRule:
    'Going online is within scope when the tier allows it: the workspace and whole-machine tiers are online, the read-only and isolated tiers are not, and the “Network access” setting can change that; going online when not allowed is outside scope. Commands, inserting an image from a URL into a document and downloading from a URL are all judged by it',
  scopeWhere:
    'The “Access tier” session setting: global, platform, platform type, place and this session can each set it; the mode command changes this session',
  tierLabel: 'Access tier',
  tierDescription:
    "How far this session reaches on this machine: what it can read, where it can write without asking, and where commands run. The session's folders are its home folder and extra folders. When unset it goes by audience: sessions whose audience includes others (groups, other people’s private chats) are isolated, the rest workspace; the mode command explains the five tiers",
  tierUnset: 'By audience',
  tierOff: 'Off',
  tierOffSummary: 'No reading or writing local files, no commands',
  tierReadonly: 'Read-only',
  tierReadonlySummary:
    "Commands run in the sandbox, offline by default; reads the whole machine (protected paths excepted); writes without asking only to this session's temporary folder",
  tierIsolated: 'Isolated',
  tierIsolatedSummary:
    "Commands run in the sandbox, offline by default; reads and writes only inside the session's folders, anything else needs asking",
  tierWorkspace: 'Workspace',
  tierWorkspaceSummary:
    "Commands run in the sandbox, online by default; reads the whole machine (protected paths excepted); writes without asking inside the session's folders, anything else needs asking",
  tierFull: 'Whole machine',
  tierFullSummary: 'Commands run on this machine; reads and writes the whole machine, protected paths included',
  noConfirmLabel: 'No confirmation',
  noConfirmDescription:
    'Whoever meets the threshold goes ahead without asking; whoever does not is refused, with no approval card',
  onBoundaryLabel: 'When approval is needed',
  onBoundaryDescription:
    'Ask with an approval card, or refuse outright; when set to refuse, no confirmation has no effect',
  onBoundaryAsk: 'Ask',
  onBoundaryDeny: 'Refuse',
  networkLabel: 'Network access',
  networkDescription:
    "In tiers that run commands in the sandbox, whether sandboxed commands, inserting an image from a URL into a document and downloading from a URL go online without a separate request; 'By tier' takes the tier's default (on for workspace, off for read-only and isolated). Online commands go out only through the local public proxy: they reach just the public internet, not services on this machine or the local network, and programs that do not use an HTTP proxy (ssh, database clients and the like) cannot connect. Other tools opening URLs and online services such as models do not follow it. Tiers that run commands on this machine are not affected; when offline a single command can request it, and inserting images and downloading need approval",
  networkTier: 'By tier',
  networkOn: 'On',
  networkOff: 'Off',
  limitSecondsLabel: 'Isolated tier: time limit per command (seconds)',
  limitSecondsDescription:
    'How long one command may run in the isolated tier, counting on after it moves to the background, at most 2147483; when the time is up its process group is stopped. On macOS, descendants that leave the process group on their own are not in it and cannot be stopped',
  limitCpuLabel: 'Isolated tier: CPU limit per process (seconds)',
  limitCpuDescription:
    'How many CPU seconds each process started by a command may use in the isolated tier before the system ends it; not limited on Windows',
  limitFolderLabel: 'Isolated tier: folder size limit (MB)',
  limitFolderDescription:
    'How much the chat window folder and the session temp area may hold together in the isolated tier: measured before each command starts, which is refused when over; no single file may exceed it either (not limited per file on Windows). Extra directories are not counted',
  limitFolderEntriesLabel: 'Isolated tier: folder entry limit',
  limitFolderEntriesDescription:
    'How many entries the chat window folder and the session temp area may hold together in the isolated tier, each file, folder or other entry counting as one: counted along with the size before each command starts, which is refused when over. Extra directories are not counted',
  instructionFilesLabel: 'Project instruction file names',
  instructionFilesDescription:
    "In workspace sessions, each folder contributes the first of these files that exists, and they go into her prompt layer by layer: from the project root down to the current folder, starting at the user's home folder when the project is inside it, plus other project folders she touches with file tools. Files referenced as @path are included too. The AALIS.md in this plugin's content folder (self/reach/) is global and comes first. Chat window sessions get none of them. One file name per line, earlier ones are tried first. Neither adding a file here nor referencing it as @path protects it: for her to ask before changing it, add it to the paths needing approval to write as well",
  instructionFileBadName: 'Project instruction file names: write a file name only, without folders: {entry}',
  guardReadWriteLabel: 'Paths needing approval to read or write',
  guardReadWriteDescription:
    "Outside the whole-machine tier, reading or writing these places needs a request the owner approves, and sandboxed commands can neither read nor write them (on Linux and Windows they can create them, which later commands still cannot read). The checked items are built-in kinds whose paths are worked out for this deployment; uncheck one and that kind can be read and written without asking outside the whole-machine tier too: unchecking “This application's data and secrets” lets her read the secrets and change her own permission state in the sandbox. Add your own at the end: entries starting with ~/ are paths under the user's home folder, entries starting with / are absolute paths (on Windows, write D:\\… or D:/…), entries like self:/ are storage addresses, anything else is a regular expression matched right after a slash in the path, such as \\.secret$; regular expressions use only these forms, so the check and the sandbox mean the same: letters, digits and symbols (a backslash before a metacharacter meant literally), brackets holding ASCII characters and ranges within 0-9, a-z or A-Z, a dot or negated bracket followed by * or +, parentheses, |, $ and a following *, + or ? (not after a non-ASCII character); \\d, \\w and the like, '{n}' counts, groups starting with (? and ^ are not accepted. For entries naming a concrete place, renaming or deleting any folder holding it needs approval too",
  guardWriteLabel: 'Paths needing approval to write',
  guardWriteDescription:
    "Places where whatever is saved gets executed or takes effect automatically. Outside the whole-machine tier, writing them needs a request the owner approves, and sandboxed commands cannot write them (on Linux and Windows they can create them, and you are asked whether to keep them once the command ends). The checked items are built-in kinds whose paths are worked out for this deployment; uncheck one and that kind can be changed without asking outside the whole-machine tier too: unchecking “This application's config and logs” lets her edit the config file in the sandbox, these two lists included; unchecking “This application's program” lets her change the code she runs, effective at the next start. The git folders of the repositories holding the session's folders are protected per repository on top of this, even with “Git hooks and config” unchecked. Add your own at the end: entries starting with ~/ are paths under the user's home folder, entries starting with / are absolute paths (on Windows, write D:\\… or D:/…), entries like self:/ are storage addresses, anything else is a regular expression matched right after a slash in the path, such as Makefile$; regular expressions use only these forms, so the check and the sandbox mean the same: letters, digits and symbols (a backslash before a metacharacter meant literally), brackets holding ASCII characters and ranges within 0-9, a-z or A-Z, a dot or negated bracket followed by * or +, parentheses, |, $ and a following *, + or ? (not after a non-ASCII character); \\d, \\w and the like, '{n}' counts, groups starting with (? and ^ are not accepted. For entries naming a concrete place, renaming or deleting any folder holding it needs approval too",
  guardHostData: "This application's data and secrets",
  guardHostDataNote:
    'Everything in the data folder except the default workspace, self, the logs and the main config: secrets.yaml, plugin state, caches, runtime files, the temp area, the chat window folders (except the one the session is in) and session attachments; the data folders of other instances in the same deployment',
  guardCredentials: 'Credentials',
  guardCredentialsNote:
    '~/.ssh, ~/.aws, ~/.config/gh, ~/.gnupg, ~/.npmrc, ~/.netrc, ~/.git-credentials, ~/.docker/config.json, ~/.kube/config, ~/.cargo/credentials.toml, ~/.cargo/credentials, ~/.gem/credentials, ~/.local/share/uv/credentials, ~/.lmstudio/credentials, plus npmrc and aau_token in any etc folder; on Windows also ~/_netrc and the credentials of GitHub CLI, gnupg, uv and npm under ~/AppData/Roaming',
  guardKeychain: 'Keychain and system credential store',
  guardKeychainNote:
    '~/Library/Keychains on macOS; on Windows the folders under ~/AppData where the system keeps credentials, vaults and keys (Credentials, Vault, Protect and Crypto under Microsoft)',
  guardEnv: '.env files',
  guardEnvNote:
    'Files and folders anywhere whose names start with .env, except .env.example, .env.sample and .env.template',
  guardProcessEnv: 'Process environment',
  guardProcessEnvNote:
    "environ of every process and thread under /proc (/proc/<pid>/environ, /proc/<pid>/task/<tid>/environ), this application's own environment variables and the secrets in them included; /proc/self and /proc/thread-self land here by their real paths",
  guardBrowsers: 'Browser data',
  guardBrowsersNote: 'Settings and data of common browsers: cookies, history, saved passwords',
  guardOtherApps: "Other apps' data",
  guardOtherAppsNote: '~/Library/Containers, ~/Library/Group Containers: where sandboxed apps keep their data',
  guardHostConfig: "This application's config and logs",
  guardHostConfigNote: 'The main config file (where these two lists are written too) and the log folder',
  guardHostProgram: "This application's program",
  guardHostProgramNote:
    'Dependencies and build output of the install folder (plus those of each package in source form), plugin packages loaded from elsewhere and the node_modules of every folder above; in npm form also package.json and the entry file',
  guardSelf: 'Her personas, skills and plugins',
  guardSelfNote: 'The whole self:/ folder, which takes effect once saved',
  guardGit: 'Git hooks and config',
  guardGitNote:
    'Every .git and bare repository named .bare or <name>.git, and the hooks, config, submodules and worktree admin folders inside them, run on the next git operation',
  guardShell: 'Shell and login files',
  guardShellNote:
    'The rc and profile files of each shell, ~/.config/fish, ~/.ssh, ~/.gitconfig, ~/.config/git, run at the next login; on Windows also the PowerShell profiles',
  guardAutostart: 'Login items',
  guardAutostartNote:
    'What runs automatically at login: ~/Library/LaunchAgents on macOS, ~/.config/systemd/user and ~/.config/autostart on Linux, the Startup folder of the Start menu on Windows',
  guardProjectConfig: 'Project configs that run automatically',
  guardProjectConfigNote:
    '.envrc, tasks.json and settings.json in .vscode, *.code-workspace, .husky, .pre-commit-config.yaml, and the executable configs of other agents and editors (inside .claude, .cursor, .codex, and .mcp.json), run when the project is opened or a tool runs',
  guardInstructions: 'Project instructions',
  guardInstructionsNote: 'AALIS.md, AGENTS.md and the project-level .aalis/, read into her prompt',
  guardEmpty: '{label} contain an empty entry',
  guardNoPath: '{label}: ~/ must be followed by a path: {entry}',
  guardNoRoot: '{label}: no such storage root: {entry}',
  guardBadPattern: '{label}: not a valid regular expression: {entry}',
  guardSandboxPattern:
    '{label}: the sandbox does not support {form} in a regular expression; use only the forms listed in the description: {entry}',
  guardFoldPattern:
    "{label}: on this system names are compared after folding paths by the file system's rules (case, ß and ss, ſ and s, ﬁ and fi, composed and decomposed forms count as the same), so this spelling would not match even a path written the same way; write it folded as {folded}: {entry}",
  guardUnknownCategory: '{label}: no such built-in kind: {entry}',
  protectedPaths:
    "Protected places count inside the session's folders too. Reading or writing needs a request: {readWrite, list}. Writing needs a request: {write, list}. File tools touching these say why in `_approval.reason`; commands reading or writing these list the paths under read and write in `_approval.request`",
  protectedCategory: '{label} ({note})',
  protectedNone: 'none',
  dirForm: 'Only absolute paths or paths starting with ~ are accepted: {path}',
  dirMissing: 'Directory does not exist or cannot be read: {path}',
  dirNotDir: 'Not a directory: {path}',
  dirTooBroad: 'Cannot be the user home directory itself or the root directory: {path}',
  dirProtected:
    '{path} is in a protected area (the data directory of this application, or listed in the protected paths)',
  dirHoldsProtected: '{path} contains a protected entry ({inner}); the scope is too broad',
  dirOverlaps: '{path} overlaps the home directory or an extra directory here ({other})',
  dirDescription:
    'Show, add or remove extra directories. They belong to the workspace or chat window this session is in, and every session there shares them',
  dirStatusDescription:
    'List the home and extra directories. They are those of the workspace or chat window this session is in',
  dirAddDescription:
    'Add a shared extra directory. It is recorded on the workspace or chat window this session is in and every session there shares it',
  dirRmDescription:
    'Remove a shared extra directory. It goes from the workspace or chat window this session is in, for every session there; write the path as the dir status command lists it',
  dirArgument:
    'Directory: an absolute path, or a path starting with ~. Everything after the command name is the path (leading and trailing whitespace removed), taken as is: not split into words, quotes not interpreted',
  dirsListed: 'Home directory: {home}\nExtra directories:\n{extra, lines}',
  dirsListedNone: 'Home directory: {home}\nExtra directories: none',
  dirAdded: 'Added extra directory {path}',
  dirRemoved: 'Removed extra directory {path}',
  dirNotListed: 'Not an extra directory: {path}',
  dirNoRoot: 'This session has no root session (its parent chain is broken), so the extra directory cannot be recorded',
  modeDescription: "Show this session's tier and the five tiers. With a tier, switch this session to it",
  modeArgument: 'The tier name, as listed by the mode command',
  modeCurrent: "This session's access tier: {tier}",
  modeTier: '{name} ({label}): {summary}',
  modeHint: "Change this session's tier: {prefix}mode <tier name>",
  modeNoSandbox:
    'No sandbox is available on this machine ({reason}): in {tiers, list}, every command needs approval and, once approved, runs directly on this machine',
  initDescription:
    'Have her write AALIS.md at the project root. She reads the project and writes what it is and its conventions, rewriting an existing file to match the project as it is now; outside the whole-machine tier, writing it needs a request',
  initStarted: 'Asked her to read the project and write AALIS.md in {root}',
  initNotProject: 'Only available in sessions of a project workspace',
  initNeedsPerson: 'Must be typed by hand: the turn starts as the person who typed it',
  initOff: 'This session is in the off tier and cannot read or write local files',
  initDenied: 'Cannot write AALIS.md: {reason}',
  sandboxMissing: 'No plugin provides a sandbox: install and enable one that does',
  checkSandbox: 'Sandbox available',
  checkNoSandbox: 'No sandbox available: {reason}',
  checkNoSandboxDetail:
    'In {tiers, list}, every command needs approval and, once approved, runs directly on this machine',
});
