import { createElement as h, useState } from 'react'
import { canManageSkills, SKILLS_PANEL, useSkillLibrary } from './skills-screen.js'
import { AUTOMATIC_SKILL_MODE, DEFAULT_SKILL_MODE } from '../shared/skill-mode.js'
import { AtIcon, BoltIcon, InfoIcon, SparkIcon } from './icons.js'
import { hostText, t } from './i18n.js'
import { Segmented } from './motion.js'
import { AGY_OFF_SKILLS_GUIDANCE, nativeSwitchView } from './native-tools-copy.js'

export function BotSkills({ bot, roster, actions }) {
  return canManageSkills() && typeof actions?.skillLibrary === 'function'
    ? h(OwnerBotSkills, { key: bot.id, bot, roster, actions }) : null
}

function SkillMode({ label, mode, onChange, disabled, ribbon }) {
  if (ribbon) return h('div', { 'data-mode': mode },
    h(Segmented, { label, value: mode, className: 'bt-bsk-ribbon' },
      h('button', { type: 'button', disabled, 'aria-pressed': mode === DEFAULT_SKILL_MODE,
        onClick: () => { if (mode !== DEFAULT_SKILL_MODE) onChange(DEFAULT_SKILL_MODE) } },
      h(AtIcon), t('Only when I call')),
      h('button', { type: 'button', disabled, 'aria-pressed': mode === AUTOMATIC_SKILL_MODE,
        onClick: () => { if (mode !== AUTOMATIC_SKILL_MODE) onChange(AUTOMATIC_SKILL_MODE) } },
      h(BoltIcon), t('Automatic'))))
  return h('select', { className: 'bt-select', 'aria-label': label, value: mode, disabled,
    onChange: event => onChange(event.target.value) },
  h('option', { value: DEFAULT_SKILL_MODE }, t('Only when I call')),
  h('option', { value: AUTOMATIC_SKILL_MODE }, t('Automatic')))
}

function OwnerBotSkills({ bot, roster, actions }) {
  const { library, error, setError, refresh } = useSkillLibrary(actions)
  const [mode, setMode] = useState(DEFAULT_SKILL_MODE)
  const [warning, setWarning] = useState('')
  const [busy, setBusy] = useState(false)
  const active = Object.hasOwn(library.active, bot.id) ? library.active[bot.id] : []
  const attached = new Set(active.map(item => item.name))
  const choices = library.skills.filter(skill => !skill.held && !attached.has(skill.name))
  const disabled = busy || !!roster.readOnly
  const availability = nativeSwitchView(bot, roster)?.skillsUnavailable
    ? t(AGY_OFF_SKILLS_GUIDANCE) : undefined
  const save = async action => {
    if (disabled) return
    setBusy(true)
    setError('')
    setWarning('')
    try {
      const result = await action()
      if (result.warning) setWarning(hostText(result.warning))
      await refresh()
    } catch (failure) {
      setError(hostText(failure.message))
    } finally { setBusy(false) }
  }
  return h('section', { className: 'bt-drawer-model bt-bsk' },
    h('div', { className: 'bt-section-title' }, t('Skills'),
      typeof actions.selectPanel === 'function' ? h('button', { type: 'button', className: 'bt-bsk-quiet bt-bsk-library',
        'aria-label': t('Manage skills library'), onClick: () => {
          actions.closePanel?.()
          actions.selectPanel(SKILLS_PANEL)
        } }, h(SparkIcon), t('Library')) : null),
    h('div', { className: 'bt-bsk-add' },
      h('label', null, h('span', { className: 'bt-set-hint' }, t('New skill mode')),
        h(SkillMode, { label: t('New skill mode'), mode, disabled: disabled || choices.length === 0, onChange: setMode })),
      h('select', { className: 'bt-select', 'aria-label': t('Add skill'), disabled: disabled || choices.length === 0,
        value: '', onChange: event => {
          const name = event.target.value
          if (name) void save(async () => {
            const added = await actions.setBotSkill(bot.id, name, true, mode)
            setMode(DEFAULT_SKILL_MODE)
            return added
          })
        } },
      h('option', { value: '' }, t('Add skill')),
      choices.map(({ name }) => h('option', { key: name, value: name }, name)))),
    availability ? h('p', { className: 'bt-set-hint bt-bsk-guidance', role: 'status' }, h(InfoIcon), availability) : null,
    warning ? h('p', { className: 'bt-set-hint', role: 'status' }, warning) : null,
    error ? h('p', { className: 'bt-danger bt-set-hint', role: 'alert' }, error) : null,
    active.length ? active.map(({ name, mode }) => {
      const item = library.skills.find(skill => skill.name === name)
      return h('div', { key: name, className: 'bt-bsk-row' },
        h('div', { className: 'bt-bsk-row-head' },
          h('strong', null, name),
          h('div', { className: 'bt-bsk-row-actions' },
            item?.held ? h('span', { className: 'bt-tag bt-bsk-held' }, t('Held')) : null,
            h('button', { type: 'button', className: 'bt-bsk-quiet', disabled,
              onClick: () => void save(() => actions.setBotSkill(bot.id, name, false)) }, t('Remove')))),
        item?.description ? h('p', { className: 'bt-bsk-desc' }, item.description) : null,
        item?.held ? h('p', { className: 'bt-set-hint' }, hostText(item.held)) : null,
        h(SkillMode, { label: t('Mode for {name}', { name }), mode, ribbon: true, disabled: disabled || !!item?.held,
          onChange: next => void save(() => actions.setBotSkillMode(bot.id, name, next)) }))
    }) : h('p', { className: 'bt-set-hint' }, t('No skills are active on this Bot.')))
}
