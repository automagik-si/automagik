import { createElement as h } from 'react'
import { AUTOMATIC_SKILL_MODE, DEFAULT_SKILL_MODE } from '../shared/skill-mode.js'
import { AtIcon, BoltIcon, CloseIcon, FileIcon, FolderIcon, GlobeIcon, InfoIcon, PeopleIcon, PlusIcon, SearchIcon, ShieldIcon, SparkIcon } from './icons.js'
import { hostText, t } from './i18n.js'
import { BotAvatar } from './mark.js'
import { AGY_OFF_SKILLS_GUIDANCE, nativeSwitchView } from './native-tools-copy.js'
import { isMainOf } from './sources.js'

const sources = {
  text: ['From text', SparkIcon], file: ['From file', FileIcon], folder: ['From folder', FolderIcon],
  archive: ['From archive', FolderIcon], link: ['From link', GlobeIcon],
}
const statuses = { verified: 'Verified', warnings: 'Warnings', held: 'Held' }
const modes = {
  [DEFAULT_SKILL_MODE]: ['Only when I call', AtIcon],
  [AUTOMATIC_SKILL_MODE]: ['Automatic', BoltIcon],
}

export const skillKind = skill => skill.source?.kind ?? 'text'
export const skillStatus = skill => skill.held ? 'held' : skill.check?.verdict === 'warn' ? 'warnings' : 'verified'
export const skillSource = kind => t(sources[kind]?.[0] ?? 'From text')
export const skillTime = time => new Date(time).toLocaleString()
export const fallbackReviewLabel = review => review?.status === 'done' && review.via === 'fallback'
  ? t('Reviewed by {model} (fallback)', { model: review.modelName ?? review.model }) : null

export const shortRevision = ({ ref, revision }) => revision && (ref === null
  ? t('Content hash') + ' ' + revision.slice(7, 19) : revision.slice(0, 12))

export function renderSkillGlyph(kind) {
  return h('span', { className: 'bt-skb-glyph', 'data-kind': kind }, h(sources[kind]?.[1] ?? SparkIcon))
}

export function renderSkillSeal(skill) {
  const status = skillStatus(skill)
  return h('span', { className: 'bt-tag bt-skb-seal', 'data-status': status },
    status === 'verified' ? h(ShieldIcon) : null, t(statuses[status]))
}

export const botName = bot => bot.name || bot.id

export function skillColumns(roster, active) {
  const bots = (roster?.bots ?? []).filter(bot => !bot.hidden || isMainOf(roster, bot.id))
  const columns = new Map(bots.map(bot => [bot.id, bot]))
  for (const [id, entries] of Object.entries(active)) {
    if (entries?.length && !columns.has(id)) columns.set(id, roster?.byId?.[id] ?? { id, name: id })
  }
  return [...columns.values()]
}

export function botAssignments(active, id) {
  return (Object.hasOwn(active, id) ? active[id] : []).map(entry => typeof entry === 'string'
    ? { name: entry, mode: DEFAULT_SKILL_MODE }
    : { name: entry.name, mode: entry.mode ?? DEFAULT_SKILL_MODE })
}

export function filterSkills(skills, { search, source, status }) {
  const query = search.trim().toLowerCase()
  return skills.filter(skill =>
    (!query || [skill.name, skill.description].some(value => value?.toLowerCase().includes(query))) &&
    (!source || skillKind(skill) === source) &&
    (!status || skillStatus(skill) === status))
}

export function renderFilters({ filters, onFilter, searchInput }) {
  return h('div', { className: 'bt-skb-filters' },
    h('label', { className: 'bt-skb-search' }, h(SearchIcon),
      h('input', { ref: searchInput, type: 'search', className: 'bt-input', 'aria-label': t('Search skills'),
        placeholder: t('Search skills'), value: filters.search, onChange: event => onFilter('search', event.target.value) })),
    h('select', { className: 'bt-select', 'aria-label': t('Sources'), value: filters.source,
      onChange: event => onFilter('source', event.target.value) },
    h('option', { value: '' }, t('All sources')),
    Object.keys(sources).map(kind => h('option', { key: kind, value: kind }, skillSource(kind)))),
    h('select', { className: 'bt-select', 'aria-label': t('Review status'), value: filters.status,
      onChange: event => onFilter('status', event.target.value) },
    h('option', { value: '' }, t('All statuses')),
    Object.entries(statuses).map(([key, label]) => h('option', { key, value: key }, t(label)))))
}

