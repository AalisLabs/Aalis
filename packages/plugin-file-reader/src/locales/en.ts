import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  displayName: 'File reader',
  maxFileSizeMBLabel: 'Read limit per file (MiB)',
  maxFileSizeMBDescription:
    'Files over the read limit are not parsed. Saved attachments stay in the session. The unpacked total of a DOCX must also stay within this limit.',
  autoInlineLimitLabel: 'Auto inline threshold (characters)',
  autoInlineLimitDescription:
    'Extracted text up to this length is put into the message directly, so the model sees it without calling a tool; longer text only gets the attachment address and is read on demand. Nothing is inlined in sessions with other people present.',
  toolDefaultMaxLengthLabel: 'read_uploaded_file default truncation',
  toolDefaultMaxLengthDescription:
    'How many characters the uploaded-file reading tool returns when no length is given; 0 means no truncation. Must be a non-negative integer, otherwise it is a configuration error.',
  badToolDefaultMaxLength: 'toolDefaultMaxLength must be a non-negative integer (0 means no truncation)',
  historyHintEnabledLabel: 'Inject the session file list hint',
  historyHintEnabledDescription:
    "When on and the session has uploaded files, the model is told which files and attachment addresses are available before it is called, with this turn's new uploads marked. Only the most recent {count, number} are listed.",
  recognizeDocImagesLabel: 'Recognize images embedded in documents',
  recognizeDocImagesDescription:
    'When reading DOCX, recognize embedded images and append their descriptions to the end of the text; needs image recognition and is skipped without it. Every read parses the file again, which adds time and image recognition cost.',
  maxDocImagesLabel: 'Max images recognized per document',
  maxDocImagesDescription:
    'Embedded images beyond this are not recognized, so that many images do not slow down parsing or add to image recognition cost. 0 is the same as turning recognition off.',
  uploads: 'Uploaded files',
  delete: 'Delete',
  deleteConfirm: 'Delete this uploaded file? The model will no longer be able to read it.',
  notInSession: 'This session has no such file',
  deleted: 'Deleted {name}',
  deleteFailed: 'Failed to delete {name}: {error}',
  noUploads: 'No files uploaded in this session',
  fileName: 'File name',
  size: 'Size (bytes)',
  format: 'Type',
  uploadedAt: 'Uploaded at',
  formatText: 'Text',
  formatUnknown: 'Unknown',
  filesGroupLabel: 'Uploaded files',
  filesGroupSummary: 'Read and list the files received in the session',
  groupLabel: 'Delete uploaded files',
  groupSummary: 'Delete files uploaded by users',
});
