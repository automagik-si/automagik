import * as React from 'react'
import { noteClientError } from './diagnostics.js'
import { t } from './i18n.js'

const BaseComponent = typeof React.Component === 'function' ? React.Component : class {}

// Keeps a render failure in one overlay (New chat, panel, menu, dialog, or watcher)
// from bubbling into DSH's SlotErrorBoundary, which would unmount the entire Overlays
// slot until window reload. Supports both instance/leaving props and active/reset props.
export class OverlayBoundary extends BaseComponent {
  state = {
    instance: this.props.instance,
    leaving: this.props.leaving,
    wasActive: this.props.active !== false,
    reset: this.props.reset,
    failure: null,
  }

  static getDerivedStateFromError() {
    return { failure: {} }
  }

  static getDerivedStateFromProps(props, state) {
    if ('instance' in props || 'leaving' in props) {
      if (props.instance === state.instance && props.leaving === state.leaving) return null
      // The failed child stays absent through its exit. A reopen can reuse the healthy
      // boundary's key, so clear the failure only when an open instance takes over.
      return {
        instance: props.instance,
        leaving: props.leaving,
        failure: props.leaving ? state.failure : null,
      }
    }
    const active = props.active !== false
    const reopened = active && !state.wasActive
    const changed = props.reset !== state.reset
    if (active === state.wasActive && !changed) return null
    return {
      wasActive: active,
      reset: props.reset,
      ...(state.failure && (reopened || (active && changed)) ? { failure: null } : {}),
    }
  }

  componentDidCatch(error, info) {
    if (this.handled === this.state.failure) return
    this.handled = this.state.failure
    const name = this.props.name || 'overlay'
    console.warn('[ds-bot] overlay', name, error)
    try {
      noteClientError(`overlay:${name}`, error)
    } catch { /* diagnostics must never break the slot */ }
    try {
      this.props.actions?.telemetryClientError?.({
        errorName: typeof error?.name === 'string' ? error.name : 'Error',
        errorCode: typeof error?.code === 'string' ? error.code : undefined,
        where: `overlay.${name}`,
        stack: typeof error?.stack === 'string' ? error.stack : undefined,
        componentStack: info?.componentStack ?? undefined,
      })
    } catch { /* telemetry must never break the slot */ }
    const dismiss = this.props.close ?? this.props.onDismiss
    if (typeof dismiss === 'function') {
      try {
        dismiss()
      } catch { /* A failed close must not break the slot. */ }
    }
    if (this.props.notify === true) {
      try {
        this.props.actions?.notice?.(t('This view closed because of an error.'))
      } catch { /* notice must never break the slot */ }
    }
  }

  render() {
    return this.state.failure ? null : this.props.children
  }
}
