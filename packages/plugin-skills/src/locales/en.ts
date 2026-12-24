import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  displayName: 'Skills (Agent Skills)',
  maxSkillBytesLabel: 'Max bytes per skill',
  maxSkillBytesDescription:
    'Maximum size of a single SKILL.md in bytes, so loading too much at once does not pollute the context.',
  maxListedLabel: 'Max number of skills listed in the prompt',
  maxListedDescription:
    'There is no limit on the number of skills. Skills beyond this number are left out of the prompt, and the model finds them by keyword with list_skills.',
  loadedMaxRatioLabel: 'Total limit of loaded skills (share of the model window)',
  loadedMaxRatioDescription:
    'The largest share of the model window used this time that the bodies of the skills loaded in a session may take together, estimated in tokens; 0.01 to 0.5. Loading a skill beyond it unloads the least recently used ones; a skill that is over it on its own is not loaded.',
  discoveryEnabledLabel: 'List skills in the prompt',
  discoveryEnabledDescription:
    'List the skills this session can use in the system prompt, one line each with name and description, only when the model can see load_skill; when off, the list is left out and the bodies of loaded skills are still injected.',
  skills: 'Skills',
  delete: 'Delete',
  deleteConfirm: "Delete this skill's whole directory (including scripts, references and assets)?",
  skillMissing: 'Skill {name} does not exist',
  readOnly: 'Skill {name} comes from {source} and is read-only',
  deleted: 'Deleted skill {name}',
  deleteDirFailed: 'Failed to delete the skill directory {path}: {error}',
  promote: 'Promote to global',
  notPromotable: 'Skill {name} cannot be promoted: only skills from a project folder can be promoted to global',
  promoted: 'Promoted skill {name} to global',
  promoteFailed: 'Failed to promote skill {name}: {error}',
  status: 'Status',
  enabledState: 'Enabled',
  enabledByName: 'Enabled (by name)',
  disabledState: 'Not enabled',
  someEnabled: 'Partly enabled',
  enable: 'Enable',
  disable: 'Disable',
  inherit: 'Inherit',
  resetDefault: 'Reset to default',
  noLayer:
    'This session has no such layer: a child session has only its own layer, and an empty record kept by id or a session whose place has no record yet has no place layer',
  noPlaceLayer:
    'Nothing to list at this layer: a child session has only its own layer, and an empty record kept by id or a session whose place has no record yet has no place layer',
  childOnly: 'Nothing to list at this layer: a child session has only its own layer',
  noLoadSkill:
    'The tools chosen for this session do not include load_skill: enabled skills are not listed to the model and cannot be loaded',
  noSkills: 'No skills yet',
  name: 'Name',
  description: 'Description',
  files: 'Attached files',
  fileCounts: 'Scripts {scripts, number} / References {references, number} / Assets {assets, number}',
  list: '{items, list}',
  license: 'License',
  location: 'Location',
  source: 'Source',
  alias: 'Name pointing only to it',
  place: 'Place',
  scripts: 'Scripts',
  references: 'References',
  assets: 'Assets',
  body: 'SKILL.md body',
  groupLabel: 'Using skills',
  groupSummary:
    'Query and load reusable Agent Skills (compatible with the Anthropic SKILL.md standard), read the files attached to a skill',
  enabledLabel: 'Enabled skills',
  enabledDescription:
    'Which skills this session can use: * means all skills, an empty list enables none; a name covers every skill with that name, a name with a short hash only that one. The skill list in the prompt, the skills command, listing and loading only see the enabled ones',
  allSkills: 'All skills',
  optionDescription: '{description} (source: {source})',
  skillsCommandDescription:
    "List the skills this session can use; with a name, load that skill into this session, and send any words after the name to her as this turn's input",
  skillsNameArgument: 'The skill to load: its listed name, or the form with the short hash',
  skillsMessageArgument: "Words to send her as this turn's input after loading, exactly as typed",
  noUsableSkills:
    'This session has no usable skills: a skill must be enabled in this session, and the model must see the load_skill tool (in the "Using skills" tool group)',
  usableSkillsHeader: 'Skills this session can use ({count, number}); she loads one when you name it:',
  usableSkillLine: '{name}: {description}',
  skillLoaded: 'Loaded skill {name}; her replies from now on can use it.',
  unknownSkill: 'No skill {name} among the skills this session can use. Use {prefix}skills to see them.',
  invalidTitle: 'Skill {file} was not registered',
  invalidDetail: 'Fix this file; it is reread and registered on the next turn. Reason: {reason}',
  bundledDetail:
    'It comes with the plugin {plugin}: update that plugin, or tell its author the reason. Reason: {reason}',
  noFrontmatter:
    'The file does not start with a header between two --- lines, or the header is longer than 8192 characters or not plain YAML key-value pairs (quote values that contain a colon followed by a space or start with &, *, ! or %)',
  missingFields: 'The header must have name and description, both non-empty text',
  nameTaken: 'The name {name} is the same as the name or alias of {other}; choose another name',
});
