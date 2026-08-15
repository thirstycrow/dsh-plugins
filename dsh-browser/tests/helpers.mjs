// Test helpers for dsh-browser: a black-box harness that loads the real plugin
// module, fakes the Cordis host ctx (get/on/effect) and the subprocess service,
// and lets tests drive the plugin's tools exactly like the harness does.
//
// Two driver modes:
// - stub driver (default): a tiny JSON-lines echo process with crash/sleep
//   hooks, so manager-layer behaviour (crash containment, cancellation,
//   cleanup) is tested without Playwright or a browser.
// - real driver: pass no `driverSource` and the fake subprocess uses the
//   plugin's own embedded driver source (spec.argv[2]); the real driver then
//   needs Playwright + system Chromium (see driver.spec.mjs).
import { spawn as nodeSpawn } from 'node:child_process'

/** A minimal JSON-lines driver: answers every method, and supports
 *  `crash` (exit 17) and `sleep` (never reply) for failure-path tests. */
export const STUB_DRIVER = [
  "'use strict'",
  "const readline = require('readline')",
  "const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })",
  "process.stdout.write(JSON.stringify({ ready: true, pid: process.pid }) + '\\n')",
  "rl.on('line', (line) => {",
  "  let req",
  "  try { req = JSON.parse(line) } catch (e) { return }",
  "  if (req.method === 'crash') { process.exit(17); return }",
  "  if (req.params && req.params._hang) { setTimeout(() => {}, 60000); return }",
  "  process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { method: req.method, params: req.params } }) + '\\n')",
  "})",
].join('\n')

/**
 * Fake `ctx.subprocess` service. spawn() launches a real `node -e` child with
 * the requested driver source and returns a handle shaped exactly like the
 * subprocess-local contract (stdin/stdout/collected/done/terminate).
 */
export function createSubprocess({ driverSource, onSpawn } = {}) {
  const children = []
  const service = {
    async resolveExecutable() {
      return '/usr/bin/node'
    },
    spawn(spec) {
      const source = driverSource ?? spec.argv[2]
      const child = nodeSpawn(spec.argv[0], ['-e', source], {
        cwd: spec.cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      child.stderr.setEncoding('utf8')
      let stderrTail = ''
      child.stderr.on('data', (chunk) => {
        stderrTail = (stderrTail + chunk).slice(-2000)
      })
      const handle = {
        stdin: child.stdin,
        stdout: child.stdout,
        collected: {
          stderr: { readFrom: () => ({ text: stderrTail }) },
        },
        done: new Promise((resolve) =>
          child.on('close', (exitCode, signal) => resolve({ exitCode, signal }))),
        terminate() {
          try { child.kill('SIGTERM') } catch { /* already gone */ }
        },
      }
      children.push(child)
      onSpawn?.(child, spec)
      return handle
    },
  }
  return { service, children }
}

/**
 * Fake host ctx for the plugin's `apply(ctx, config)`: provides the two
 * services the plugin reads (`sandboxPolicy`, `subprocess`) and records
 * `agent/created` listeners.
 */
export function makeHost({ subprocess, workspaceRoot = '/home/jianghua/Projects/deepseek-harness' } = {}) {
  const tools = { registered: [], byName: new Map() }
  tools.register = (def) => {
    tools.registered.push(def)
    tools.byName.set(def.name, def)
    return () => { /* unregister: no-op in tests */ }
  }
  const createdListeners = []
  const host = {
    tools,
    createdListeners,
    get(name) {
      if (name === 'sandboxPolicy') return { workspaceRoot }
      if (name === 'subprocess') return subprocess
      return undefined
    },
    on(event, cb) {
      if (event === 'agent/created') host.createdListeners.push(cb)
      return () => {}
    },
    effect() {
      return () => {}
    },
  }
  return { host, tools, createdListeners }
}

/** Fire `agent/created` with a fake agent whose ctx the plugin registers into. */
export function createAgent(host) {
  const effects = []
  const agentCtx = {
    get(name) {
      return name === 'tools' ? host.tools : undefined
    },
    effect(cb) {
      const disposer = cb()
      effects.push(disposer)
      return disposer
    },
  }
  const agent = { ctx: agentCtx, id: 'test-agent' }
  for (const cb of host.createdListeners) cb({ agent })
  return { agent, effects }
}

/** Invoke one registered tool's execute() exactly as the harness would. */
export function executeDef(def, args = {}, signal) {
  const ac = new AbortController()
  return def.execute(args, { signal: signal ?? ac.signal })
}

/** Run fn while collecting every unhandled promise rejection. */
export async function withUnhandledCapture(fn) {
  const captured = []
  const handler = (reason) => captured.push(String((reason && reason.message) || reason))
  process.on('unhandledRejection', handler)
  try {
    await fn()
  } finally {
    process.removeListener('unhandledRejection', handler)
  }
  return captured
}

/** A minimal EventTarget-like signal that counts live abort listeners. */
export function countingSignal() {
  const listeners = new Set()
  return {
    aborted: false,
    addEventListener(type, fn) {
      if (type === 'abort') listeners.add(fn)
    },
    removeEventListener(type, fn) {
      if (type === 'abort') listeners.delete(fn)
    },
    abort() {
      for (const fn of [...listeners]) fn()
    },
    liveAbortListeners() {
      return listeners.size
    },
  }
}

/** Kill every spawned child; call from t.after(). */
export function killAll(children) {
  for (const child of children) {
    try { child.kill('SIGKILL') } catch { /* already gone */ }
  }
}