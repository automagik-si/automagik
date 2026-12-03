import { createElement as h, useEffect, useRef, useState } from 'react'
import { BotMark } from './mark.js'
import { CharacterGrid } from './bot-settings.js'
import { AvatarLibraryPanel, avatarImage } from './avatar-library.js'
import { DEFAULT_SHAPES, DEFAULT_COLORS } from './characters.js'
import { ChevronLeftIcon, CloseIcon } from './icons.js'
import { useEscape } from './overlay-hooks.js'
import { createPayload, freshBotName, startModel } from './bot-draft.js'
import { ModelMenu } from './model-menu.js'
import { hostText, t } from './i18n.js'
import { ROLE_MAX } from '../shared/bot-profile.js'
import { presetName, remoteOfBot } from './permission-picker.js'
import { FOLDER_ACCESS_NOTE } from '../shared/folder-access.js'
import { nameProblem } from '../shared/mentions.js'
import { Portrait, yoursOf } from './character-select.js'
import { PetStudio } from './pet-studio.js'

const pick = list => list[Math.floor(Math.random() * list.length)]
const randomLook = (avoid = {}) => {
  const shapes = DEFAULT_SHAPES.filter(shape => shape !== avoid.shape)
  const colors = DEFAULT_COLORS.filter(color => color !== avoid.color)
  return { shape: pick(shapes), color: pick(colors) }
}

