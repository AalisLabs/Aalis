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
    "Commands run in the sandbox, offline; reads and writes only inside the session's folders, anything else needs asking",
  tierWorkspace: 'Workspace',
  tierWorkspaceSummary:
    "Commands run in the sandbox, online by default; reads the whole machine (protected paths excepted); writes without asking inside the session's folders, anything else needs asking",
  tierFull: 'Full access',
  tierFullSummary:
    'Commands run on this machine; reads and writes the whole machine (protected paths excepted) without asking',
  onBoundaryLabel: 'Out-of-bounds policy',
  onBoundaryDescription:
    'When an action goes beyond what the tier allows without asking: ask the owner, or refuse outright. When set to refuse, everything that would ask is refused',
  onBoundaryAsk: 'Ask',
  onBoundaryDeny: 'Refuse',
  commandNetworkLabel: 'Command network',
  commandNetworkDescription:
    "Whether tiers that run commands in the sandbox go online without a separate request: sandboxed commands, tools opening URLs and online services all follow it; 'By tier' takes the tier's default. Tiers that run commands on this machine are not affected; the isolated tier ignores it and stays offline, single requests can be approved",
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
    'How much the chat window folder and the session temp area may hold together in the isolated tier: measured before each command starts, which is refused when over; no single file may exceed it either (not limited per file on Windows). Extra directories and worktrees are not counted',
  landingLabel: 'Protected landing points',
  landingDescription:
    "Places where whatever is saved gets executed or takes effect automatically. Outside full access, writing them needs a request the owner approves, and sandboxed commands cannot write them. One entry per line: entries starting with ~/ are paths under the user's home folder, and every folder holding them counts too; entries starting with / are absolute paths; entries like self:/ are storage addresses; anything else is a regular expression matched right after a slash in the path, such as \\.envrc$. The default kinds: self:/ holds her personas, skills and the plugins she wrote, which take effect once saved; .git hooks and config run on the next git operation; shell and login files, the global ssh and git config and login items run at the next login or boot; project configs such as .envrc, .vscode and .husky run when the project is opened or a tool runs; AALIS.md, AGENTS.md and .aalis/ are project instructions and project settings. Remove an entry and that kind can be changed without asking outside full access. The git folders of the repositories holding the session's folders are protected per repository on top of this, even with the .git entry removed",
  landingEmpty: 'Protected landing points contain an empty entry',
  landingNoPath: 'Protected landing points: ~/ must be followed by a path: {entry}',
  landingNoRoot: 'Protected landing points: no such storage root: {entry}',
  landingBadPattern: 'Protected landing points: not a valid regular expression: {entry}',
  dirForm: 'Only absolute paths or paths starting with ~ are accepted: {path}',
  dirMissing: 'Directory does not exist or cannot be read: {path}',
  dirNotDir: 'Not a directory: {path}',
  dirTooBroad: 'Cannot be the user home directory itself or the root directory: {path}',
  dirProtected:
    '{path} is in a protected area (secrets, credentials, browser data, the data directory and running code of this application)',
  dirHoldsProtected: '{path} contains a protected entry ({inner}); the scope is too broad',
  dirOverlaps: '{path} overlaps the home directory, an extra directory or a session worktree here ({other})',
  dirDescription:
    'Show, add or remove extra directories. They belong to the workspace or chat window this session is in, and every session there shares them',
  dirStatusDescription:
    'List the home and extra directories. They are those of the workspace or chat window this session is in',
  dirAddDescription:
    'Add a shared extra directory. It is recorded on the workspace or chat window this session is in and every session there shares it',
  dirRmDescription:
    'Remove a shared extra directory. It goes from the workspace or chat window this session is in, for every session there; write the path as /dir status lists it',
  dirArgument:
    'Directory: an absolute path, or a path starting with ~. It is one word: quote the whole path when a name has whitespace',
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
  sandboxMissing: 'No plugin provides a sandbox: install and enable one that does',
  checkSandbox: 'Sandbox available',
  checkNoSandbox: 'No sandbox available: {reason}',
  checkNoSandboxDetail:
    'In {tiers, list}, every command needs approval and, once approved, runs directly on this machine',
});
