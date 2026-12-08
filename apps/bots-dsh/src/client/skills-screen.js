import { createElement as h, Fragment, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { DEFAULT_SKILL_MODE } from '../shared/skill-mode.js'
import { CheckIcon, ChevronLeftIcon, ChevronRightIcon, ClockIcon, CloseIcon, FileIcon, FolderIcon, GlobeIcon,
  InfoIcon, PencilIcon, PlusIcon, ShieldIcon, SparkIcon, TrashIcon } from './icons.js'
import { hostText, t } from './i18n.js'
import { lineDiff } from './learning-card-model.js'
import { Segmented } from './motion.js'
import { botAssignments, fallbackReviewLabel, filterSkills, renderAssignment, renderBoard, renderEmpty, renderFilters,
  renderLegend, renderSkillBots, renderSkillGlyph, renderSkillSeal, shortRevision, skillColumns, skillKind,
  skillSource, skillTime } from './skills-board.js'
import { bootView, isRetired, mountedViewer } from './viewer.js'

export const SKILLS_PANEL = 'automagik-skills'
const archiveFile = name => /\.(?:zip|tar\.gz|tgz)$/i.test(name)
const archiveAccept = '.zip,.tar.gz,.tgz'
const treeSkill = item => item?.source?.kind === 'folder' || item?.source?.kind === 'archive'
const viewerRole = () => mountedViewer()?.role ?? bootView()?.role ?? 'owner'
const treeNote = () => t("Bots get this skill's scripts and references in a read-only folder, with its path, each time they use the skill. A script runs only through the Bot's own shell and permissions.")

export function canManageSkills() {
  if (isRetired()) return false
  const role = viewerRole()
  return role === 'owner' || role === 'admin'
}

const EMPTY = { skills: [], active: {} }
export function useSkillLibrary(actions) {
  const [library, setLibrary] = useState(EMPTY)
  const [error, setError] = useState('')
  const [loaded, setLoaded] = useState(() => typeof actions?.skillLibrary !== 'function')
  const sequence = useRef(0)
  const refresh = async signal => {
    const request = ++sequence.current
    try {
      const result = await actions.skillLibrary(signal)
      if (!signal?.aborted && request === sequence.current && Array.isArray(result?.skills) && result.active) setLibrary(result)
    } catch (failure) {
      if (!signal?.aborted && request === sequence.current) setError(hostText(failure.message))
    } finally {
      if (!signal?.aborted) setLoaded(true)
    }
  }
  const drop = name => {
    sequence.current++
    const withoutSkill = skills => skills.filter(skill => (typeof skill === 'string' ? skill : skill.name) !== name)
    setLibrary(current => ({ ...current, skills: withoutSkill(current.skills),
      active: Object.fromEntries(Object.entries(current.active).map(([id, skills]) => [id, withoutSkill(skills)])) }))
  }
  useEffect(() => {
    if (typeof actions?.skillLibrary !== 'function') return
    const controller = new window.AbortController()
    void refresh(controller.signal)
    return () => controller.abort()
  }, [actions])
  return { library, error, loaded, setError, refresh, drop }
}

function Field({ label, value, onChange, disabled, maxLength, multiline, readOnly, className }) {
  return h('label', { className: className ? `bt-skb-field ${className}` : 'bt-skb-field' },
    h('span', { className: 'bt-skb-field-label' }, label),
    h(multiline ? 'textarea' : 'input', {
      className: multiline ? 'bt-input bt-input-area' : 'bt-input', value, disabled, readOnly, maxLength,
      spellCheck: false, onChange: event => onChange(event.target.value),
    }))
}

export async function skillFileBytes(file) {
  if (file.size > 65_536) throw new Error(t('The skill is over 64 KiB. Shorten it.'))
  const bytes = new Uint8Array(await file.arrayBuffer())
  if (bytes.length > 65_536) throw new Error(t('The skill is over 64 KiB. Shorten it.'))
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

async function skillArchiveBytes(file) {
  const limit = 6 * 1024 * 1024
  const tooLarge = () => new Error(t('The skill archive is over 6 MiB.'))
  if (file.size > limit) throw tooLarge()
  const bytes = new Uint8Array(await file.arrayBuffer())
  if (bytes.length > limit) throw tooLarge()
  const chunks = []
  const chunkSize = 24_576
  for (let start = 0; start < bytes.length; start += chunkSize) {
    chunks.push(btoa(String.fromCharCode(...bytes.subarray(start, start + chunkSize))))
  }
  return chunks.join('')
}

function notice(tone, Icon, content, role) {
  return h('div', { className: `bt-skb-notice bt-skb-notice-${tone}`, role }, h(Icon), content)
}

function heldNotice(reason) {
  return notice('warn', InfoIcon, h('p', null, hostText(reason)))
}

function SkillReport({ report, title, tone = 'warn' }) {
  if (!report) return null
  const label = fallbackReviewLabel(report.review)
  const status = report.refused ? 'bad' : !report.needsConfirm && label && !report.findings?.length ? 'info' : tone
  const heading = title ?? (report.needsConfirm ? t('Review the warnings, then save again to confirm.')
    : label && !report.findings?.length ? null : t('Warnings'))
  return h('div', { className: `bt-skb-notice bt-skb-notice-${status} bt-skb-report`, role: 'status' },
    h(report.refused ? ShieldIcon : InfoIcon),
    report.refused
      ? h('p', { className: 'bt-danger bt-set-hint', role: 'alert' }, hostText(report.message))
      : heading ? h('p', null, heading) : null,
    label ? h('p', { className: 'bt-skb-muted' }, label) : null,
    report.truncated ? h('p', { className: 'bt-skb-muted' },
      t('Only retained findings are shown. This review cannot be confirmed.')) : null,
    report.findings?.length ? h('ul', null, report.findings.map(({ rule, line, reason, path, file, severity, injection, detail }, index) => {
      const source = path ?? file
      return h('li', { key: `${rule ?? file}:${index}` },
        [injection ? t('Prompt injection') : null, severity ? t(severity) : null, hostText(reason),
          detail, source ? `${source}${line ? `:${line}` : ''}` : line].filter(Boolean).join(' · '))
    })) : null)
}

function TreeDetails({ view }) {
  const { tree = [], scripts = [], references = [], skipped } = view
  const interpreters = new Map(scripts.map(script => [script.path, script.interpreter]))
  const referencePaths = new Set(references)
  return h('div', { className: 'bt-skb-report' },
    tree.length ? h('ul', { className: 'bt-skb-tree-files' }, tree.map(({ path, size }) => {
      const interpreter = interpreters.get(path)
      return h('li', { key: path },
        h('code', null, path), ' · ', t('{size} bytes', { size }),
        interpreter ? ` · ${interpreter}` : null,
        referencePaths.has(path) ? ` · ${t('Reference file')}` : null)
    })) : null,
    skipped ? h('p', { className: 'bt-skb-muted' }, t('Skipped files: {count}', { count: skipped })) : null,
    tree.length > 1 ? notice('info', InfoIcon, h('p', null, treeNote())) : null)
}

function TreeDiff({ diff }) {
  if (!diff) return null
  const fileGroup = (title, rows, before, after) => rows.length ? h('details', { key: title, className: 'bt-skb-disclosure' },
    h('summary', null, h(ChevronRightIcon), title, h('span', { className: 'bt-skb-diff-count' }, rows.length)),
    rows.map(row => {
      const left = before(row)
      const right = after(row)
      return h('div', { key: row.path, className: 'bt-skb-diff-file' },
        left === undefined || right === undefined
          ? h('div', null, h('code', null, row.path),
            h('p', { className: 'bt-skb-muted' }, t('Too large to show line by line.')))
          : skillSheet(lineDiff(left, right).map(({ kind, line }) => ({
            text: `${kind === 'added' ? '+' : kind === 'removed' ? '-' : ' '} ${line}`,
            className: kind === 'added' ? 'bt-skb-diff-add' : kind === 'removed' ? 'bt-skb-diff-remove' : '',
          })), row.path))
    })) : null
  return h('div', { className: 'bt-skb-report' },
    diff.findings.new.length ? h(SkillReport, { title: t('New findings'), report: { findings: diff.findings.new } }) : null,
    diff.findings.gone.length ? h(SkillReport, { title: t('Gone findings'), tone: 'ok', report: { findings: diff.findings.gone } }) : null,
    diff.held ? notice('warn', InfoIcon, h('p', null, t('The saved version could not be verified; this replaces it.'))) : null,
    diff.files ? [
      fileGroup(t('Added files'), diff.files.added, () => '', row => row.text),
      fileGroup(t('Removed files'), diff.files.removed, row => row.text, () => ''),
      fileGroup(t('Changed files'), diff.files.changed, row => row.beforeText, row => row.afterText),
    ] : null)
}

function useTreePreview({ item, preview, actions, saved }) {
  const [view, setView] = useState(preview ?? null)
  const [pending, setPending] = useState(null)
  const [error, setError] = useState('')
  const [typing, setTyping] = useState(false)
  const [path, setPath] = useState('')
  const run = async (task, stage = 'preview') => {
    setError('')
    setPending(stage)
    try { await task() } catch (failure) { setError(hostText(failure.message)) }
    finally { setPending(null) }
  }
  const request = async input => {
    const result = await actions.saveSkill({ ...input, preview: true, ...(item ? { edit: true, name: item.name } : {}) })
    if (result.expired) { setError(expiredResult(result.kind)); return }
    setView(result)
    setTyping(false)
  }
  return {
    view, busy: pending !== null, saving: pending === 'save', error, typing, path, setPath,
    cancelPath: () => setTyping(false),
    fromFile: file => run(async () => request({ source: 'archive', fileName: file.name, fileBytes: await skillArchiveBytes(file) })),
    fromFolder: onChoose => run(async () => {
      const folders = await actions.folders()
      if (folders?.picker !== 'native') { setTyping(true); onChoose?.(); return }
      const path = await actions.folderPick()
      if (path) {
        onChoose?.()
        await request({ source: 'folder', path })
      }
    }),
    usePath: () => run(() => request({ source: 'folder', path })),
    fromLink: url => run(() => request({ source: 'link', url })),
    confirmStored: report => run(async () => {
      const result = await actions.saveSkill({ name: item.name, edit: true, reviewHash: item.reviewHash, confirm: report.needsConfirm })
      if (result.expired) setError(expiredResult(result.kind))
      else if (result.refused || result.needsConfirm) setView(result)
      else await saved()
    }, 'save'),
    save: () => run(async () => {
      const result = await actions.saveSkill({ token: view.token, name: view.name,
        ...(view.needsConfirm ? { confirm: view.needsConfirm } : {}) })
      if (result.expired) { setError(expiredResult(result.kind)); return }
      if (result.refused || result.needsConfirm) setView({ ...view, ...result, ...(result.refused ? { token: undefined } : {}) })
      else await saved()
    }, 'save'),
  }
}

function FolderPath({ tree, disabled }) {
  return tree.typing ? h('div', { className: 'bt-skb-folder-path' },
    h(Field, { label: t('Full path of a folder'), value: tree.path, disabled, onChange: tree.setPath }),
    h('button', { type: 'button', className: 'bt-skb-btn', disabled: disabled || !tree.path,
      onClick: tree.usePath }, t('Use this folder'))) : null
}

function workHead(kind, title, item, eyebrow) {
  const label = eyebrow ?? (item ? skillSource(kind) : null)
  return h('div', { className: 'bt-skb-work-head' }, renderSkillGlyph(kind),
    h('div', null, label ? h('span', { className: 'bt-skb-muted' }, label) : null, h('h2', null, title)),
    item ? renderSkillSeal(item) : null)
}

function workFoot(left, ...right) {
  return h('div', { className: 'bt-skb-work-foot' }, left, h('div', { className: 'bt-skb-work-actions' }, right))
}

function cancelButton(onClose, disabled) {
  return h('button', { type: 'button', className: 'bt-skb-btn bt-skb-quiet', disabled, onClick: onClose }, t('Cancel'))
}

function reviewStatus(rowReview) {
  return rowReview ? (rowReview.report ? SkillReport({ report: rowReview.report })
    : h('p', { className: 'bt-skb-muted', role: 'status' }, t('Checking the skill…'))) : null
}

function deleteButton(detail, disabled) {
  const className = detail.confirmDelete ? 'bt-skb-btn bt-skb-danger bt-skb-armed' : 'bt-skb-btn bt-skb-quiet bt-skb-danger'
  return h('button', { type: 'button', className, disabled,
    onClick: detail.delete }, h(TrashIcon), detail.confirmDelete ? t('Click again to delete.') : t('Delete'))
}

function deleteNotice(detail) {
  return detail?.confirmDelete ? notice('bad', TrashIcon, h('p', null, t('Click again to delete.')), 'status') : null
}

function reviewButton(item, detail, disabled, saving) {
  const className = item.held && !saving ? 'bt-skb-btn bt-skb-primary' : 'bt-skb-btn'
  return item.reviewHash ? h('button', { type: 'button', className, disabled,
    onClick: detail.review }, h(ShieldIcon), t('Review skill')) : null
}

function skillSheet(content, title = 'SKILL.md') {
  if (content == null) return null
  const lines = typeof content === 'string' ? content.split('\n').map(text => ({ text })) : content
  return h('div', { className: 'bt-skb-sheet' },
    h('strong', null, title), h('pre', null, lines.map(({ text, className }, index) =>
      h('span', { key: index, className: className ? `bt-skb-sheet-line ${className}` : 'bt-skb-sheet-line' },
        h('span', { 'aria-hidden': true, className: 'bt-skb-line-number' }, String(index + 1)), h('code', null, text)))))
}

function skillFacts(item, ...sourceFacts) {
  const review = item.review?.status === 'done' && (fallbackReviewLabel(item.review) ?? t('Reviewed by a model'))
  const facts = [
    ...sourceFacts,
    review ? h('span', { key: 'review' }, h(ShieldIcon), review) : null,
    item.check?.ranAt ? h('span', { key: 'checked' }, h(ClockIcon), t('Checked {time}', { time: skillTime(item.check.ranAt) })) : null,
    item.scripts?.length ? h('span', { key: 'scripts' }, t('Scripts: {count}', { count: item.scripts.length })) : null,
    item.references?.length ? h('span', { key: 'references' }, t('References: {count}', { count: item.references.length })) : null,
  ].filter(Boolean)
  return facts.length ? h('div', { className: 'bt-skb-facts' }, facts) : null
}

function SkillDetails({ item, report, detail, readOnly }) {
  return h('div', { className: 'bt-skb-work-view' },
    workHead(skillKind(item), item.name, item),
    h('div', { className: 'bt-skb-work-body' },
      item.description ? h('p', { className: 'bt-skb-muted' }, item.description) : null,
      skillFacts(item), item.held ? heldNotice(item.held) : null,
      skillSheet(item.content), reviewStatus(detail.rowReview), SkillReport({ report }), deleteNotice(detail),
      workFoot(deleteButton(detail, readOnly), reviewButton(item, detail, readOnly),
        h('button', { type: 'button', className: 'bt-skb-btn bt-skb-primary', disabled: readOnly,
          onClick: detail.edit }, h(PencilIcon), t('Edit'))),
      detail.bots))
}

function TreePreview({ tree, onClose, readOnly }) {
  const { view, busy, error } = tree
  return h('div', { className: 'bt-skb-work-view' },
    workHead(skillKind(view), view.name, null, t('Preview')),
    h('div', { className: 'bt-skb-work-body' },
      view.description ? h('p', { className: 'bt-skb-muted' }, view.description) : null,
      view.source?.kind === 'link' ? revisionChips(view.source) : null,
      view.keyNames?.length ? h('p', { className: 'bt-skb-muted' }, t('Declared key names'), ' · ', view.keyNames.join(', ')) : null,
      h(TreeDetails, { view }),
      h(TreeDiff, { diff: view.diff }),
      view.refused || view.findings?.length || fallbackReviewLabel(view.review) ? h(SkillReport, { report: view }) : null,
      error ? h('p', { className: 'bt-danger bt-set-hint', role: 'alert' }, error) : null),
    workFoot(null, cancelButton(onClose, tree.saving),
      view.token && !view.refused ? h('button', { type: 'button', className: 'bt-skb-btn bt-skb-primary', disabled: readOnly || busy,
        onClick: tree.save }, t('Save')) : null))
}

function expiredResult(kind) {
  return kind === 'check' || kind === 'apply'
    ? t('This result is no longer available. Check for update again.')
    : t('This result is no longer available. Save the skill again.')
}

function revisionChips(source, key) {
  return h('span', { key, className: 'bt-skb-revision' },
    [source.host, source.ref, shortRevision(source)].map((part, index) => part ? h('code', { key: index }, part) : null))
}

function LinkDetails({ item, report, actions, onClose, saved, readOnly, detail, checkedAt }) {
  const tree = useTreePreview({ item, actions, saved })
  const current = tree.view ?? report
  const disabled = readOnly || tree.busy
  const confirming = current?.needsConfirm && item.reviewHash
  return h('div', { className: 'bt-skb-work-view' },
    workHead('link', item.name, item),
    h('div', { className: 'bt-skb-work-body' },
      item.description ? h('p', { className: 'bt-skb-muted' }, item.description) : null,
      skillFacts(item, item.source ? revisionChips(item.source, 'source') : null),
      item.held ? heldNotice(item.held) : null,
      checkedAt !== undefined ? notice('ok', CheckIcon, h('p', null, t('Up to date · checked {time}', { time: skillTime(checkedAt) })), 'status') : null,
      item.source?.fetchedAt ? h('p', { className: 'bt-skb-muted bt-skb-fetched' },
        h(ClockIcon), t('Fetched {time}', { time: skillTime(item.source.fetchedAt) })) : null,
      item.held ? null : skillSheet(item.content),
      reviewStatus(detail.rowReview), SkillReport({ report: current }),
      tree.error ? h('p', { className: 'bt-danger bt-set-hint', role: 'alert' }, tree.error) : null,
      deleteNotice(detail),
      workFoot(deleteButton(detail, disabled), cancelButton(onClose, tree.saving), reviewButton(item, detail, disabled, confirming),
        item.checkable ? h('button', { type: 'button', className: 'bt-skb-btn bt-skb-primary', disabled,
          onClick: detail.check }, h(ClockIcon), t('Check for update')) : null,
        confirming ? h('button', { type: 'button', className: 'bt-skb-btn bt-skb-primary',
          disabled, onClick: () => tree.confirmStored(current) }, t('Save')) : null),
      detail.bots))
}

function LinkUpdate({ report, actions, onClose, saved, readOnly, usedBy }) {
  const [view, setView] = useState(report)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const apply = async () => {
    setBusy(true)
    setError('')
    try {
      const result = await actions.saveSkill({ update: 'apply', token: view.token, name: view.name,
        ...(view.needsConfirm ? { confirm: view.needsConfirm } : {}) })
      if (result.saved) await saved()
      else if (result.expired) {
        setError(expiredResult(result.kind ?? 'apply'))
        setView({ ...view, token: undefined })
      } else setView({ ...view, ...result, ...(result.refused ? { token: undefined } : {}) })
    } catch (failure) { setError(hostText(failure.message)) }
    finally { setBusy(false) }
  }
  const changeItem = (label, rows, show) => rows?.length
    ? h('div', { key: label, className: 'bt-skb-delta-item' },
      h('dt', null, t(label)), h('dd', null, h('code', null, rows.map(show).join(', '))))
    : null
  const delta = [
    changeItem('New endpoints', view.endpoints?.new, entry => entry.origin ?? entry.host),
    changeItem('Removed endpoints', view.endpoints?.gone, entry => entry.origin ?? entry.host),
    changeItem('New scripts', view.scriptChanges?.new, entry => entry.path),
    changeItem('Removed scripts', view.scriptChanges?.gone, entry => entry.path),
    changeItem('New key names', view.keyNames?.new, key => key),
    changeItem('Removed key names', view.keyNames?.gone, key => key),
  ].filter(Boolean)
  const affected = view.usedBy ?? usedBy
  return h('div', { className: 'bt-skb-work-view' },
    workHead('link', view.name, null, t('Check for update')),
    h('div', { className: 'bt-skb-work-body' },
      view.previousSource && view.source ? h('div', { className: 'bt-skb-revision' },
        revisionChips(view.previousSource), ' → ', revisionChips(view.source)) : null,
      affected?.length ? h('p', { className: 'bt-skb-muted' }, t('Used by: {bots}', { bots: affected.map(bot => bot.name || bot.id).join(', ') })) : null,
      delta.length ? h('dl', { className: 'bt-skb-delta' }, delta) : null,
      view.diff?.held ? notice('warn', InfoIcon, h('p', null,
        t('The saved version could not be verified; Apply replaces it with the checked new content.'))) : null,
      view.diff?.held ? h(TreeDetails, { view }) : null,
      h(TreeDiff, { diff: view.diff?.held ? { ...view.diff, held: false } : view.diff }),
      view.refused || view.findings?.length || fallbackReviewLabel(view.review) ? h(SkillReport, { report: view,
        title: view.needsConfirm ? t('Review the warnings, then apply again to confirm.') : undefined }) : null,
      error ? h('p', { className: 'bt-danger bt-set-hint', role: 'alert' }, error) : null),
    workFoot(null, cancelButton(onClose, busy),
      view.token && !view.refused ? h('button', { type: 'button', className: 'bt-skb-btn bt-skb-primary',
        disabled: readOnly || busy, onClick: apply }, t('Apply')) : null))
}

function TreeForm({ item, report, preview, actions, onClose, saved, readOnly, detail }) {
  const tree = useTreePreview({ item, preview, actions, saved })
  const input = useRef(null)
  if (tree.view?.preview) return h(TreePreview, { tree, onClose, readOnly })
  const disabled = readOnly || tree.busy
  const current = tree.view ?? report
  const confirming = current?.needsConfirm && item.reviewHash
  return h('div', { className: 'bt-skb-work-view' },
    workHead(skillKind(item), item.name, item),
    h('div', { className: 'bt-skb-work-body' },
      item.description ? h('p', { className: 'bt-skb-muted' }, item.description) : null,
      skillFacts(item), item.held ? heldNotice(item.held) : null,
      h(TreeDetails, { view: item }),
      reviewStatus(detail?.rowReview),
      current ? h(SkillReport, { report: current }) : null,
      h('div', { className: 'bt-skb-replace' },
        h('button', { type: 'button', className: 'bt-skb-btn', disabled,
          onClick: () => input.current?.click() }, t('Replace from file')),
        viewerRole() === 'owner' ? h('button', { type: 'button', className: 'bt-skb-btn',
          disabled, onClick: () => tree.fromFolder() }, t('Replace from folder')) : null,
        h('input', { ref: input, type: 'file', accept: archiveAccept, hidden: true, disabled, onChange: event => {
          const file = event.target.files?.[0]
          event.target.value = ''
          if (file) return tree.fromFile(file)
        } })),
      h(FolderPath, { tree, disabled }),
      tree.busy ? h('p', { className: 'bt-skb-muted', role: 'status' }, t('Checking the skill…')) : null,
      tree.error ? h('p', { className: 'bt-danger bt-set-hint', role: 'alert' }, tree.error) : null,
      deleteNotice(detail),
      workFoot(detail ? deleteButton(detail, disabled) : null, cancelButton(onClose, tree.saving),
        detail ? reviewButton(item, detail, disabled, confirming) : null,
        confirming ? h('button', { type: 'button', className: 'bt-skb-btn bt-skb-primary', disabled,
          onClick: () => tree.confirmStored(current) }, t('Save')) : null),
      detail?.bots))
}

function SkillForm({ item, initial, actions, onClose, saved, readOnly, report, fromFolder, onDraftKind }) {
  const [draft, setDraft] = useState(() => ({
    name: item?.name ?? '', content: item?.content ?? '',
    source: item?.source?.kind ?? 'text', fileName: item?.source?.fileName,
    reviewHash: item?.reviewHash, ...initial,
  }))
  const [busy, setBusy] = useState(false)
  const [checking, setChecking] = useState(false)
  const [warning, setWarning] = useState(() => report ?? (item?.held && item.check?.verdict === 'warn' ? item.check : null))
  const [error, setError] = useState('')
  const [link, setLink] = useState('')
  const formRef = useRef(null)
  const fileInput = useRef(null)
  const tree = useTreePreview({ actions, saved })
  useEffect(() => {
    if (fromFolder && !readOnly && viewerRole() === 'owner') void tree.fromFolder()
  }, [fromFolder])
  const set = (key, value) => {
    setDraft(current => ({ ...current, [key]: value, reviewHash: undefined }))
    setWarning(null)
  }
  const pickSource = kind => {
    tree.cancelPath()
    onDraftKind?.(kind)
    if (kind === 'text') {
      setDraft(current => ({ ...current, source: 'text', fileName: undefined, fileBytes: undefined, reviewHash: undefined }))
      setWarning(null)
    } else if (draft.source !== kind) set('source', kind)
  }
  const disabled = readOnly || busy || tree.busy
  const chooseFile = async file => {
    if (!file || disabled) return
    if (!item && archiveFile(file.name)) {
      onDraftKind?.('archive')
      return tree.fromFile(file)
    }
    setError('')
    setBusy(true)
    try {
      const fileBytes = await skillFileBytes(file)
      setDraft(current => ({ ...current, source: 'file', fileName: file.name, fileBytes, reviewHash: undefined }))
      onDraftKind?.('file')
      setWarning(null)
    } catch (failure) {
      setError(hostText(failure.message))
    } finally { setBusy(false) }
  }
  const submit = async event => {
    event.preventDefault()
    if (disabled) return
    setBusy(true)
    setChecking(true)
    setError('')
    try {
      const input = draft.reviewHash === undefined ? draft : { reviewHash: draft.reviewHash }
      const result = await actions.saveSkill({ ...input, name: draft.name.trim(), edit: !!item,
        ...(warning?.needsConfirm ? { confirm: warning.needsConfirm } : {}) })
      if (result.expired) setError(expiredResult(result.kind))
      else if (result.needsConfirm || result.refused) setWarning(result)
      else await saved()
    } catch (failure) {
      setError(hostText(failure.message))
    } finally { setBusy(false); setChecking(false) }
  }
  if (tree.view) return h(TreePreview, { tree, onClose, readOnly })
  const kind = tree.typing ? 'folder' : draft.source
  const linking = !item && kind === 'link'
  const submitLink = event => {
    event?.preventDefault()
    if (!disabled && link.trim()) return tree.fromLink(link.trim())
  }
  const submitFolder = event => {
    event.preventDefault()
    if (!disabled && tree.path) return tree.usePath()
  }
  return h('form', { ref: formRef, className: 'bt-skb-work-view', onSubmit: linking ? submitLink : tree.typing ? submitFolder : submit,
    onKeyDown: event => {
      if (event.key !== 'Enter' || (!event.ctrlKey && !event.metaKey) || disabled) return
      event.preventDefault()
      formRef.current?.requestSubmit()
    } },
    item ? workHead(skillKind(item), item.name, item, t('Edit')) : workHead(kind, t('New skill')),
    h('div', { className: 'bt-skb-work-body' },
      item?.description ? h('p', { className: 'bt-skb-muted' }, item.description) : null,
      h('div', { className: 'bt-set-row bt-skill-source' },
        h(Segmented, { label: t('Source'), value: kind },
          h('button', { type: 'button', disabled, 'aria-pressed': kind === 'text',
            onClick: () => pickSource('text') }, h(SparkIcon), t('From text')),
          h('button', { type: 'button', disabled, 'aria-pressed': kind === 'file',
            onClick: () => pickSource('file') }, h(FileIcon), t('From file')),
          !item ? h('button', { type: 'button', disabled, 'aria-pressed': linking,
            onClick: () => pickSource('link') }, h(GlobeIcon), t('From link')) : null),
        !item && viewerRole() === 'owner' ? h('button', { type: 'button', className: 'bt-skb-source-folder', disabled,
          'aria-pressed': tree.typing, onClick: () => tree.fromFolder(() => onDraftKind?.('folder')) }, h(FolderIcon), t('From folder')) : null,
        h('input', { ref: fileInput, type: 'file', accept: `.md,.markdown,.txt${item ? '' : ',' + archiveAccept}`, hidden: true, disabled,
          onChange: event => {
            const file = event.target.files?.[0]
            event.target.value = ''
            return chooseFile(file)
          } })),
      h(FolderPath, { tree, disabled }),
      linking ? h(Field, { label: t('Link'), value: link, disabled, maxLength: 2048, onChange: setLink }) : null,
      linking ? h('p', { className: 'bt-skb-muted' }, t('The name comes from SKILL.md.')) : null,
      kind === 'file' ? h('button', { type: 'button', className: 'bt-skb-drop', disabled,
        onClick: () => fileInput.current?.click(), onDragOver: event => event.preventDefault(), onDrop: event => {
          event.preventDefault()
          return chooseFile(event.dataTransfer.files?.[0])
        } }, renderSkillGlyph('file'),
      h('span', { className: 'bt-skb-drop-copy' }, t('Drop a file or browse.'),
        h('small', { className: 'bt-skb-muted' }, '.md, .markdown, .txt · 64 KiB',
          item ? null : h('span', null, '.zip, .tar.gz, .tgz · 6 MiB')),
        draft.fileName ? h('code', null, draft.fileName) : null)) : null,
      linking || tree.typing ? null : h(Field, { label: t('Name'), className: 'bt-skb-name-field',
        value: draft.name, disabled, readOnly: !!item, maxLength: 32,
        onChange: value => set('name', value) }),
      !linking && !tree.typing && draft.fileBytes === undefined ? h(Field, { label: t('Skill instructions'), value: draft.content, disabled,
        multiline: true, onChange: value => set('content', value) }) : null,
      !linking && !tree.typing ? h('p', { className: 'bt-skb-muted' }, t('Saving runs a safety review and writes a short description.')) : null,
      checking || tree.busy ? h('p', { className: 'bt-skb-muted', role: 'status' }, t('Checking the skill…')) : null,
      SkillReport({ report: warning }),
      error || tree.error ? h('p', { className: 'bt-danger bt-set-hint', role: 'alert' }, tree.error || error) : null),
    workFoot(null, cancelButton(onClose, checking),
      linking ? h('button', { type: 'button', className: 'bt-skb-btn bt-skb-primary', disabled: disabled || !link.trim(),
        onClick: submitLink }, t('Preview'))
        : tree.typing ? null : h('button', { type: 'submit', className: 'bt-skb-btn bt-skb-primary', disabled }, item ? t('Save changes') : t('Save'))))
}

export function SkillsScreen({ actions, rosterSource, onBack }) {
  const roster = useSyncExternalStore(rosterSource.subscribe, rosterSource.getSnapshot)
  return canManageSkills() ? h(OwnerSkillsScreen, { actions, roster, onBack }) : null
}

function OwnerSkillsScreen({ actions, roster, onBack }) {
  const readOnly = !!roster?.readOnly
  const { library, loaded, error, setError, refresh, drop } = useSkillLibrary(actions)
  const [form, setForm] = useState(null)
  const formId = useRef(0)
  const [confirmDelete, setConfirmDelete] = useState(null)
  const openForm = value => {
    setConfirmDelete(null)
    setForm({ ...value, id: ++formId.current })
  }
  const [busy, setBusy] = useState(false)
  const [filters, setFilters] = useState({ search: '', source: '', status: '' })
  const [assignment, setAssignment] = useState(null)
  const [acting, setActing] = useState(null)
  const [assignmentWarning, setAssignmentWarning] = useState('')
  const assignmentLock = useRef(false)
  const assignmentTitle = useRef(null)
  const returnFocus = useRef(null)
  const searchInput = useRef(null)
  const scrollRef = useRef(null)
  const [rowReview, setRowReview] = useState(null)
  const [checkedLinks, setCheckedLinks] = useState({})
  const checkingLink = useRef(null)
  const [recovered, setRecovered] = useState([])
  const [recovering, setRecovering] = useState(() => Boolean(actions.resumeSkillSaves))
  const stopCheck = () => checkingLink.current?.abort()
  useEffect(() => stopCheck, [actions])
  const rememberCheck = (name, report) => setCheckedLinks(current => ({ ...current, [name]: report.checkedAt }))
  useEffect(() => {
    if (!actions.resumeSkillSaves) return
    const controller = new window.AbortController()
    const { signal } = controller
    setRecovering(true)
    void (async () => {
      try {
        const results = await actions.resumeSkillSaves(signal)
        if (signal.aborted) return
        const completed = results.flatMap(result => result.status === 'fulfilled' ? [result.value] : [])
        const forms = []
        for (const { form: initial, ...report } of completed) {
          if (report.stale) continue
          if (report.expired) { setError(expiredResult(report.kind)); continue }
          if (initial?.kind === 'check' || initial?.kind === 'apply') {
            if (report.upToDate) rememberCheck(initial.target, report)
            else if (!report.saved) forms.push({ update: report })
            continue
          }
          if (report.preview) { forms.push({ preview: report }); continue }
          if (report.refused) forms.push({ report })
          if (!report.needsConfirm || !initial) continue
          const item = initial.reviewHash !== undefined ? await actions.getSkill(initial.name, signal)
            : initial.edit ? { name: initial.name } : undefined
          if (initial.reviewHash !== undefined && item?.reviewHash !== initial.reviewHash) continue
          forms.push({ initial, item, report })
        }
        if (signal.aborted) return
        setRecovered(forms)
        if (completed.length) await refresh(signal)
        const failed = results.find(result => result.status === 'rejected' && result.reason.code !== 'bot/not-found')
        if (failed && !signal.aborted) setError(hostText(failed.reason.message))
      } catch (failure) {
        if (!signal.aborted) setError(hostText(failure.message))
      } finally {
        if (!signal.aborted) setRecovering(false)
      }
    })()
    return () => controller.abort()
  }, [actions])
  const change = async action => {
    setBusy(true)
    setError('')
    try { await action() } catch (failure) { setError(hostText(failure.message)) }
    finally { setBusy(false) }
  }
  const reviewStored = skill => change(async () => {
    setRowReview({ name: skill.name })
    try {
      const item = await actions.getSkill(skill.name)
      if (item.reviewHash !== skill.reviewHash) { await refresh(); return }
      const result = await actions.saveSkill({ name: skill.name, edit: true, reviewHash: item.reviewHash })
      if (result.expired) setError(expiredResult(result.kind))
      else if (result.needsConfirm) openForm({ item, report: result })
      else if (result.refused) {
        setRowReview({ name: skill.name, report: result })
        await refresh()
      }
      else {
        await refresh()
        const reviewed = await actions.getSkill(skill.name)
        setForm(current => current === activeForm ? { ...current, item: reviewed } : current)
      }
    } finally {
      setRowReview(current => current?.report ? current : null)
    }
  })
  const checkLink = skill => change(async () => {
    const controller = new window.AbortController()
    const { signal } = controller
    checkingLink.current = controller
    setCheckedLinks(current => ({ ...current, [skill.name]: undefined }))
    try {
      const result = await actions.saveSkill({ update: 'check', name: skill.name }, signal)
      if (signal.aborted) return
      if (result.expired) setError(expiredResult(result.kind ?? 'check'))
      else if (result.upToDate) rememberCheck(skill.name, result)
      else openForm({ update: result })
      await refresh(signal)
    } catch (failure) {
      if (!signal.aborted) throw failure
    } finally {
      if (checkingLink.current === controller) checkingLink.current = null
    }
  })
  const columns = skillColumns(roster, library.active)
  const isEmpty = loaded && library.skills.length === 0
  const skills = filterSkills(library.skills, filters)
  const disabled = readOnly || busy || recovering || !!acting
  const activeForm = form ?? recovered.find(entry => entry.initial || entry.preview || entry.update)
  const activeType = activeForm?.update ? LinkUpdate : activeForm?.item?.source?.kind === 'link' ? LinkDetails
    : activeForm?.preview || treeSkill(activeForm?.item) ? TreeForm : activeForm?.view ? SkillDetails : SkillForm
  const item = activeForm?.item
  const selected = activeForm?.update?.name ?? item?.name
  const usedBy = activeForm?.update && (activeForm.update.usedBy ?? columns.filter(bot =>
    botAssignments(library.active, bot.id).some(entry => entry.name === selected)))
  const affected = new Set(usedBy ? usedBy.map(entry => entry.id) : [])
  const dismissForm = () => {
    if (form) setForm(current => current?.id === form.id ? null : current)
    else setRecovered(current => current.filter(entry => entry !== activeForm))
  }
  const closeWork = () => {
    stopCheck()
    setConfirmDelete(null)
    dismissForm()
  }
  const cancelWork = () => {
    if (activeForm?.returnView) openForm({ item, view: true })
    else closeWork()
  }
  const openSkill = name => {
    if (busy || acting) return
    return change(async () => openForm({ item: await actions.getSkill(name), view: true }))
  }
  const create = source => openForm(source === 'folder' ? { fromFolder: true }
    : source ? { initial: { source } } : {})
  const deleteSkill = name => {
    if (confirmDelete !== name) { setConfirmDelete(name); return }
    return change(async () => {
      await actions.deleteSkill(name)
      drop(name)
      closeWork()
      setAssignment(current => current?.name === name ? null : current)
      setCheckedLinks(current => {
        const next = { ...current }
        delete next[name]
        return next
      })
      void refresh()
    })
  }

  const closeAssignment = () => {
    returnFocus.current = assignment?.cell
    setAssignment(null)
  }
  useLayoutEffect(() => {
    if (acting || assignment || !returnFocus.current) return
    returnFocus.current.focus()
    returnFocus.current = null
  }, [acting, assignment])
  const openAssignment = (id, name, cell) => setAssignment({ id, name, cell })
  useLayoutEffect(() => { if (assignment) assignmentTitle.current?.focus() }, [assignment])
  const saveAssignment = async (id, name, action, removing = false) => {
    if (disabled || assignmentLock.current) return
    assignmentLock.current = true
    setActing({ id, name })
    setError('')
    setAssignmentWarning('')
    try {
      const result = await action()
      if (result?.warning) setAssignmentWarning(hostText(result.warning))
      await refresh()
      if (removing && assignment?.id === id && assignment.name === name) closeAssignment()
    } catch (failure) {
      setError(hostText(failure.message))
    } finally {
      assignmentLock.current = false
      setActing(null)
    }
  }
  const saveMode = (id, name, mode, next) => {
    if (mode === next) return
    return saveAssignment(id, name, () => mode
      ? actions.setBotSkillMode(id, name, next) : actions.setBotSkill(id, name, true, next))
  }
  const remove = (id, name) => saveAssignment(id, name, () => actions.setBotSkill(id, name, false), true)
  const assignedBot = columns.find(bot => bot.id === assignment?.id)
  const assignedSkill = library.skills.find(skill => skill.name === assignment?.name)
  const assignedMode = assignedBot && assignedSkill
    ? botAssignments(library.active, assignedBot.id).find(entry => entry.name === assignedSkill.name)?.mode : undefined
  const editor = assignedBot && assignedSkill ? renderAssignment({
    skill: assignedSkill, bot: assignedBot, mode: assignedMode, disabled, titleRef: assignmentTitle,
    onMode: next => saveMode(assignedBot.id, assignedSkill.name, assignedMode, next),
    onRemove: () => remove(assignedBot.id, assignedSkill.name), onClose: closeAssignment,
  }) : null

  useEffect(() => {
    if (typeof document === 'undefined') return
    const onKey = event => {
      if (event.key === '/' && !event.ctrlKey && !event.metaKey && !event.altKey &&
          !document.activeElement?.closest?.('input, textarea, select, [contenteditable]')) {
        if (!searchInput.current?.getClientRects().length) return
        event.preventDefault()
        searchInput.current.focus()
      }
      if (event.key !== 'Escape') return
      if (confirmDelete !== null) setConfirmDelete(null)
      else if (assignment && !acting) closeAssignment()
      else if (!assignment && activeForm) closeWork()
      else return
      event.preventDefault()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  })

  const updateScroll = node => node.toggleAttribute('data-more', node.scrollLeft + node.clientWidth + 1 < node.scrollWidth)
  useLayoutEffect(() => {
    const node = scrollRef.current
    if (!node) return
    const update = () => updateScroll(node)
    update()
    if (typeof ResizeObserver !== 'function') return
    const observer = new ResizeObserver(update)
    observer.observe(node)
    observer.observe(node.firstElementChild)
    return () => observer.disconnect()
  }, [columns.length, loaded, skills.length, !!activeForm])

  const board = !loaded || skills.length ? renderBoard({ roster, columns, skills, active: library.active, loaded,
    selected, affected, activeAssignment: assignment, acting, disabled, openSkill, openAssignment, scrollRef, updateScroll }) : null
  const draftRow = activeForm && !item && !activeForm.preview && !activeForm.update
    ? h('div', { className: 'bt-skb-draft-row' },
      h('span', { className: 'bt-skb-draft-label' },
        renderSkillGlyph(activeForm.draftKind ?? (activeForm.fromFolder ? 'folder' : activeForm.initial?.source ?? 'text')),
        h('strong', null, t('New skill'))),
      h('span', { className: 'bt-skb-muted' }, t('Draft · unassigned')))
    : null
  const detail = item && {
    confirmDelete: confirmDelete === item.name,
    rowReview: rowReview?.name === item.name ? rowReview : null,
    edit: () => openForm({ item, returnView: true }),
    review: () => reviewStored(item),
    check: () => checkLink(item),
    delete: () => deleteSkill(item.name),
    bots: renderSkillBots({ skill: item, roster, columns, active: library.active, disabled, saveMode, remove,
      assign: (id, name) => saveMode(id, name, undefined, DEFAULT_SKILL_MODE) }),
  }
  return h('main', { className: 'bt-drawer-body bt-skills' },
    h('div', { className: 'bt-skb' },
      h('header', { className: 'bt-app-section-head' },
        h('div', { className: 'bt-app-sub-head' },
          h('button', { type: 'button', className: 'bt-icon-btn', 'aria-label': t('Back'), onClick: () => {
            stopCheck()
            onBack()
          } }, h(ChevronLeftIcon)),
          h('h1', null, t('Skills')),
          h('span', { className: 'bt-tag' }, String(library.skills.length))),
        loaded && !isEmpty ? h('button', { type: 'button', className: 'bt-skb-btn bt-skb-primary',
          disabled, onClick: () => create() }, h(PlusIcon), t('New skill')) : null),
      error ? h('p', { className: 'bt-danger bt-set-hint', role: 'alert' }, error) : null,
      recovered.filter(entry => entry.report && !entry.initial).map(({ report }, index) =>
        h('div', { key: index, className: 'bt-set-card' }, h(SkillReport, { report }))),
      h('div', { className: 'bt-skb-layout', 'data-work': !!activeForm || undefined },
        h('div', { className: 'bt-skb-board-column' },
          activeForm ? h('button', { type: 'button', className: 'bt-skb-btn bt-skb-back', onClick: closeWork },
            h(ChevronLeftIcon), t('Back to board')) : null,
          h('div', { className: 'bt-skb-board-content' },
            !loaded ? board : isEmpty ? (activeForm ? draftRow : renderEmpty({ disabled, owner: viewerRole() === 'owner', create })) : h(Fragment, null,
              renderFilters({ filters, searchInput, onFilter: (key, value) => setFilters(current => ({ ...current, [key]: value })) }),
              draftRow, editor,
              board ?? h('p', { className: 'bt-skb-muted bt-skb-no-results', role: 'status' }, t('No matching skills.')),
              renderLegend())),
          assignmentWarning ? h('p', { className: 'bt-skb-muted', role: 'status' }, assignmentWarning) : null),
        activeForm ? h('aside', { className: 'bt-skb-work' },
          h('button', { type: 'button', className: 'bt-skb-btn bt-skb-icon bt-skb-work-close', 'aria-label': t('Close'),
            onClick: closeWork }, h(CloseIcon)),
          h(activeType, {
            key: form ? `form-${form.id}` : activeForm.update?.token ?? activeForm.update?.hash ?? activeForm.preview?.token ??
              (activeForm.initial ? activeForm.report.needsConfirm : item?.name ?? ''),
            item, initial: activeForm.initial, report: activeForm.update ?? activeForm.report, fromFolder: activeForm.fromFolder,
            preview: activeForm.preview, actions, readOnly: disabled, detail, usedBy,
            onDraftKind: draftRow && form ? kind => setForm(current => current?.id === form.id ? { ...current, draftKind: kind } : current) : undefined,
            checkedAt: item && Object.hasOwn(checkedLinks, item.name) ? checkedLinks[item.name] : undefined,
            onClose: cancelWork, saved: async () => { dismissForm(); await refresh() },
          })) : null)))
}
