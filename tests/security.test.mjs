import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  assertWorkspacePayload,
  MAX_WORKSPACE_RECORDS,
  MIN_PASSWORD_LENGTH,
} from '../server/security.js'

test('password minimum is at least 8', () => {
  assert.ok(MIN_PASSWORD_LENGTH >= 8)
})

test('assertWorkspacePayload rejects non-array', () => {
  assert.throws(() => assertWorkspacePayload(null), /array/)
})

test('assertWorkspacePayload accepts small workspace', () => {
  assert.doesNotThrow(() =>
    assertWorkspacePayload([{ id: 'c1', records: [{ id: 1 }] }]),
  )
})

test('assertWorkspacePayload rejects too many records', () => {
  const records = Array.from({ length: MAX_WORKSPACE_RECORDS + 1 }, (_, i) => ({
    id: i,
  }))
  assert.throws(
    () => assertWorkspacePayload([{ id: 'c1', records }]),
    (err) => err.status === 413,
  )
})