function renderBot(bot, roster) {
  return h('span', { className: 'bt-skb-bot' }, h(BotAvatar, { bot, roster, size: 24, live: false, badge: false }), botName(bot))
}

function renderColumnBot(bot, roster, guidance) {
  const name = botName(bot)
  return h('div', { className: 'bt-skb-col-bot', title: guidance ? `${name} · ${guidance}` : name },
    h(BotAvatar, { bot, roster, size: 32, live: false, badge: false }),
    h('span', { className: 'bt-skb-col-bot-name' }, name,
      guidance ? h('span', { className: 'bt-skb-bot-info', title: guidance }, h(InfoIcon)) : null))
}

function renderCell({ bot, skill, mode, affected, pressed, busy, disabled, open }) {
  const held = !!skill.held
  const [label, Icon] = modes[mode] ?? (held ? ['Held', ShieldIcon] : ['Add skill', PlusIcon])
  return h('td', { key: bot.id, 'data-affected': affected || undefined },
    h('button', { type: 'button', className: 'bt-skb-cell', 'data-mode': mode, 'data-held': held || undefined,
      'aria-label': [botName(bot), skill.name, t(label)].join(' · '), 'aria-busy': busy || undefined,
      'aria-pressed': pressed ? 'true' : 'false',
      disabled: disabled || (held && !mode), onClick: event => open(bot.id, skill.name, event.currentTarget) },
    h(Icon), h('span', null, t(!mode && !held ? 'Add' : label))))
}

export function renderBoard({ roster, columns, skills, active, loaded, selected, affected, activeAssignment, acting,
  disabled, openSkill, openAssignment, scrollRef, updateScroll }) {
  const unavailable = columns.filter(bot => nativeSwitchView(bot, roster)?.skillsUnavailable)
  const guidance = t(AGY_OFF_SKILLS_GUIDANCE)
  const headers = columns.map(bot => h('th', { key: bot.id, scope: 'col', 'data-affected': affected.has(bot.id) || undefined },
    renderColumnBot(bot, roster, unavailable.includes(bot) ? guidance : null)))
  const rows = loaded ? skills.map(skill => h('tr', { key: skill.name, 'data-selected': selected === skill.name || undefined },
    h('th', { scope: 'row' },
      h('button', { type: 'button', className: 'bt-skb-open', onClick: () => openSkill(skill.name) },
        renderSkillGlyph(skillKind(skill)),
        h('span', { className: 'bt-skb-open-copy' },
          h('span', { className: 'bt-skb-skill-name' }, skill.name),
          h('span', { className: 'bt-skb-meta' }, renderSkillSeal(skill))))),
    columns.map(bot => renderCell({ bot, skill, mode: botAssignments(active, bot.id).find(entry => entry.name === skill.name)?.mode,
      affected: selected === skill.name && affected.has(bot.id),
      pressed: activeAssignment?.id === bot.id && activeAssignment?.name === skill.name,
      busy: acting?.id === bot.id && acting?.name === skill.name, disabled, open: openAssignment }))))
    : [0, 1, 2].map(index => h('tr', { key: index, className: 'bt-skb-skeleton', 'aria-hidden': true },
      h('td', null, h('span')), columns.map(bot => h('td', { key: bot.id }, h('span')))))
  return h('div', { className: 'bt-skb-board' },
    h('div', { className: 'bt-skb-board-frame' },
      h('div', { className: 'bt-skb-scroll', ref: scrollRef, onScroll: event => updateScroll(event.currentTarget) },
        h('table', { className: 'bt-skb-table', 'aria-label': t('Skills by Bot') },
          h('thead', null, h('tr', null, h('th', { scope: 'col' }, t('Skills')), headers)),
          h('tbody', null, rows)))),
    !loaded ? h('p', { className: 'bt-skb-muted', role: 'status' }, t('Loading skills…')) : null,
    unavailable.length ? h('p', { className: 'bt-skb-muted bt-skb-guidance', role: 'status' },
      h(InfoIcon), unavailable.map(botName).join(', '), ' · ', guidance) : null)
}

export function renderModeSelect({ label, mode, disabled, onMode }) {
  return h('select', { className: 'bt-select', 'aria-label': label, value: mode ?? '', disabled,
    onChange: event => { if (event.target.value) onMode(event.target.value) } },
  !mode ? h('option', { value: '', disabled: true }, t('Add skill')) : null,
  Object.entries(modes).map(([value, [name]]) => h('option', { key: value, value }, t(name))))
}