// The new-Bot form: look first, then name, model and instructions. Nothing exists until Create.
// `inline` drops the pane's header for a form shown inside Settings.
export function CreateBot({ roster, actions, start, brief = '', onBack, canGoBack, onCreated, inline = false }) {
  const [look, setLook] = useState(() => randomLook())
  const [image, setImage] = useState(null)
  const [library, setLibrary] = useState(false)
  const [pet, setPet] = useState(null)
  const [pets, setPets] = useState([])
  const [showPets, setShowPets] = useState(false)
  const [studioTrigger, setStudioTrigger] = useState(null)
  const [name, setName] = useState(start?.name ?? '')
  const [role, setRole] = useState('')
  const [instructions, setInstructions] = useState('')
  const [showInstructions, setShowInstructions] = useState(false)
  const [model, setModel] = useState(() => startModel(roster))
  const [effort, setEffort] = useState(undefined)
  const [folderWarning, setFolderWarning] = useState(null)
  useEffect(() => {
    let active = true
    Promise.resolve(actions.folderProbe?.()).then(note => { if (active) setFolderWarning(note) }, () => {})
    return () => { active = false }
  }, [actions.folderProbe])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [note, setNote] = useState('')
  const fileRef = useRef(null)
  const photoRequest = useRef(0)
  const petListVersion = useRef(0)
  const frame = useRef(null)
  useEscape(onBack)
  useEffect(() => {
    let active = true
    const version = petListVersion.current
    actions.pets?.().then(list => {
      if (active && version === petListVersion.current) setPets(list.filter(pet => pet.source === 'team'))
    }, () => {})
    return () => { active = false }
  }, [actions.pets])
  // Inside Settings the form opens below other sections, so it scrolls itself into view.
  useEffect(() => { if (inline) frame.current?.scrollIntoView({ block: 'start', behavior: 'smooth' }) }, [])
  const fallbackName = freshBotName(roster, t('New Bot'))
  const finalName = name.trim() || fallbackName
  const clash = roster.bots.some(bot => bot.name.toLowerCase() === finalName.toLowerCase())
  const problem = nameProblem(finalName)
  const permission = roster.newBotPermission ?? roster.prefs?.permission ?? roster.permissions?.defaultPreset
  const create = async () => {
    if (busy || clash || problem) return
    setError('')
    setBusy(true)
    try {
      const bot = await actions.createBot(createPayload({
        name: finalName, look, image, model, effort, brief, role, instructions, sectionId: start?.sectionId,
        avatar: pet ? { shape: look.shape, pet } : undefined,
      }))
      onCreated(bot)
    } catch (failure) {
      setError(failure?.message ?? String(failure))
      setBusy(false)
    }
  }
  const upload = (file) => {
    if (!file) return
    const request = ++photoRequest.current
    setError('')
    setPet(null)
    avatarImage(file).then(
      image => { if (request === photoRequest.current) setImage(image) },
      failure => { if (request === photoRequest.current) setError(failure?.message ?? String(failure)) },
    )
  }
  const clearPhoto = () => {
    photoRequest.current++
    setImage(null)
  }
  const wear = pet => {
    setPet(pet)
    clearPhoto()
    setLibrary(false)
    setShowPets(false)
  }
  const hatch = (pet, exportError) => {
    petListVersion.current++
    setPets(list => [...list.filter(item => item.id !== pet.id), pet])
    wear(pet)
    if (exportError) setNote(exportError)
    setStudioTrigger(null)
  }
  const previewLook = image ? { ...look, image } : pet ? { ...look, pet } : look
  const card = h('div', { className: 'bt-create-card' },
    h('div', { className: 'bt-create-preview' },
      // The key remounts the mark, so every new pick plays the pop.
      h('span', { key: `${look.shape}:${look.color}:${image ? 'photo' : pet?.id ?? ''}`, className: 'bt-create-pop' },
        h(BotMark, { look: previewLook, bot: { id: 'new-bot' }, size: 88, fit: true, live: true, gaze: true, pokeable: true })),
      h('span', { className: 'bt-create-name' }, finalName)),
    h('div', { className: 'bt-create-step' }, t('Look')),
    h('div', { className: 'bt-create-looks' },
      h(CharacterGrid, {
        look, hasPhoto: Boolean(image || pet),
        onShape: (shape) => { clearPhoto(); setPet(null); setLook(current => ({ ...current, shape })) },
        onColor: (color) => { clearPhoto(); setPet(null); setLook(current => ({ ...current, color })) },
      }),
      h('div', { className: 'bt-actions bt-create-lookbar' },
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => { clearPhoto(); setPet(null); setLook(current => randomLook(current)) } }, t('Shuffle')),
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => fileRef.current?.click() }, image ? t('Replace photo') : t('Upload photo')),
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', 'aria-expanded': library,
          onClick: () => { setPet(null); setShowPets(false); setLibrary(value => !value) } }, t('Library')),
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: event => setStudioTrigger(event.currentTarget) }, t('Create with AI')),
        pets.length ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', 'aria-expanded': showPets,
          onClick: () => { setLibrary(false); setShowPets(value => !value) } }, t('Your pets')) : null,
        image ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: clearPhoto }, t('Remove photo')) : null,
        h('input', { ref: fileRef, type: 'file', accept: 'image/png,image/jpeg,image/webp,image/gif', hidden: true, onChange: (event) => { const file = event.target.files?.[0]; event.target.value = ''; upload(file) } }))),
    // The library is a block of its own under the look, not a part of the button row.
    library ? h(AvatarLibraryPanel, { actions, onPick: entry => { photoRequest.current++; setImage(entry.image); setPet(null); setLibrary(false) } }) : null,
    showPets ? h('div', { className: 'bt-cs-grid' }, yoursOf(pets).map(item => h('button', {
      key: item.key, type: 'button', className: 'bt-cs-tile', 'aria-label': item.name,
      'aria-pressed': pet?.id === item.pet.id, onClick: () => wear(item.pet),
    }, h('span', { className: 'bt-cs-face' }, h(Portrait, { item })),
    h('span', { className: 'bt-cs-tile-name' }, item.name)))) : null,
    note ? h('div', { className: 'bt-note', role: 'status' }, note) : null,
    h('label', { className: 'bt-field' },
      h('span', { className: 'bt-field-label' }, t('Name')),
      h('input', {
        className: 'bt-input', autoFocus: !inline, value: name, placeholder: fallbackName, maxLength: 40, 'aria-label': t('Name'),
        onChange: event => setName(event.target.value),
        onKeyDown: (event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); void create() } },
      }),
      problem ? h('span', { className: 'bt-note bt-danger' }, hostText(problem))
        : clash ? h('span', { className: 'bt-note bt-danger' }, t('A Bot named {name} already exists', { name: finalName })) : null),
    h('label', { className: 'bt-field' },
      h('span', { className: 'bt-field-label' }, t('Description')),
      h('input', {
        className: 'bt-input', value: role, maxLength: ROLE_MAX, 'aria-label': t('Description'),
        onChange: event => setRole(event.target.value),
      })),
    h('div', { className: 'bt-field' },
      h('span', { className: 'bt-field-label' }, t('Model')),
      h(ModelMenu, { bot: { id: 'new-bot', name: finalName, model: model || undefined, effort }, roster, actions, wide: true, onPick: ref => { setModel(ref); setEffort(undefined) }, onPickEffort: picked => setEffort(picked ?? null) }),
      h('span', { className: 'bt-note' }, model
        ? t('The Bot runs on this model. You can change it later in its details.')
        : (roster.models ?? []).length > 0
          ? t('Pick a model here, or the Bot asks for one in its chat.')
          : t('Add a provider and a model in DeepSeek Harness first, or pick one in the Bot\'s chat later.'))),
    h('div', { className: 'bt-create-step' }, t('What will it do?')),
    h('button', {
      type: 'button', className: 'bt-soft', 'aria-expanded': showInstructions,
      onClick: () => setShowInstructions(value => !value),
    }, t('Add instructions')),
    // The form's own input look, as tall as the Settings instructions area.
    showInstructions ? h('div', { className: 'bt-field' },
      h('textarea', {
        className: 'bt-input', value: instructions,
        style: { height: 'auto', minHeight: 112, padding: '8px 10px', lineHeight: '19px', resize: 'vertical' },
        'aria-label': t('What will it do?'),
        placeholder: t('What this Bot is responsible for…'),
        onChange: event => setInstructions(event.target.value),
        onKeyDown: event => { if (event.key === 'Enter') event.stopPropagation() },
      }),
      h('div', { className: 'bt-note' },
        t("Part of the Bot's system prompt. You can change it later in its details."))) : null,
    remoteOfBot({ model }) ? h('div', { className: 'bt-note' },
      t("This model uses its Hermes profile's own instructions.")) : null,
    folderWarning ? h('div', { className: 'bt-note', role: 'status' }, t(FOLDER_ACCESS_NOTE, { folder: JSON.stringify(folderWarning.folder) })) : null,
    permission == null ? null : h('div', { className: 'bt-note' },
      t('New Bots start at {level}.', { level: presetName(permission, roster.permissions) })),
    permission == null ? null : h('div', { className: 'bt-note' }, t('After the Bot is created, Auto can be turned on in its chat or Details, when its model offers it.')),
    error ? h('div', { className: 'bt-error', role: 'alert', style: { padding: 0 } }, error) : null,
    h('div', { className: 'bt-create-foot' },
      h('button', { type: 'button', className: 'bt-soft', onClick: onBack }, canGoBack ? t('Back') : t('Cancel')),
      h('button', { type: 'button', className: 'bt-send bt-create-go', disabled: busy || clash || Boolean(problem), onClick: () => void create() }, busy ? t('Creating…') : t('Create'))))
  const studio = studioTrigger ? h(PetStudio, { trigger: studioTrigger, theme: roster.prefs?.theme,
    onClose: () => setStudioTrigger(null), onHatch: hatch }) : null
  if (inline) return h('div', { ref: frame, className: 'bt-create-inline', role: 'group', 'aria-label': t('Create Bot') }, card, studio)
  return h('div', { className: 'bt-create', role: 'dialog', 'aria-label': t('Create Bot') },
    h('div', { className: 'bt-create-head' },
      canGoBack ? h('button', { type: 'button', className: 'bt-icon-btn', 'aria-label': t('Back to new chat'), onClick: onBack }, h(ChevronLeftIcon)) : h('span', { className: 'bt-create-gap' }),
      h('span', { className: 'bt-create-title' }, t('Create Bot')),
      h('button', { type: 'button', className: 'bt-icon-btn', 'aria-label': t('Close'), onClick: () => actions.closeOverlay() }, h(CloseIcon))),
    h('div', { className: 'bt-create-body' }, card), studio)
}
