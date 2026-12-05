import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  displayName: 'Multimodal media recognition',
  recognitionTimeoutMsLabel: 'Recognition limit per message (ms)',
  recognitionTimeoutMsDescription:
    "How long recognizing one message's attachments (images, audio, video) may take in total, from the start of processing; when it is reached, what is still being recognized stops and what has not started is not started, and both count as failed. The image-viewing tool is not bound by it. Must be a positive integer, otherwise the instance goes into error",
  visionModeLabel: 'How images are seen',
  visionModeAuto:
    "Auto: the original image goes to this turn's main model when it is registered as able to see images, otherwise the vision model writes a description",
  visionModeMain:
    "Main model: the original image goes to this turn's main model (animated images are split into stills); nothing can be seen when the main model is not registered as able to see images",
  visionModeModel: 'Vision model: the vision model writes a description and the main model only reads it',
  visionModeOff:
    'Off: images in this session are never recognized (not on arrival either); only references are kept, and the image-viewing tool cannot look at them',
  visionModeDescription:
    'Who looks at the images a turn brings and the ones the image-viewing tool is asked about. Whether a model can see images depends only on the vision capability registered with the model service (reported by the endpoint or overridden per model). When the images cannot be seen, the turn still replies, the text handed to her says why and how to fix it, and the log gets an error. Can be set per session',
  visionModelLabel: 'Vision model',
  visionModelDescription:
    'The model that writes descriptions when a turn she is answering needs them; the image-viewing tool uses it too. Only models registered with the model service as able to see images count; when none is chosen, the model is gone, or it is not registered as able to see images, nothing can be seen, and a failed recognition does not switch to another model. Can be set per session',
  visionModelUnset: 'None (images cannot be seen)',
  backgroundVisionModelLabel: 'Background vision model',
  backgroundVisionModelDescription:
    'The model for images in messages she is not asked to answer (recognized on arrival), for describing images she sends, for images in forwarded messages, and for video frames. Empty = same as the vision model. When it cannot be used, those images are kept as references only and the log gets a warning. Can be set per session',
  backgroundVisionModelUnset: 'Same as the vision model',
  visionLabel: 'Image recognition',
  recognizeOnArrivalLabel: 'Recognize images on arrival',
  recognizeOnArrivalDescription:
    'Master switch for descriptions. On: images are recognized as they arrive (with background recognition off, only the images a turn she is answering needs described), and the descriptions go into the history where memory search can find them. Off: no descriptions are made; images are kept as references only, the original still goes to a main model that can see images, and when the vision model would be used she only sees the reference and can look with the image-viewing tool.',
  backgroundLabel: 'Background recognition',
  backgroundDescription:
    'On: images in messages she is not asked to answer are also recognized on arrival with the background vision model, and the descriptions go into the history. Off: only the images a turn she is answering needs described are recognized; other images are kept as references only.',
  visionMaxTokensLabel: 'Max description tokens',
  visionMaxTokensDescription:
    "Leave empty to use the model's own output limit: models that think count the thinking against the limit, so a small limit can be used up by thinking and leave the description empty. When set, requests use it, and when the model stops at the limit, the end of the description says so. Must be a positive integer, otherwise the instance goes into error",
  thinkLabel: 'Enable thinking',
  visionThinkDescription:
    "When on, uses the model's default thinking level, which may improve recognition but costs more tokens; when off, uses the model's background level. No effect when the model cannot adjust thinking.",
  visionPromptLabel: 'Single-image description prompt',
  visionPromptDescription:
    'When filled in, replaces the description prompt of the auto and casual levels; the detailed and professional levels still use their built-in templates. When empty, the built-in prompts are used.\nThe built-in concise template, for reference: {prompt}',
  batchPromptLabel: 'Multi-image batch description prompt',
  batchPromptDescription:
    'Used when several images are described together (frames of an animated image / image sets). When empty, falls back to the “Single-image description prompt” or the built-in default.\nDefault: {prompt}',
  audioLabel: 'Audio recognition',
  modeLabel: 'Mode',
  audioEnabled: 'Enabled (inject into the context after transcribing)',
  audioPassthrough: 'Pass through: the original audio goes to the main model (needs audio on the main model)',
  disabled: 'Disabled',
  audioPreferLabel: 'Processing backend',
  audioPreferAuto: 'Auto (by priority)',
  audioPreferDescription:
    'Whisper/ASR and “models that can recognize audio” in one dropdown; empty = automatic by priority. The options change with the installed backends.',
  audioLanguageLabel: 'Default language (ISO 639-1)',
  audioLanguageDescription:
    'Only applies to Whisper-style ASR; models that recognize audio use it as a hint in the prompt.',
  audioMaxTokensLabel: 'Max output tokens',
  audioMaxTokensDescription:
    "Only for models that recognize audio. Leave empty to use the model's own output limit: thinking and the transcript share the limit, so a small limit can be used up by thinking and leave the transcript empty. When set, requests use it, and when the model stops at the limit, the end of the transcript says so; must be a positive integer, otherwise the instance goes into error.",
  audioThinkDescription:
    "Only for models that recognize audio. When on, uses the model's default thinking level, for better recognition at about 5 to 8 times the tokens; when off, uses the model's background level. No effect when the model cannot adjust thinking.",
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
  animatedPromptLabel: 'Animated image / short video description prompt',
  animatedPromptDescription:
    'The whole-clip prompt for describing animated images, replacing the built-in multi-image batch template; when empty, the built-in template is used.',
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
    "Images go to the main model, but this turn's main model is not registered as able to see images: mark it as able to see images in the model service, or set 'How images are seen' to Auto or Vision model",
  visionModelUnsetReason:
    'No {field} chosen: choose a model registered with the model service as able to see images in the configuration of Multimodal media recognition or in the session settings',
  visionModelAbsent:
    '{field} {model} is gone: choose another in the configuration of Multimodal media recognition or in the session settings, or add it back to the model service',
  visionModelBlind:
    '{field} {model} is not registered with the model service as able to see images: mark it as able to see images there, or choose another model',
  unviewableNote: '[{count, plural, one {# image} other {# images}} attached, cannot be seen: {reason}]',
  deliveredNote:
    '[{count, plural, one {# image} other {# images}} delivered with this message; no need to call analyze_image to view again]',
  undeliverableNote:
    '[{count, plural, one {# image} other {# images}} could not be delivered: {reasons}. No need to look for the original file or convert it yourself; just tell the user as it is]',
  unrecognizedBecause: 'Could not fetch or recognize ({reason}); content unknown',
  snapshotUnreadable:
    '{count, plural, one {# entry was} other {# entries were}} deleted from memory, but this run could not read the description snapshot, so the snapshot on disk was not rewritten and {count, plural, one {it} other {they}} will come back after a restart',
  visionReady: 'Image recognition is available; vision model: {model}',
  clearTypeImage: 'Image cache',
  clearTypeVideo: 'Video cache',
  kindImage: 'image',
  kindVideo: 'video',
  descriptionsClearedAll: 'Cleared all {kind} description caches ({count, plural, one {# entry} other {# entries}})',
  descriptionsClearedSession:
    "Cleared this session's {kind} description cache ({count, plural, one {# entry} other {# entries}})",
  descriptionsFailed: 'Failed to clear the {kind} description cache: {error}',
  cutOff: '{text} (cut off at the length limit)',
  recognizingImage: 'Looking at the image',
  recognizedImage: 'Finished looking at the image',
  recognizing: 'Looking at the attachments',
  recognized: 'Finished looking at the attachments',
  unrecognized: 'Some attachments could not be recognized',
  processorLabel: '{label} ({cap})',
  asrLabel: 'Whisper/ASR · {label}',
});