export function renderAssignment({ skill, bot, mode, disabled, titleRef, onMode, onRemove, onClose }) {
  const label = t('Mode for {name}', { name: skill.name })
  return h('section', { className: 'bt-skb-assignment' },
    h('div', { className: 'bt-skb-assignment-head' },
      h('h2', { ref: titleRef, tabIndex: -1 }, botName(bot), ' · ', skill.name),
      h('button', { type: 'button', className: 'bt-skb-btn bt-skb-icon', 'aria-label': t('Close'), disabled,
        onClick: onClose }, h(CloseIcon))),
    skill.held ? h('div', { className: 'bt-skb-notice bt-skb-notice-warn' }, h(InfoIcon), h('div', null, hostText(skill.held))) : null,
    h('div', { className: 'bt-skb-assignment-actions' },
      !skill.held ? h('label', { className: 'bt-skb-field bt-skb-assignment-field' },
        h('span', { className: 'bt-skb-field-label' }, label), renderModeSelect({ label, mode, disabled, onMode })) : null,
      mode ? h('button', { type: 'button', className: 'bt-skb-btn bt-skb-quiet', disabled, onClick: onRemove }, t('Remove')) : null))
}

export function renderLegend() {
  return h('div', { className: 'bt-skb-muted bt-skb-legend' },
    [...Object.values(modes), ['Add skill', PlusIcon]].map(([label, Icon]) =>
      h('span', { key: label }, h(Icon), t(label))))
}

export function renderEmpty({ disabled, owner, create }) {
  return h('section', { className: 'bt-skb-empty' },
    h('div', { className: 'bt-skb-empty-art', 'aria-hidden': true }, h(PeopleIcon)),
    h('div', { className: 'bt-skb-empty-copy' },
      h('h2', null, t('No skills yet.')),
      h('p', { className: 'bt-skb-muted' }, t('Give your Bots reusable instructions.')),
      h('div', null, h('button', { type: 'button', className: 'bt-skb-btn bt-skb-primary', disabled,
        onClick: () => create() }, h(PlusIcon), t('New skill'))),
      h('div', { className: 'bt-skb-quick' }, (owner ? ['text', 'file', 'link', 'folder'] : ['text', 'file', 'link']).map(kind =>
        h('button', { key: kind, type: 'button', className: 'bt-skb-btn', disabled,
          onClick: () => create(kind) }, h(sources[kind][1]), skillSource(kind))))))
}

export function renderSkillBots({ skill, roster, columns, active, disabled, saveMode, remove, assign }) {
  const used = columns.flatMap(bot => {
    const entry = botAssignments(active, bot.id).find(entry => entry.name === skill.name)
    return entry ? [{ bot, mode: entry.mode }] : []
  })
  const unused = columns.filter(bot => !used.some(entry => entry.bot.id === bot.id))
  return h('section', { className: 'bt-skb-bots' },
    h('div', { className: 'bt-skb-bots-head' }, h('h3', null, t('Bots')),
      used.length ? h('p', { className: 'bt-skb-muted' }, h(PeopleIcon),
        t('Used by: {bots}', { bots: used.map(({ bot }) => botName(bot)).join(', ') })) : null),
    used.map(({ bot, mode }) => h('div', { key: bot.id, className: 'bt-skb-bot-row' },
      renderBot(bot, roster),
      renderModeSelect({ label: t('Mode for {skill} · {bot}', { skill: skill.name, bot: botName(bot) }),
        mode, disabled: disabled || !!skill.held, onMode: next => saveMode(bot.id, skill.name, mode, next) }),
      h('button', { type: 'button', className: 'bt-skb-btn bt-skb-quiet', disabled,
        'aria-label': t('Remove {skill} from {bot}', { skill: skill.name, bot: botName(bot) }),
        onClick: () => remove(bot.id, skill.name) }, t('Remove')))),
    h('label', { className: 'bt-skb-field' },
      h('span', { className: 'bt-skb-field-label' }, t('Assign to Bot')),
      h('select', { className: 'bt-select', 'aria-label': t('Assign to Bot'), value: '',
        disabled: disabled || !!skill.held || !unused.length, onChange: event => {
          if (event.target.value) assign(event.target.value, skill.name)
        } },
      h('option', { value: '' }, t('Assign to Bot')),
      unused.map(bot => h('option', { key: bot.id, value: bot.id }, botName(bot))))))
}
