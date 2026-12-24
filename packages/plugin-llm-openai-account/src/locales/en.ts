import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  displayName: 'OpenAI account',
  timeoutLabel: 'Timeout (seconds)',
  timeoutDescription:
    'A request times out when no new content arrives within this many seconds; keepalives the server sends while reasoning count as arriving; 0 means no limit',
  labelStatus: 'Status',
  labelAccount: 'Account',
  labelModels: 'Available models',
  labelExpires: 'Token valid until',
  labelLastLogin: 'Last sign-in',
  statusSignedIn: 'Signed in',
  statusSignedOut: 'Not signed in',
  statusPending: 'Waiting for you to sign in in the browser',
  statusExpired: 'Sign-in expired, sign in again',
  signIn: 'Sign in',
  switchAccount: 'Sign in with another account',
  signOut: 'Sign out',
  signOutConfirm: "After signing out this account's models can no longer be used, and the refresh token is revoked.",
  signInStarted:
    'Sign-in link created: click Continue with ChatGPT on the page and sign in in a browser on this machine within {minutes} minutes',
  signInHint:
    'Click Sign in and a sign-in link appears here. Open it in a browser on this machine: after signing in, the browser returns to a temporary local port.',
  signInLink: '[Continue with ChatGPT]({url})',
  usageLink: '[View and manage usage in ChatGPT settings]({url})',
  signedOut: 'Signed out',
  signedOutUnconfirmed:
    'Signed out locally, but the revocation was not confirmed remotely: you can disconnect this app in ChatGPT settings',
  callbackDone: 'Signed in. You can close this page.',
  callbackFailed: 'Sign-in failed: {reason}',
  callbackStale:
    'This sign-in link was already used or has expired. Go back to the OpenAI account page and sign in again.',
  callbackNotFound: 'No such address',
  loginDenied: 'Authorization was not granted on the OpenAI side ({error})',
  loginIncomplete: 'The callback is missing the authorization code or the issued client id',
  loginClientMismatch: 'The callback returned a client id different from the registered one',
  idTokenInvalid: 'The id_token does not match this sign-in',
  loginNoPlanScope: 'This authorization does not include permission to use plan usage',
  tokenMalformed: 'The token endpoint reply is missing a token or its lifetime',
  credentialsUnsaved:
    'Cannot save the OpenAI account credentials: check that the data directory is writable; see the logs',
  tokenRejected: 'The OpenAI sign-in service rejected the request ({status} {code})',
  authUnreachable: 'Cannot reach the OpenAI sign-in service; see the logs',
  authUpstream: 'The OpenAI sign-in service failed ({status}); try again later',
  notSignedIn: 'The OpenAI account is not signed in: sign in on the OpenAI account page under the plugin in the WebUI',
  loginExpired:
    'The OpenAI account sign-in expired: sign in again on the OpenAI account page under the plugin in the WebUI',
  modelsInterrupted: 'The response from OpenAI is incomplete: {error}',
  modelsMalformed: "The account's model list is not recognized",
  modelsUnusable: "None of the models in the account's model list can be used",
  modelsNone: 'None. The reason is under “Needs attention”',
  usageLimit: 'The ChatGPT plan usage limit is reached: check {url} and use it again once usage is available',
  notEligible: 'This account or workspace cannot use plan usage for models',
  authRejected: 'The sign-in credentials were not accepted (401): sign in again on the OpenAI account page',
  forbidden:
    'OpenAI refused the request (403): the egress may not be in a region OpenAI supports; point this plugin to a proxy egress in instanceEgress of the network plugin',
  rateLimited: 'Too many requests (429); try again later',
  apiError: 'OpenAI API error ({status})',
  upstreamError: 'OpenAI service error ({status})',
  upstreamMessage: 'Upstream message: {message}',
  seeLogs: 'see the logs',
  streamFailed: 'OpenAI reported an error mid-reply ({code})',
  streamInterrupted: 'The connection closed before the OpenAI reply finished',
  badEvent: 'Part of the OpenAI reply is not recognized',
  requestTimeout:
    'OpenAI request timed out: no new content within {seconds} seconds; raise timeout in the configuration',
  pluginClosed: 'The OpenAI account plugin was disabled or reloaded; this request was not sent',
  pluginStopped: 'The OpenAI account plugin was disabled or reloaded; this request stopped midway',
  unreachable: 'Cannot reach OpenAI: check the network and egress; see the logs',
  imagesUnavailable: 'All images failed to load ({count} in total); refusing to fall back to a text-only request',
  toolNameClash:
    'Function names sent to OpenAI may use only letters, digits, _ and -, up to {limit} characters, and the tools {first} and {second} are both sent as {name}, so the model’s calls could not be told apart; this request was not sent. Rename one of the tools',
});
