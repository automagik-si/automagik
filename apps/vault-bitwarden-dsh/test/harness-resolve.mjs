// Provider sources import Vault by its package name: resolve it to this repository's apps/vault-dsh.
import '../../vault-dsh/test/fixtures/resolve-vault.mjs'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Keep tests away from the real Automagik home and its Bot sign-in claim.
const testHome = mkdtempSync(join(tmpdir(), 'acp-test-home-'))
process.env.AUTOMAGIK_HOME = testHome
process.on('exit', () => rmSync(testHome, { recursive: true, force: true }))
