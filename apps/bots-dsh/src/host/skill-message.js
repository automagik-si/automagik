export const SKILL_SOURCE = 'automagik-skill'
export const SKILL_NOTICE = 'automagik-skill-notice'
export const AGY_OFF_SKILLS_NOTICE = 'Skills cannot be loaded in Antigravity with native tools off on this version'
export const SKILL_TOOL = 'load_skill'
const SKILL_FILES_LISTED = 50

export function skillText(skill) {
  const folder = skill.folder
  if (typeof folder?.path !== 'string' || !folder.path || /[\r\n\u0085\u2028\u2029\p{Cc}\p{Cf}]/u.test(folder.path) ||
      !Array.isArray(folder.files) || folder.files.length === 0) return skill.content

  const rows = folder.files.slice(0, SKILL_FILES_LISTED).map(({ path, interpreter }) =>
    `- ${path}${interpreter ? ` (script: ${interpreter})` : ''}`)
  const remaining = folder.files.length - SKILL_FILES_LISTED
  if (remaining > 0) rows.push(`- and ${remaining} more ${remaining === 1 ? 'file' : 'files'}: list the folder to see them`)
  return [skill.content, '', '---', 'Skill files (read-only folder; the paths below are relative to it):',
    folder.path, ...rows, 'The files are not executable. Run a script by passing it to its interpreter with your own shell tool.'].join('\n')
}

export const personParts = content => Array.isArray(content)
  ? content.filter(part => part?.automagikSkill?.kind !== SKILL_SOURCE) : []

// The conversation shows the person's original wording. Only the sanitized text
// is stored in message content, which is also read directly by DSH's title code.
export function chatPersonParts({ content, source }) {
  const original = source?.automagikSkillOriginalText
  if (!original || !Array.isArray(content)) return personParts(content)
  return personParts(content.map((part, index) => part?.type === 'text' && typeof original[index] === 'string'
    ? { ...part, text: original[index] } : part))
}
