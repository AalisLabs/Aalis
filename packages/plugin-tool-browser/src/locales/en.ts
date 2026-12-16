import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  displayName: 'Browser tools',
  headlessLabel: 'Headless mode',
  headlessDescription: 'Whether to run the browser headless (no GUI window).',
  defaultTimeoutLabel: 'Default timeout (ms)',
  defaultTimeoutDescription: 'Default timeout for page navigation and actions.',
  viewportWidthLabel: 'Viewport width',
  viewportHeightLabel: 'Viewport height',
  maxPagesLabel: 'Max pages',
  maxPagesDescription:
    'Maximum number of pages open at once, at least 1. At the limit, opening a new page first closes the least recently used page that no call is using; if every page is in use, no new page is opened.',
  executablePathLabel: 'Chrome path',
  executablePathDescription:
    'Absolute path to Chrome. Left empty, the executable in the puppeteer configuration is used, or the Chrome bundled with puppeteer if none is configured.',
  sandboxLabel: 'Chromium sandbox',
  sandboxDescription:
    'When on, Chromium starts with its sandbox, so a web page that takes over the renderer process still cannot leave it. As root on Linux, or in a container without a usable sandbox, the browser then cannot start.',
  maxContentLengthLabel: 'Max content length',
  maxContentLengthDescription: 'Maximum number of characters of page text returned to the agent.',
  allowedProtocolsLabel: 'Allowed protocols',
  allowedProtocolsDescription: 'The protocol list applies only to URLs passed to browser_navigate.',
  browser: 'Browser',
  groupSummary: 'Web navigation, content extraction, screenshots and more with the Puppeteer headless browser',
  close: 'Close',
  closed: 'Closed {id}',
  pageMissing: 'Page {id} does not exist',
  closeAll: 'Close all pages',
  closeAllConfirm: 'Close all open pages?',
  closedAll: 'Closed all pages',
  openPages: 'Open pages',
  noOpenPages: 'No open pages',
  title: 'Title',
  url: 'Address',
  lastAccess: 'Last accessed',
  untitled: '(untitled)',
});
