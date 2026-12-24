import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  displayName: 'Scheduled tasks',
  holdingsLabel: 'scheduled tasks',
  groupSummary: 'Create, view and cancel scheduled or recurring autonomous action plans',
  jobsLabel: 'Scheduled tasks',
  jobsDescription:
    'Configure scheduled or recurring tasks so the AI carries out plans on its own. Choose one cron expression, fixed interval or one-time run per task.',
  jobNameLabel: 'Task name',
  cronLabel: 'Cron expression',
  cronDescription: '5-field format: minute hour day month weekday (e.g. "0 9 * * *" = every day at 9:00).',
  intervalLabel: 'Fixed interval (seconds)',
  intervalDescription: 'Run once every N seconds.',
  runAtLabel: 'One-time run at',
  runAtDescription: 'An ISO string; disabled automatically after running once.',
  sessionIdLabel: 'Target session ID',
  sessionIdDescription:
    'ID of the session task messages are sent to. For a group or private chat, copy its ID from the session list (chat sessions get system-assigned IDs, not ones built from the group number); or use a custom one (such as scheduler::daily).',
  platformLabel: 'Target platform',
  platformDescription:
    'Platform identifier of task messages (such as internal, webui, onebot). Only used for message routing.',
  peopleLabel: 'Run-as identity',
  peopleDescription:
    'Whose identity the task runs as: write each entry as “platform:user ID”, such as onebot:10001; with several people, every one of them must be permitted. Leave it out to run as the owner; an empty list runs anonymously; if any entry is malformed, the task is not loaded.',
  contentLabel: 'Message content',
  contentDescription: 'The instruction or prompt sent to the agent.',
  enabledLabel: 'Enabled',
  timeZoneLabel: 'Time zone',
  timeZoneDescription:
    'Time zone that cron tasks are computed in, as an IANA time zone name such as Asia/Shanghai. Empty means the time zone of the process.',
  persistPathLabel: 'Dynamic task storage path',
  persistPathDescription:
    'Tasks created by the AI or in the WebUI, and the run records of one-off tasks in the config, are stored here (a storage URI) and loaded again after a restart.',
  limitsLabel: 'Limits on tasks not created by the owner',
  minIntervalMinutesLabel: 'Shortest interval (minutes)',
  perPersonLabel: 'At most per person',
  totalLabel: 'At most in total',
  limitInterval:
    'A recurring task not created by the owner must leave at least {minutes, plural, one {# minute} other {# minutes}} between two runs',
  limitPerPerson:
    '{count, plural, one {# task is} other {# tasks are}} already under this person; someone who is not the owner can have at most {max, number}',
  limitTotal:
    '{count, plural, one {# task} other {# tasks}} not created by the owner already exist; at most {max, number} in total',
  jobScopeLabel: 'Act on scheduled tasks',
  jobScopeRule:
    'A task is within scope for the people who created it: a turn counts when everyone in it was in the turn that created the task; turns with anyone else, and tasks created by nobody, are outside scope',
  badPersistPath:
    'persistPath="{value}" is not a storage URI: write it as <root>:/<path> (such as data:/scheduler-jobs.json), or delete the key to use the default',
  fieldCronDescription:
    'A 5-field cron expression or an alias: @hourly, @daily, @weekly, @every 30s; fill in only one of the four ways of scheduling',
  fieldIntervalDescription:
    'At least 5 and at most {max, number} (about 24.8 days); fill in only one of the four ways of scheduling',
  fieldRunAtDescription: 'An ISO time, such as 2026-05-19T10:00:00; deleted automatically after running once',
  delaySecondsLabel: 'Run once after X seconds',
  delaySecondsDescription: 'Converted to a one-time run at = now + N seconds; deleted automatically after running once',
  fieldContentDescription: 'The instruction or prompt to send to yourself at that time',
  paused: 'Paused',
  pausedDescription:
    'When checked, the task does not run on its own until resumed by hand; only for recurring tasks (cron, fixed interval)',
  scheduleMissing: 'One of cron, fixed interval, one-time run at and run once after X seconds must be filled in',
  scheduleConflict:
    'cron, fixed interval, one-time run at and run once after X seconds are mutually exclusive; fill in only one',
  pauseOneShot: 'Pausing has no usable meaning for one-time tasks (one-time run at, run once after X seconds)',
  intervalTooShort:
    'The fixed interval cannot be less than 5 seconds (so high-frequency tasks do not use up resources)',
  sessionIdEmpty: 'The target session ID cannot be empty',
  contentEmpty: 'The message content cannot be empty',
  duplicateName: 'A task named {name} already exists; use “Edit” to change it',
  tooManyJobs:
    'This session has reached the limit of {max, number} scheduled tasks; delete some tasks before creating a new one',
  pageTitle: 'Scheduled tasks',
  create: 'New',
  name: 'Name',
  nameDescription: 'Unique identifier of the task',
  nameEmpty: 'The name cannot be empty',
  edit: 'Edit',
  jobMissing: 'Task {name} does not exist',
  triggerNow: 'Run now',
  jobRunning: 'Task {name} is running, so it was not triggered again',
  targetDeletedTrigger: 'The target session of task {name} has been deleted, so it did not run',
  targetDeletedDropped:
    'The target session of task {name} has been deleted, so it did not run and the task has been deleted',
  triggered: 'Ran {name}',
  pause: 'Pause',
  oneShotRunning: 'One-time task {name} is running and cannot be edited',
  invalidZone: 'Invalid time zone {timeZone}',
  invalidTime:
    'The one-time run time (runAt) cannot be read: write it like 2026-05-19T15:46+08:00, with hyphens in the date, two digits each for month, day, hours and minutes, a time zone, and a date that exists',
  invalidDelay:
    '“Run once after X seconds” (delaySeconds) must be greater than 0; for example, 300 is 5 minutes from now',
  taskAbsent: '{action} failed because the task does not exist',
  taskDisabled: '{action} failed because the task is disabled',
  taskOneShot: '{action} failed because this is a one-time task',
  triggerFailed: 'Could not deliver task {name}. Check the task status and storage.',
  recordFailed: 'Could not persist the one-time task. No message was sent.',
  pausedReceipt: 'Paused {name}',
  resume: 'Resume',
  resumed: 'Resumed {name}',
  delete: 'Delete',
  deleteConfirm: 'Delete this scheduled task?',
  deleted: 'Deleted {name}',
  configRestored:
    'This task is defined in the plugin configuration. Reloading this plugin restores the configured settings. Edit the configuration to keep the task disabled.',
  noJobs: 'No scheduled tasks yet',
  schedule: 'Schedule',
  target: 'Target session',
  status: 'Status',
  nextRun: 'Next run',
  lastRun: 'Last run',
  runCount: 'Runs',
  lastResult: 'Last result',
  everySeconds: 'Every {seconds} s',
  oneShot: 'Once at {at}',
  unset: 'Not set',
  statusDisabled: 'Disabled',
  statusRunning: 'Running',
  statusUnscheduled: 'Not scheduled',
  statusReady: 'Ready',
  targetDeleted: 'Target session deleted',
  jobHandedOver: 'Sent to the session',
  badShape:
    'The persisted task file has the wrong structure: it must be an object whose jobs is an array of tasks and whose onceFired maps task names to run times',
  loadFailedTitle: 'The scheduled task file {uri} could not be read, so the tasks in it were not loaded',
  loadFailedReading:
    'Make sure the root name in the persistPath setting is right and this file can be read, then reload this plugin. Until it is fixed, tasks created or changed only take effect for this run, and one-off tasks in the config do not run. Reason: {error}',
  loadFailedContent:
    "Fix this file, then reload this plugin; if you don't want the tasks and run records in it, move it away and reload, and one-off tasks in the config whose time has passed will run once more. Until it is fixed, tasks created or changed only take effect for this run, and one-off tasks in the config do not run. Reason: {error}",
  unscheduledTitle: 'Scheduled task “{name}” could not be scheduled and will not run',
  unscheduledInConfig:
    "Fix this task's scheduling method or timeZone in the configuration file; it takes effect once saved. Reason: {error}",
  unscheduledOnPage: 'Edit this task on the scheduled task page, fix its scheduling method and save. Reason: {error}',
  targetDeletedTitle: 'The target session of scheduled task “{name}” has been deleted, so it will not run',
  targetDeletedDetail:
    "Session {sessionId} has been deleted and will not come back. Change this task's target session in the configuration file; it takes effect once saved.",
  duplicateStatic: 'Task “{name}” at jobs[{index}] was skipped because an earlier task has the same name',
  badPeopleTitle: 'Scheduled task “{name}” was not loaded: its run-as identity is malformed',
  badPeopleDetail:
    "In the configuration file, write each entry of this task's people as “platform:user ID” (neither part empty), or delete people (to run as the owner); it takes effect once saved.",
  fromConfig: 'Task “{name}” comes from the configuration file; change it there',
  disposed: 'The scheduler service has been closed, so task {name} was not accepted',
  targetRetired: 'Session {sessionId} has been deleted and will not come back: choose another target session',
  jobSaved: 'Saved task {name}',
  notPersisted:
    'only effective for this run, not written to {uri}: it could not be read; see Needs attention for how to fix it',
});
