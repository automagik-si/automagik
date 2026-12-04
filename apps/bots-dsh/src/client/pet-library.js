import { createElement as h } from 'react'
import { t } from './i18n.js'
import { bootView, mountedViewer } from './viewer.js'

// -------------------------------------------------------------------------
// The pet library's shared pieces: who may change it, which pets were made in Customized, and the
// form that renames or deletes one. Choose a character and Settings → Pets both draw this form.

// Only the owner changes the library. A gated admin sees it; the host refuses its changes (studio.js ownerOf).
export const canManagePets = () => (mountedViewer()?.role ?? bootView()?.role ?? 'owner') === 'owner'

// The pets made in Customized, kept by this team ("made" is the team's record, not a person's).
export const madePets = list => list.filter(pet => pet.made === true && pet.source === 'team')

// Rename (a name field) or Delete (a question), with its error and its two buttons.
export function PetLibraryForm({ change, name, setName, busy, error, onSubmit, onCancel }) {
  const rename = change.action === 'rename'
  return h('form', { 'data-pet-library': true, onSubmit },
    rename ? h('label', { className: 'bt-field' },
      h('span', { className: 'bt-field-label' }, t('Name')),
      h('input', { className: 'bt-input', 'aria-label': t('Name'), maxLength: 60, value: name, autoFocus: true,
        onChange: event => setName(event.target.value) }))
      : h('p', { className: 'bt-note' }, t('Delete this pet?')),
    error ? h('p', { className: 'bt-error', role: 'alert' }, error) : null,
    h('div', { className: 'bt-actions' },
      h('button', { type: 'submit', className: 'bt-soft bt-soft-sm', disabled: busy || (rename && !name.trim()) },
        t(rename ? 'Save' : 'Delete')),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', autoFocus: !rename, disabled: busy, onClick: onCancel },
        t(rename ? 'Cancel' : 'Keep'))))
}
