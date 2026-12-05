import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  displayName: 'Reach',
  tierLabel: 'Access tier',
  tierDescription:
    "How far this session reaches on this machine: what it can read, where it can write without asking, and where commands run. The session's folders are its home folder and extra folders; /mode explains the five tiers",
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
  tierFull: 'Full access',
  tierFullSummary:
    'Commands run on this machine; reads and writes the whole machine without asking, protected paths included',
  onBoundaryLabel: 'Out-of-bounds policy',
  onBoundaryDescription:
    'When an action goes beyond what the tier allows without asking: ask the owner, or refuse outright. When set to refuse, everything that would ask is refused',
  onBoundaryAsk: 'Ask',
  onBoundaryDeny: 'Refuse',
  commandNetworkLabel: 'Command network',
  commandNetworkDescription:
    "In tiers that run commands in the sandbox, whether sandboxed commands go online without a separate request; 'By tier' takes the tier's default (on for workspace, off for read-only and isolated). Online commands go out only through the local public proxy: they reach just the public internet, not services on this machine or the local network, and programs that do not use an HTTP proxy (ssh, database clients and the like) cannot connect. Commands only: tools opening URLs and online services such as models do not follow it. Tiers that run commands on this machine are not affected; a single command can request it",
  commandNetworkTier: 'By tier',
  commandNetworkOn: 'On',
  commandNetworkOff: 'Off',
  limitSecondsLabel: 'Isolated tier: time limit per command (seconds)',
  limitSecondsDescription:
    'How long one command may run in the isolated tier, counting on after it moves to the background; it is stopped when the time is up',
  limitCpuLabel: 'Isolated tier: CPU limit per process (seconds)',
  limitCpuDescription:
    'How many CPU seconds each process started by a command may use in the isolated tier before the system ends it; not limited on Windows',
  limitFolderLabel: 'Isolated tier: folder size limit (MB)',
  limitFolderDescription:
    'How much the chat window folder and the session temp area may hold together in the isolated tier: measured before each command starts, which is refused when over; no single file may exceed it either (not limited per file on Windows). Extra directories are not counted',
  instructionFilesLabel: 'Project instruction file names',
  instructionFilesDescription:
    "In project sessions, each folder from the project root down to the current folder contributes the first of these files that exists, and they go into her prompt layer by layer; the AALIS.md in this plugin's content folder (self/reach/) is global, comes first and is likewise read only in project sessions. One file name per line, earlier ones are tried first. Adding a file here does not protect it: for her to ask before changing it, add it to the protected landing points as well",
  instructionFileBadName: 'Project instruction file names: write a file name only, without folders: {entry}',
  landingLabel: 'Protected landing points',
  landingDescription:
    "Places where whatever is saved gets executed or takes effect automatically. Outside full access, writing them needs a request the owner approves, and sandboxed commands cannot write them. One entry per line: entries starting with ~/ are paths under the user's home folder, and every folder holding them counts too; entries starting with / are absolute paths; entries like self:/ are storage addresses; anything else is a regular expression matched right after a slash in the path, such as \\.envrc$. The default kinds: self:/ holds her personas, skills and the plugins she wrote, which take effect once saved; .git hooks and config run on the next git operation; shell and login files, the global ssh and git config and login items run at the next login or boot; project configs such as .envrc, .vscode and .husky run when the project is opened or a tool runs; AALIS.md and AGENTS.md are project instructions, read into her prompt on the next turn; .aalis/ holds project settings. Remove an entry and that kind can be changed without asking outside full access. The git folders of the repositories holding the session's folders are protected per repository on top of this, even with the .git entry removed",
  landingEmpty: 'Protected landing points contain an empty entry',
  landingNoPath: 'Protected landing points: ~/ must be followed by a path: {entry}',
  landingNoRoot: 'Protected landing points: no such storage root: {entry}',
  landingBadPattern: 'Protected landing points: not a valid regular expression: {entry}',
  protectedPaths:
    "Protected (inside the session's folders too): secrets and credentials (credential folders and files such as ~/.ssh and ~/.aws, environment files starting with .env), browser data and this application's internal data need a request to read or write; places where whatever is saved runs or takes effect automatically (shell and login files, git hooks and config, login items, project configs such as .envrc and .vscode, AALIS.md and AGENTS.md, personas and skills) and this application's code need a request to write. File tools touching these say why in `_approval.reason`; commands reading or writing these list the paths under read and write in `_approval.request`",
  dirForm: 'Only absolute paths or paths starting with ~ are accepted: {path}',
  dirMissing: 'Directory does not exist or cannot be read: {path}',
  dirNotDir: 'Not a directory: {path}',
  dirTooBroad: 'Cannot be the user home directory itself or the root directory: {path}',
  dirProtected:
    '{path} is in a protected area (secrets, credentials, browser data, the data directory and running code of this application)',
  dirHoldsProtected: '{path} contains a protected entry ({inner}); the scope is too broad',
  dirOverlaps: '{path} overlaps the home directory or an extra directory here ({other})',
  dirDescription:
    'Show, add or remove extra directories. They belong to the workspace or chat window this session is in, and every session there shares them',
  dirStatusDescription:
    'List the home and extra directories. They are those of the workspace or chat window this session is in',
  dirAddDescription:
    'Add a shared extra directory. It is recorded on the workspace or chat window this session is in and every session there shares it',
  dirRmDescription:
    'Remove a shared extra directory. It goes from the workspace or chat window this session is in, for every session there; write the path as /dir status lists it',
  dirArgument:
    'Directory: an absolute path, or a path starting with ~. Everything after the command name is the path (leading and trailing whitespace removed), taken as is: not split into words, quotes not interpreted',
  dirsListed: 'Home directory: {home}\nExtra directories:\n{extra, lines}',
  dirsListedNone: 'Home directory: {home}\nExtra directories: none',
  dirAdded: 'Added extra directory {path}',
  dirRemoved: 'Removed extra directory {path}',
  dirNotListed: 'Not an extra directory: {path}',
  dirNoRoot: 'This session has no root session (its parent chain is broken), so the extra directory cannot be recorded',
  modeDescription: "Show this session's tier and the five tiers. With a tier, switch this session to it",
  modeArgument: 'The tier name, as listed by /mode',
  modeCurrent: "This session's access tier: {tier}",
  modeTier: '{name} ({label}): {summary}',
  modeHint: "Change this session's tier: /mode <tier name>",
  modeNoSandbox:
    'No sandbox is available on this machine ({reason}): in {tiers, list}, every command needs approval and, once approved, runs directly on this machine',
  initDescription:
    'Have her write AALIS.md at the project root. She reads the project and writes what it is and its conventions, rewriting an existing file to match the project as it is now; outside full access, writing it needs a request',
  initStarted: 'Asked her to read the project and write AALIS.md in {root}',
  initNotProject: 'Only available in sessions of a project workspace',
  initNeedsPerson: 'Must be typed by hand: the turn starts as the person who typed it',
  initOff: 'This session is in the off tier and cannot read or write local files',
  initDenied: "This session's out-of-bounds policy is to refuse, so the protected AALIS.md cannot be written",
  sandboxMissing: 'No plugin provides a sandbox: install and enable one that does',
  checkSandbox: 'Sandbox available',
  checkNoSandbox: 'No sandbox available: {reason}',
  checkNoSandboxDetail:
    'In {tiers, list}, every command needs approval and, once approved, runs directly on this machine',
});
