// What a start tells its keeper about the profile: the fields beside `result` in the status file
// and `update` in the health report. Everything is rebuilt here from fixed words, package names
// and versions, on writing and on reading, so no path, setting or installer text gets through.
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { FOLLOW_INSTALL_LOG, FOLLOW_STATUS, packageHash, readJson, releaseVersion } from './profile-state.mjs'

const RESTART = 'then restart the server.'
const PREVIOUS = 'then update again.'
const ROLLBACKS = {
  'disk-full': ['The data volume ran out of space during the update.', `Free space on the data volume, ${RESTART}`],
  'copy-failed': ['The profile could not be copied: something in it is a link, has an unexpected type or cannot be read.',
    `Replace the link or correct the permissions in the profile folder, or in backups in the DSH home, ${RESTART}`],
  'added-plugin-missing': ['An added plugin is listed in the profile but is not installed.',
    `On the previous image, reinstall or remove that plugin, ${PREVIOUS}`],
  'added-plugin-source-missing': ['The folder or archive an added plugin was installed from is gone.',
    `Put it back where it was, ${RESTART} Or, on the previous image, remove that plugin, ${PREVIOUS}`],
  'packages-unmergeable': ["The profile's package.json or lock could not be merged with the image's.",
    `Restore both files from a backup, ${RESTART}`],
  'patch-unmergeable': ["The profile's cordis.patch.yml could not be merged with the image's.",
    `Correct cordis.patch.yml, ${RESTART}`],
  'inputs-failed': ["The image's package files could not be written to the profile.",
    `Check pnpm-lock.yaml, pnpm-workspace.yaml and the permissions of the data volume, ${RESTART}`],
  'plugin-refused': ['DSH refused to install an added plugin made for another DSH version.',
    `On the previous image, update or remove that plugin, ${PREVIOUS}`],
  'plugin-not-cached': ["A package is missing from the volume's cache, and updates install offline.",
    `On the previous image, reinstall the added plugin that is, or needs, that package, ${PREVIOUS}`],
  'install-timeout': ['The install did not finish in time.', 'Restart the server when the machine is less busy.'],
  'install-failed': ['The install failed.', `Read ${FOLLOW_INSTALL_LOG} in the DSH home, correct the cause, ${RESTART}`],
  'install-incomplete': ["The install ended without the image's plugin versions.",
    `Read ${FOLLOW_INSTALL_LOG} in the DSH home, correct the cause, ${RESTART}`],
  'added-plugin-changed': ['The install did not bring back an added plugin at the version it had.',
    `On the previous image, reinstall or remove that plugin, ${PREVIOUS}`],
  'profile-unloadable': ["This image's DSH cannot read the profile, so the server could not start.",
    `On the previous image, correct cordis.patch.yml, ${PREVIOUS}`],
  'profile-changed': ['The profile was edited while the update ran.', 'Restart the server to update with the edit.'],
  'update-failed': ['The update failed before the new profile was in place.', `Check the data volume, ${RESTART}`],
}
export const rollbackCodes = Object.keys(ROLLBACKS)
const DEFAULT_STEP = `In cordis.patch.yml, switch this preset on, or choose another default preset, ${RESTART}`
const PRESET_STEP = `In cordis.patch.yml, replace or remove these tools, or remove the preset if no Bot uses it, ${RESTART}`

const NAME = /^(?:@[\w.-]{1,64}\/)?[\w-][\w.-]{0,127}$/
const ITEM = /^(?:@[\w.-]{1,64}\/)?[\w-][\w.-]{0,127}(?:@[\w.+-]{1,64})?$/
const RANGE = /^[\w.+\-<>=~^*| ]{1,128}$/
const DETAIL = /^E[A-Z0-9_]{2,60}$/
const SKIPS = ['dsh-version', 'not-installed', 'not-loadable', 'unreadable']
const matches = (pattern, value) => typeof value === 'string' && pattern.test(value)
const list = value => Array.isArray(value) ? value.slice(0, 64) : []

