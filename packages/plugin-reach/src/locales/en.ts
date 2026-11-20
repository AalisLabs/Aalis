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
  dirOverlaps: '{path} overlaps the home directory, an extra directory or a worktree of this session ({other})',
  addDirDescription:
    'Add a shared extra directory. It is recorded on the workspace or chat window this session is in and every session there shares it; without a path, lists the home directory and the extra directories',
  removeDirDescription:
    'Remove a shared extra directory. It goes from the workspace or chat window this session is in, for every session there; write the path as /add-dir lists it',
  dirArgument:
    'Directory: an absolute path, or a path starting with ~. It is one word: quote the whole path when a name has whitespace',
  dirsListed: 'Home directory: {home}\nExtra directories:\n{extra, lines}',
  dirsListedNone: 'Home directory: {home}\nExtra directories: none',
  dirAdded: 'Added extra directory {path}',
  dirRemoved: 'Removed extra directory {path}',
  dirNotListed: 'Not an extra directory: {path}',
});
