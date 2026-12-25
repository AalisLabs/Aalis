import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  displayName: 'Multimodal media recognition',
  groupLabel: 'Images and audio',
  groupSummary: 'Look at images, transcribe audio and video, rewrite image descriptions',
  recognitionTimeoutMsLabel: 'Attachment recognition time limit (ms)',
  recognitionTimeoutMsDescription:
    'Background image, audio and video recognition share a deadline from the start of message processing. Foreground image recognition reuses background work with the same model. A separate run gets its own deadline. At the deadline, the service stops waiting for image storage, keeps cached descriptions and marks unfinished recognition as failed. The image tool is exempt. The instance fails to start unless this is a positive integer.',
  visionModeLabel: 'How images are seen',
  visionModeAuto:
    "Auto: the original image goes to this turn's main model when it is registered as able to see images, otherwise the vision model writes a description",
  visionModeMain:
    "Main model: the original image goes to this turn's main model (animated images are split into stills); nothing can be seen when the main model is not registered as able to see images",
  visionModeModel: 'Vision model: the vision model writes a description and the main model only reads it',
  visionModeOff:
    'Off: images in this session are never recognized (not on arrival either); only references are kept, and the image-viewing tool cannot look at them',
  visionModeDescription:
    'Who looks at the images a turn brings and the ones the image-viewing tool is asked about. Whether a model can see images depends only on the vision capability registered with the model service (reported by the endpoint or overridden per model). When the images cannot be seen, the turn still replies, a separate line tells her why and how to fix it, and the log gets an error. Can be set per session',
  visionModelLabel: 'Vision model',
  visionModelDescription:
    'The model that writes descriptions when a turn she is answering or the image-viewing tool needs them. Only models registered with the model service as able to see images count; when none is chosen, the model is gone, or it is not registered as able to see images, images that need a description cannot be seen, and a failed recognition does not switch to another model. Can be set per session',
  visionModelUnset: 'None (in turns she answers, images that need a description cannot be seen)',
  backgroundVisionModelLabel: 'Background vision model',
  backgroundVisionModelDescription:
    'The model for images in messages she is not asked to answer (recognized on arrival), for describing images she sends, for images in forwarded messages, and for video frames. Empty = same as the vision model. When it cannot be used, those images are kept as references only and the log gets a warning. Can be set per session',
  backgroundVisionModelUnset: 'Same as the vision model',
  visionLabel: 'Image recognition',
  recognizeOnArrivalLabel: 'Generate image descriptions',
  recognizeOnArrivalDescription:
    'Master switch for image descriptions; video frames are not affected by it. On: images are recognized as they arrive (with background recognition off, only the images a turn she is answering needs described), and the descriptions go into the history where memory search can find them. Off: no descriptions are made; images are kept as references only, the original still goes to a main model that can see images, and when the vision model would be used she only sees the reference and can look with the image-viewing tool.',
  backgroundLabel: 'Background recognition',
  backgroundDescription:
    'On: images in messages she is not asked to answer are also recognized on arrival with the background vision model, and the descriptions go into the history. Off: only the images a turn she is answering needs described are recognized; other images are kept as references only.',
  visionMaxTokensLabel: 'Max description tokens',
  visionMaxTokensDescription:
    "Leave empty to use the model's own output limit: models that think count the thinking against the limit, so a small limit can be used up by thinking and leave the description empty. When set, requests use it, and when the model stops at the limit, the end of the description says so. Must be a positive integer, otherwise the instance goes into error",
  visionPromptLabel: 'Single-image description prompt',
  visionPromptDescription:
    'When filled in, replaces the description prompt of the auto and casual levels; the detailed and professional levels still use their built-in templates. When empty, the built-in prompts are used.\nThe built-in concise template, for reference: {prompt}',
  batchPromptLabel: 'Multi-image batch description prompt',
  batchPromptDescription:
    'Used for groups of images or multiple video frames. If empty, the single-image prompt takes precedence over the built-in batch template. Animated images use a separate prompt.\nDefault: {prompt}',
  audioLabel: 'Audio recognition',
  modeLabel: 'Mode',
  audioEnabled: 'Enabled (inject into the context after transcribing)',
  audioPassthrough: 'Pass through (keep audio and transcribe only on request)',
  disabled: 'Disabled',
  audioPreferLabel: 'Processing backend',
  audioPreferAuto: 'Auto (by priority)',
  audioPreferDescription:
    'Whisper/ASR and “models that can recognize audio” in one dropdown; empty = automatic by priority. The options change with the installed backends.',
  audioLanguageLabel: 'Default language (ISO 639-1)',
  audioLanguageDescription: 'ASR services receive the language parameter. Audio models use it as a prompt hint.',
  audioMaxTokensLabel: 'Max output tokens',
  audioMaxTokensDescription:
    "Only for models that recognize audio. Leave empty to use the model's own output limit: thinking and the transcript share the limit, so a small limit can be used up by thinking and leave the transcript empty. When set, requests use it, and when the model stops at the limit, the end of the transcript says so; must be a positive integer, otherwise the instance goes into error.",
  audioPromptLabel: 'Custom prompt',
  audioPromptDescription:
    'Only for models that recognize audio. When empty, the built-in all-round description prompt is used.\nDefault: {prompt}',
  videoLabel: 'Video recognition',
  videoFramesAsr: 'Key frames + audio track transcription',
  videoFramesOnly: 'Key frames only',
  maxFramesLabel: 'Max key frames',
  framesHintLabel: 'Frame description hint',
  framesHintDescription:
    'The hint sent with the stitched frames to the vision model. When empty, the default is used: “以下为同一视频的关键帧，按时间顺序排列。”',
  animatedPromptLabel: 'Animated image description prompt',
  animatedPromptDescription:
    'Used for extracted animation frames on arrival and on request. Leave empty to use the built-in batch template.',
  framePrefixLabel: 'Frame description prefix',
  framePrefixDescription: 'The marker put before the combined frame description, such as “[画面] …”.',
  audioTrackPrefixLabel: 'Audio track transcript prefix',
  audioTrackPrefixDescription: "The marker put before the video's audio track transcript, such as “[音轨] …”.",
  animatedImageLabel: 'Animated images / GIF',
  animatedMaxFramesDescription:
    'How many frames to take from an animated image (animated GIF, WebP and so on), set separately from the video frame limit. Raising it increases the cost of image recognition.',
  contextHistoryLabel: 'Multimodal context injection',
  contextHistoryEnabledLabel: 'Let media recognition read the chat context',
  contextHistoryEnabledDescription:
    'When on, recent chat history goes to the model along with images, audio and video, so it can recognize them in context. No effect on Whisper-style speech recognition backends.',
  contextHistoryMaxMessagesLabel: 'Max context messages',
  visionUnavailable:
    'The vision model cannot be used: images are still kept, but turns that need the vision model to describe them cannot see them',
  backgroundVisionUnavailable:
    'The background vision model cannot be used: images in messages she is not asked to answer get no description',
  visionOff:
    "Images in this session are set to Off; to see images, change 'How images are seen' in the session settings or in the configuration of Multimodal media recognition",
  mainModelBlind:
    "Images go to the main model, but this turn's main model is not registered as able to see images: if it can, list all its capabilities, vision included, under 'Per-model capability overrides' of the plugin that provides it; if it cannot, or that plugin has no such setting, set 'How images are seen' to Auto or Vision model",
  visionModelUnsetReason:
    'No {field} chosen: choose a model registered with the model service as able to see images in the configuration of Multimodal media recognition or in the session settings',
  visionModelAbsent:
    '{field} {model} is gone: choose another in the configuration of Multimodal media recognition or in the session settings, or add it back to the model service',
  visionModelBlind:
    "{field} {model} is not registered as able to see images: if it can, list all its capabilities, vision included, under 'Per-model capability overrides' of the plugin that provides it; if it cannot, or that plugin has no such setting, choose another model",
  unviewableNote: '[{count, plural, one {# image} other {# images}} attached, cannot be seen: {reason}]',
  deliveredNote:
    '[{count, plural, one {# image} other {# images}} delivered with this message; no need to call analyze_image to view again]',
  undeliverableNote:
    '[{count, plural, one {# image} other {# images}} could not be delivered: {reasons}. No need to look for the original file or convert it yourself; just tell the user as it is]',
  undeliverableDescribedNote:
    '[{count, plural, one {# image} other {# images}} could not be delivered: {reasons}. No need to look for the original file or convert it yourself; for those with a text description below, answer from the description; for the rest, tell the user as it is]',
  unrecognizedBecause: 'Could not fetch or recognize ({reason}); content unknown',
  snapshotUnreadable:
    '{count, plural, one {# entry was} other {# entries were}} deleted from memory, but this run could not read the description snapshot, so the snapshot on disk was not rewritten and {count, plural, one {it} other {they}} will come back after a restart',
  visionReady: 'Image recognition is available; vision model: {model}',
  clearTypeImage: 'Image cache',
  clearTypeAudio: 'Voice cache',
  clearTypeVideo: 'Video cache',
  kindImage: 'image description',
  kindAudio: 'audio transcript',
  kindVideo: 'video description',
  descriptionsClearedAll: 'Cleared all {kind} caches ({count, plural, one {# entry} other {# entries}})',
  descriptionsClearedSession: "Cleared this session's {kind} cache ({count, plural, one {# entry} other {# entries}})",
  descriptionsFailed: 'Failed to clear the {kind} cache: {error}',
  cutOff: '{text} (cut off at the length limit)',
  filteredOff: '{text} (cut off by the provider’s content filter)',
  recognizingImage: 'Looking at the image',
  recognizedImage: 'Finished looking at the image',
  recognizing: 'Looking at the attachments',
  recognized: 'Finished looking at the attachments',
  unrecognized: 'Some attachments could not be recognized',
  processorLabel: '{label} ({cap})',
  asrLabel: 'Whisper/ASR: {label}',
});
