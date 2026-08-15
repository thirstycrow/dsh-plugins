// Driver-layer integration tests for dsh-browser: the REAL embedded driver
// (Playwright + system Chromium). Reproduces the driver-side bugs found in
// the review:
//   4. withPage switched currentInstance BEFORE ensurePage succeeded, so a
//      failed extract on an unopened instance hijacked the default instance.
//   5. ensurePage(allowCreate=false) minted an empty instance slot before
//      throwing "not open", leaving ghost slots that browser_close reported.
// Plus an end-to-end smoke test. Skipped when Playwright/Chromium is absent.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { apply as applyPlugin } from '../dsh-browser.mjs'
import {
  createSubprocess,
  makeHost,
  createAgent,
  executeDef,
  killAll,
} from './helpers.mjs'

// The driver locates playwright by walking up from cwd; the harness tree is
// the one deployment that has node_modules/.pnpm/playwright@<ver>.
const HARNESS_ROOT = '/home/jianghua/Projects/deepseek-harness'

function playwrightAvailable() {
  const pnpm = path.join(HARNESS_ROOT, 'node_modules', '.pnpm')
  if (!existsSync(pnpm)) return false
  try {
    return readdirSync(pnpm).some((n) => /^playwright@[0-9]/.test(n))
  } catch {
    return false
  }
}

const skip = !playwrightAvailable()

/** Boot the plugin with the REAL driver source (fake subprocess uses spec.argv[2]). */
function bootReal() {
  const sub = createSubprocess() // no driverSource -> plugin's own embedded driver
  const { host, tools } = makeHost({ subprocess: sub.service, workspaceRoot: HARNESS_ROOT })
  applyPlugin(host, {})
  createAgent(host)
  const def = (name) => tools.byName.get(name)
  return { sub, def }
}

const URL = 'data:text/html,<title>smoke</title><h1>hello</h1>'

test('smoke: open -> extract -> screenshot -> close', { skip }, async (t) => {
  const { sub, def } = bootReal()
  t.after(() => killAll(sub.children))
  const open = await executeDef(def('browser_open'), { url: URL })
  assert.equal(open.ok, true)
  assert.equal(open.title, 'smoke')
  assert.equal(open.status, null)

  const extract = await executeDef(def('browser_extract'), {})
  assert.match(extract.text, /hello/)

  const shot = await executeDef(def('browser_screenshot'), {})
  assert.equal(shot.mime, 'image/png')
  assert.ok(shot.sizeBytes > 0)
  assert.ok(shot.dataBase64.length > 0)

  const close = await executeDef(def('browser_close'), {})
  assert.deepEqual(close.closed, ['main'])
})

test('REGRESSION: extract on a never-opened instance leaves no ghost slot (close reports [])', { skip }, async (t) => {
  const { sub, def } = bootReal()
  t.after(() => killAll(sub.children))
  await assert.rejects(
    () => executeDef(def('browser_extract'), { instance: 'ghost' }),
    /not open/,
  )
  // a driver that minted an empty "ghost" slot would report it here
  const close = await executeDef(def('browser_close'), {})
  assert.deepEqual(close.closed, [], 'browser_close reported ghost instance slots')
})

test('REGRESSION: a failed extract does not switch the default instance', { skip }, async (t) => {
  const { sub, def } = bootReal()
  t.after(() => killAll(sub.children))
  await assert.rejects(
    () => executeDef(def('browser_extract'), { instance: 'ghost' }),
    /not open/,
  )
  // the next no-instance open must land on "main", not on the ghost id that
  // the failed extract used to write into currentInstance
  await executeDef(def('browser_open'), { url: URL })
  const close = await executeDef(def('browser_close'), {})
  assert.deepEqual(close.closed, ['main'], 'default instance was hijacked by a failed command')
})

test('browser_close with an empty-string instance targets that id instead of closing all', { skip }, async (t) => {
  const { sub, def } = bootReal()
  t.after(() => killAll(sub.children))
  await executeDef(def('browser_open'), { url: URL })
  const res = await executeDef(def('browser_close'), { instance: '' })
  // single-instance close returns the id itself (existing shape), not an array
  assert.equal(res.ok, true)
  assert.equal(res.closed, '', 'empty-string instance closed every browser instead')
  // 'main' must still be open after closing the empty-named instance
  const extract = await executeDef(def('browser_extract'), {})
  assert.match(extract.text, /hello/)
})