function rollbackOf({ code, items, detail }) {
  const known = Object.hasOwn(ROLLBACKS, code) ? code : 'update-failed'
  const [reason, step] = ROLLBACKS[known]
  const named = list(items).filter(item => matches(ITEM, item))
  return { code: known, reason, step, ...(named.length ? { items: named } : {}), ...(matches(DETAIL, detail) ? { detail } : {}) }
}

/**
 * The safe form of a report. `whole` is true when every plugin and Bot preset that is on can
 * load, false when one cannot, and null when that could not be checked. It is absent, with the
 * lists, when nothing checked it.
 */
export function followReport({ dsh, whole, skippedPlugins, brokenPresets, defaultPresetBroken, keptRows, rollback }) {
  const report = {}
  if (whole !== undefined) report.whole = typeof whole === 'boolean' ? whole : null
  if (typeof report.whole === 'boolean') {
    report.dsh = releaseVersion(dsh) ? dsh : null
    report.skippedPlugins = list(skippedPlugins).filter(plugin => matches(NAME, plugin?.name)).map(({ name, version, reason, requires }) => ({
      name, version: releaseVersion(version) ? version : null, reason: SKIPS.includes(reason) ? reason : 'not-loadable',
      ...(matches(RANGE, requires) ? { requires } : {}),
    }))
    report.brokenPresets = list(brokenPresets).filter(Boolean).map(({ preset, tools }) => ({
      preset: matches(NAME, preset) ? preset : null, tools: list(tools).filter(tool => matches(NAME, tool)),
      step: list(tools).length ? PRESET_STEP : DEFAULT_STEP,
    }))
    report.defaultPresetBroken = typeof defaultPresetBroken === 'boolean' ? defaultPresetBroken : null
  }
  if (Array.isArray(keptRows)) report.keptRows = list(keptRows).filter(id => matches(NAME, id))
  if (rollback) report.rollback = rollbackOf(rollback)
  return report
}

/** The last start's report, only while it still describes this image and this package manifest. */
export function readFollowReport({ dshHome, profile, build }) {
  try {
    const path = join(dshHome, FOLLOW_STATUS)
    const status = lstatSync(path, { throwIfNoEntry: false })?.isFile() ? readJson(path) : undefined
    if (status?.version !== 1 || status.imageVersion !== build?.automagik || status.packageSha256 !== packageHash(profile)) return undefined
    const report = followReport(status)
    if (!Object.keys(report).length) return undefined
    return { result: matches(/^[a-z-]{1,40}$/, status.result) ? status.result : null, ...report }
  } catch { return undefined }
}

const WHY_OFF = {
  'not-installed': 'is not installed',
  'not-loadable': 'cannot be loaded by this DSH',
  unreadable: 'has a package.json that cannot be read',
}

/** The same report as lines for the startup log. Nothing to say means no line. */
export function reportLines({ whole, dsh, skippedPlugins = [], brokenPresets = [], defaultPresetBroken, keptRows = [], rollback } = {}) {
  const lines = []
  if (rollback) {
    const named = [...(rollback.items ?? []), rollback.detail].filter(Boolean)
    lines.push(`update not applied (${rollback.code}): ${rollback.reason} ${rollback.step}${named.length ? ` [${named.join('; ')}]` : ''}`)
  }
  if (whole === null) lines.push('could not check which plugins and Bot presets this DSH will load')
  if (whole === false && !dsh) lines.push('this DSH cannot read the profile, so the server cannot start')
  for (const { name, version, reason, requires } of skippedPlugins) {
    lines.push(`plugin off: ${name}${version ? ` ${version}` : ''} ${reason === 'dsh-version'
      ? `needs DSH ${requires ?? 'of another version'}; this image has ${dsh}` : WHY_OFF[reason]}`)
  }
  if (defaultPresetBroken) {
    lines.push('the default Bot preset cannot start: every chat made without naming another preset fails, normally the main Bot\'s too')
  }
  for (const { preset, tools, step } of brokenPresets) {
    lines.push(`Bot preset cannot start: ${preset ?? (tools.length ? 'one without a plain id' : 'the default one')} ${tools.length ? `needs ${tools.join(', ')}, which is not installed` : 'is missing or switched off'}. ${step}`)
  }
  if (keptRows.length) lines.push(`kept as this profile has them, not as the image ships them: ${keptRows.join(', ')}`)
  return lines
}
