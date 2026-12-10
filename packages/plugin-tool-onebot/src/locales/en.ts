import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  displayName: 'OneBot tools',
  noticeScopeLabel: 'Group for group notices',
  noticeScopeRule:
    'Within scope when the target is the group this session is in (the same group on the same QQ account); any other group is outside scope',
  noticeScopeWhere: 'Fixed; there is no setting',
  groupManagementLabel: 'Group management tools',
  groupManagementEnabledLabel: 'Enable group management tools',
  groupManagementEnabledDescription: 'Mute, kick, set group cards, recall messages and more',
  groupInfoLabel: 'Group info',
  groupInfoEnabledLabel: 'Enable group info queries',
  groupInfoEnabledDescription: 'Look up group and member info',
  accountLabel: 'Account and friends',
  accountEnabledLabel: 'Enable account and friend queries',
  accountEnabledDescription: 'Group list, friend list and more',
  interactionLabel: 'Special interactions',
  interactionEnabledLabel: 'Enable special interactions',
  interactionEnabledDescription: 'Poke, group check-in and more',
  sessionHistoryLabel: 'Session history',
  sessionHistoryEnabledLabel: 'Enable the OneBot history tools',
  sessionHistoryEnabledDescription:
    'Registers tools that read recent chat history by group number or QQ number. Which sessions can be read follows the cross-session rules of session management.',
  maxLimitLabel: 'Max messages per read',
  maxLimitDescription:
    'Most messages a single chat history read returns; larger requests from the model are capped to it.',
  defaultLimitLabel: 'Default messages per read',
  defaultLimitDescription: 'Used when the model gives no limit; cannot exceed “Max messages per read”.',
  dailyGroup: 'OneBot read-only and everyday',
  dailyGroupSummary:
    'Read-only queries (group info, members, essence messages, announcements, group files, mute list, pending join requests, friend list, history, login info) plus low-risk everyday interactions (poke, friend likes, emoji reactions, sending forwarded chats)',
  groupGroup: 'OneBot group administration',
  groupGroupSummary:
    'Group administration: mute, mute all, kick, recall messages, set group cards, rename the group, set admins, set essence messages, post and delete announcements, group check-in, review join requests and more',
  personalGroup: 'OneBot personal / private chat',
  personalGroupSummary:
    'Relationships of the bot account itself: leave groups, delete friends, handle friend requests, accept or decline group invitations',
});
