import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  displayName: 'Reach',
  dirForm: 'Only absolute paths or paths starting with ~ are accepted: {path}',
  dirMissing: 'Directory does not exist or cannot be read: {path}',
  dirNotDir: 'Not a directory: {path}',
  dirTooBroad: 'Cannot be the user home directory itself or the root directory: {path}',
  dirProtected:
    '{path} is in a protected area (secrets, credentials, browser data, the Aalis data directory and running code)',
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
});
