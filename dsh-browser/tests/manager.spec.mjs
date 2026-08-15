// Manager-layer tests for dsh-browser. These drive the plugin through a fake
// host ctx and a STUB driver process, so no Playwright/browser is needed.
// They reproduce the failure-path bugs found during the code review:
//   1. driver crash AFTER ready -> failDriver called `ready.reject` which was
//      nulled on the ready message -> TypeError + unhandled rejection + stale
//      state + subsequent commands hanging forever (also affects cleanup()).
//   2. subprocess service not mounted -> misleading `ready.promise` null crash.
//   7. abort listeners never removed after commands settle (leak per call).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { apply as applyPlugin } from '../dsh-browser.mjs'
import {
  STUB_DRIVER,
  createSubprocess,
  makeHost,
  createAgent,
  executeDef,
  withUnhandledCapture,
  countingSignal,
  killAll,
} from './helpers.mjs'

/** Boot the plugin with a stub driver and one registered agent. */
function boot() {
  const sub = createSubprocess({ driverSource: STUB_DRIVER })
  const { host, tools } = makeHost({ subprocess: sub.service })
  applyPlugin(host, {})
  const { effects } = createAgent(host)
  const def = (name) => tools.byName.get(name)
  return { sub, host, tools, effects, def }
}

const SHORT = 2500 // generous bound for "must NOT hang" assertions

test('REGRESSION: an invalid engine config fails loudly at apply time', () => {
  const sub = createSubprocess({ driverSource: STUB_DRIVER })
  const { host } = makeHost({ subprocess: sub.service })
  assert.throws(() => applyPlugin(host, { engine: 'netscape' }), /engine/)
  assert.throws(() => applyPlugin(host, { engine: 'chromium ' }), /engine/)
})

test('commands round-trip through a healthy stub driver', async (t) => {
  const { sub, def } = boot()
  t.after(() => killAll(sub.children))
  const res = await executeDef(def('browser_close'), {})
  assert.equal(res.method, 'close')
  assert.deepEqual(res.params, {})
})

test('REGRESSION: sendCommand without a subprocess service fails with a readable error, not a null crash', async (t) => {
  const { host, tools } = makeHost({ subprocess: undefined })
  applyPlugin(host, {})
  createAgent(host)
  const def = tools.byName.get('browser_close')
  await assert.rejects(
    () => executeDef(def, {}),
    /subprocess service not mounted/,
  )
})

test('REGRESSION: driver crash AFTER ready is contained — next command restarts the driver, no unhandled rejection', async (t) => {
  const { sub, def } = boot()
  t.after(() => killAll(sub.children))

  // warm up: driver spawns, sends ready, answers one command
  const first = await executeDef(def('browser_close'), {})
  assert.equal(first.method, 'close')
  const crashed = sub.children[sub.children.length - 1]

  const captured = await withUnhandledCapture(async () => {
    // hard-kill the driver while it is "ready"
    crashed.kill('SIGKILL')
    await new Promise((r) => setTimeout(r, 150))

    // the next command must auto-restart the driver and succeed
    const second = await Promise.race([
      executeDef(def('browser_close'), {}),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('command hung after driver crash (stale ready/handle state)')), SHORT)),
    ])
    assert.equal(second.method, 'close')
    assert.ok(sub.children.length >= 2, 'expected the driver to have been respawned')
  })
  assert.deepEqual(captured, [], 'driver crash leaked an unhandled rejection')
})

test('REGRESSION: pending commands are rejected when the driver crashes (not left hanging)', async (t) => {
  const { sub, def } = boot()
  t.after(() => killAll(sub.children))
  await executeDef(def('browser_close'), {}) // warm up
  const crashed = sub.children[sub.children.length - 1]

  // a command the stub never answers, then the driver dies
  const hung = executeDef(def('browser_close'), { _hang: true }).catch((e) => e)
  await new Promise((r) => setTimeout(r, 60))
  crashed.kill('SIGKILL')

  const err = await Promise.race([
    hung,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error('pending command was never rejected after the driver crash')), SHORT)),
  ])
  assert.ok(err instanceof Error)
  assert.match(err.message, /browser driver exited|failed to start/i)
})

test('aborting exec.signal cancels an in-flight command', async (t) => {
  const { sub, def } = boot()
  t.after(() => killAll(sub.children))
  await executeDef(def('browser_close'), {}) // warm up

  const ac = new AbortController()
  const hung = executeDef(def('browser_close'), { _hang: true }, ac.signal).catch((e) => e)
  await new Promise((r) => setTimeout(r, 60))
  ac.abort()
  const err = await Promise.race([
    hung,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error('abort did not cancel the in-flight command')), SHORT)),
  ])
  assert.ok(err instanceof Error)
  assert.match(err.message, /cancelled/)
})

test('REGRESSION: abort listeners are removed once commands settle (no per-call leak)', async (t) => {
  const { sub, def } = boot()
  t.after(() => killAll(sub.children))
  const signal = countingSignal()
  for (let i = 0; i < 3; i++) {
    await executeDef(def('browser_close'), {}, signal)
  }
  assert.equal(
    signal.liveAbortListeners(),
    0,
    'abort listeners leaked across settled commands',
  )
})

test('REGRESSION: cleanup() rejects in-flight commands and does not throw on an already-ready driver', async (t) => {
  const { sub, def, effects } = boot()
  t.after(() => killAll(sub.children))
  await executeDef(def('browser_close'), {}) // driver is ready

  // a pending command, then the agent's cleanup effect runs (driver is ready:
  // this used to hit the nulled ready.reject and throw a TypeError, skipping
  // the terminate + pending rejection)
  const hung = executeDef(def('browser_close'), { _hang: true }).catch((e) => e)
  await new Promise((r) => setTimeout(r, 60))
  for (const dispose of effects) {
    if (typeof dispose === 'function') dispose() // must not throw
  }
  const err = await Promise.race([
    hung,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error('cleanup did not reject the pending command')), SHORT)),
  ])
  assert.ok(err instanceof Error)
  assert.match(err.message, /browser plugin stopped/)
})