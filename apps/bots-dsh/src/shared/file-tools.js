// Keep the old names in the Files switch's persisted list. Its digest records
// exactly which denials the switch added, so rewriting them would lose ownership.
export const DOCUMENT_RENAMES = new Map([
  ['office_convert', 'document_convert'],
  ['office_recalculate', 'document_recalculate'],
  ['office_render', 'document_render'],
])

export const FILE_TOOLS = Object.freeze([
  'apply_patch', 'edit', 'glob', 'grep', 'office_convert', 'office_recalculate',
  'office_render', 'read', 'read_image', 'str_replace_editor', 'write',
])
