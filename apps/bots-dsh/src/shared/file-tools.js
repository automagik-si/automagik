// DSH 0.2.2-rc.2 and rc.3 register these filesystem, editor and Office tools. No Node
// imports, so the client reads the same list as the host.
export const FILE_TOOLS = Object.freeze([
  'apply_patch', 'edit', 'glob', 'grep', 'office_convert', 'office_recalculate',
  'office_render', 'read', 'read_image', 'str_replace_editor', 'write',
])
