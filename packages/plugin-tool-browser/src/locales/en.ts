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
    'When on, Chromium starts with its sandbox, so a web page that takes over the renderer process still cannot leave it. As root on Linux, in a container, or with the default settings of Ubuntu 23.10 and later, there may be no usable sandbox and the browser cannot start until this is turned off. With it off, nothing contains the pages anyone can ask her to open, so raise the threshold of browser_navigate.',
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
