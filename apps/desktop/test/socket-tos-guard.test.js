import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { Socket } from 'node:net'
import { constants } from 'node:os'
import { test } from 'node:test'
import { TLSSocket } from 'node:tls'
import { installSocketTosGuard } from '../src/socket-tos-guard.js'

const native = Socket.prototype.setTypeOfService

test('a target without setTypeOfService or setTOS needs no guard', () => {
  const target = {}
  installSocketTosGuard(target)()
  assert.equal(target.setTypeOfService, undefined)
  assert.equal(target.setTOS, undefined)
})

test('Node 22 bare EINVAL error shape is ignored and kSetTOS is cleared', (t) => {
  const error = new Error('setTypeOfService EINVAL')
  const target = { setTypeOfService() { throw error } }
  const socket = {}
  const cached = Symbol('kSetTOS')
  socket[cached] = 0
  t.after(installSocketTosGuard(target))
  assert.equal(target.setTypeOfService.call(socket, 0), socket)
  assert.equal(socket[cached], undefined)
})

test('errno, syscall, message and setTOS forms of TOS failures are ignored', (t) => {
  const shapes = [
    Object.assign(new Error('setTypeOfService EINVAL'), { errno: -constants.errno.EINVAL }),
    Object.assign(new Error('TOS failed'), { errno: -constants.errno.EINVAL, syscall: 'setTypeOfService' }),
    Object.assign(new Error('setTypeOfService ENOTSUP'), {}),
    Object.assign(new Error('setTOS EOPNOTSUPP'), {}),
    Object.assign(new Error('TOS failed'), { code: 'ENOPROTOOPT', syscall: 'setTOS' }),
  ]
  for (const error of shapes) {
    const target = {
      setTypeOfService() { throw error },
      setTOS() { throw error },
    }
    const release = installSocketTosGuard(target)
    t.after(release)
    const socket = {}
    assert.equal(target.setTypeOfService.call(socket, 0), socket)
    assert.equal(target.setTOS.call(socket, 0), socket)
    release()
  }
})

test('lookalike errors outside the TOS operation still throw', (t) => {
  const errors = [
    Object.assign(new Error('write EINVAL'), { code: 'EINVAL' }),
    Object.assign(new Error('setTypeOfService EINVAL'), { syscall: 'write' }),
    Object.assign(new Error('setTypeOfService EACCES'), { code: 'EACCES', syscall: 'setTypeOfService' }),
    Object.assign(new Error('setTypeOfService EINVAL'), { code: 'EACCES', syscall: 'setTypeOfService' }),
    Object.assign(new TypeError('bad type'), { code: 'ERR_INVALID_ARG_TYPE' }),
  ]
  for (const error of errors) {
    const target = { setTypeOfService() { throw error } }
    const release = installSocketTosGuard(target)
    t.after(release)
    assert.throws(() => target.setTypeOfService(0), caught => caught === error)
    release()
  }
})

test('native socket converts handle errno and only its own EINVAL is ignored', {
  skip: typeof native !== 'function' || process.platform === 'win32',
}, (t) => {
  const socket = new Socket()
  let errno = -constants.errno.EINVAL
  const handle = { setTypeOfService: () => errno }
  socket._handle = handle
  t.after(() => { socket._handle = null; socket.destroy() })
  assert.throws(() => socket.setTypeOfService(1), { code: 'EINVAL', syscall: 'setTypeOfService', errno })
  t.after(installSocketTosGuard(socket))
  assert.equal(socket.setTypeOfService(2), socket)
  errno = -constants.errno.EACCES
  assert.throws(() => socket.setTypeOfService(3), { code: 'EACCES', syscall: 'setTypeOfService', errno })
})

test('macOS default guard covers TLSSocket override and reference counts multiple acquirers', {
  skip: process.platform !== 'darwin' || typeof native !== 'function',
}, (t) => {
  const hadOwn = Object.hasOwn(TLSSocket.prototype, 'setTypeOfService')
  const previous = Object.getOwnPropertyDescriptor(TLSSocket.prototype, 'setTypeOfService')
  const error = new Error('setTypeOfService EINVAL')
  function tlsOwn() { throw error }
  Object.defineProperty(TLSSocket.prototype, 'setTypeOfService', { value: tlsOwn, configurable: true, writable: true })
  t.after(() => {
    if (hadOwn) Object.defineProperty(TLSSocket.prototype, 'setTypeOfService', previous)
    else delete TLSSocket.prototype.setTypeOfService
  })
  t.after(installSocketTosGuard())
  assert.notEqual(TLSSocket.prototype.setTypeOfService, tlsOwn)
  const socket = Object.create(TLSSocket.prototype)
  assert.equal(socket.setTypeOfService(0), socket)
})

test('multiple acquirers share one guard until all release, and late wrappers become transparent', () => {
  const error = Object.assign(new Error('setTypeOfService EINVAL'), { code: 'EINVAL', syscall: 'setTypeOfService' })
  const original = () => { throw error }
  const target = { setTypeOfService: original }
  const r1 = installSocketTosGuard(target)
  const guarded = target.setTypeOfService
  const r2 = installSocketTosGuard(target)
  assert.equal(target.setTypeOfService, guarded)
  r1()
  assert.equal(target.setTypeOfService, guarded)
  assert.equal(target.setTypeOfService(0), target)
  r2()
  assert.equal(target.setTypeOfService, original)

  const r3 = installSocketTosGuard(target)
  const retained = target.setTypeOfService
  function later(tos) { return retained.call(this, tos) }
  target.setTypeOfService = later
  assert.equal(target.setTypeOfService(0), target)
  r3()
  assert.equal(target.setTypeOfService, later)
  assert.throws(() => target.setTypeOfService(0), caught => caught === error)
})

test('main.js installs socket-tos-guard at startup', () => {
  const main = readFileSync(new URL('../src/main.js', import.meta.url), 'utf8')
  assert.match(main, /import \{ installSocketTosGuard \} from '\.\/socket-tos-guard\.js'\ninstallSocketTosGuard\(\)/)
})
