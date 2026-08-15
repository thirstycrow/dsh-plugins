// dsh-browser: host-level browser tool plugin (mounted via ~/.dsh/cordis.patch.yml).
//
// Architecture:
// - Every agent (session) gets its OWN browser manager: a separate driver
//   process spawned lazily on first use, terminated when the agent is
//   disposed. Sessions can never interfere with each other's browsers.
// - Within one session, the driver supports MULTIPLE named browser instances
//   (separate Chromium processes). browser_open(instance:"x") creates/uses
//   that instance; other tools accept an optional `instance` (default: the
//   most recently used one). browser_close() closes all, or one by id.
// - Tools are registered into each agent's own scoped context on
//   `agent/created` — the same path preset rows use, so any preset sees them.
//
// The driver is a Node process speaking JSON-lines over stdio; it locates the
// deployment's playwright under node_modules/.pnpm and launches system
// Chromium binaries. Headless by default; headed:true opens visible windows.
//
// No `inject`: the row must activate in the host composition immediately;
// `tools` and `subprocess` are resolved lazily per agent / per tool call.
//
// Import-free on purpose: this file loads from the user home directory, where
// Node's upward node_modules walk cannot reach harness packages.
export const name = 'dsh-browser'

export function apply(ctx, config) {
  const engineName = (config && config.engine) || 'chromium'
  if (engineName !== 'chromium' && engineName !== 'firefox' && engineName !== 'webkit') {
    throw new Error('[dsh-browser] invalid config.engine "' + engineName + '" (expected chromium | firefox | webkit)')
  }
  const sandboxPolicy = ctx.get('sandboxPolicy')
  const workspaceRoot = (sandboxPolicy && sandboxPolicy.workspaceRoot) || '/home/jianghua/Projects/deepseek-harness'

  // Built as an array of double-quoted lines joined by '\n' instead of a
  // template literal so backslashes inside the driver source survive intact.
  const RAW_DRIVER_LINES = [
    "'use strict'",
    "const fs = require('fs')",
    "const path = require('path')",
    "const readline = require('readline')",
    '',
    "function findPlaywright() {",
    "  let dir = process.cwd()",
    "  for (let i = 0; i < 8; i++) {",
    "    const pnpm = path.join(dir, 'node_modules', '.pnpm')",
    "    try {",
    "      if (fs.existsSync(pnpm)) {",
    "        const names = fs.readdirSync(pnpm).filter((n) => /^playwright@[0-9]/.test(n))",
    "        for (const name of names) {",
    "          const entry = path.join(pnpm, name, 'node_modules', 'playwright')",
    "          if (fs.existsSync(path.join(entry, 'package.json'))) return entry",
    "        }",
    "      }",
    "    } catch (e) { /* keep walking */ }",
    "    const up = path.dirname(dir)",
    "    if (up === dir) return null",
    "    dir = up",
    "  }",
    "  return null",
    "}",
    '',
    "const pwPath = findPlaywright()",
    "if (!pwPath) {",
    "  console.error('playwright not found under node_modules/.pnpm from ' + process.cwd())",
    "  process.exit(3)",
    "}",
    '',
    "const PW = require(pwPath)",
    "const ENGINE = PW[ENGINE_NAME] || PW.chromium",
    '',
    "const EXECUTABLE_CANDIDATES = [",
    "  '/usr/bin/google-chrome',",
    "  '/usr/bin/google-chrome-stable',",
    "  '/usr/bin/chromium-browser',",
    "  '/usr/bin/chromium',",
    "  '/snap/bin/chromium',",
    "]",
    '',
    "let instances = {}",
    "let currentInstance = 'main'",
    '',
    "function send(msg) {",
    "  process.stdout.write(JSON.stringify(msg) + '\\n')",
    "}",
    '',
    "async function launchBrowser(headed) {",
    "  // Plain Playwright launch(): one API for any engine (chromium/firefox/",
    "    // webkit). Only Chromium takes the executable candidates and extra flags;",
    "    // the other engines use Playwright's own browser installs.",
    "  if (ENGINE_NAME === 'chromium') {",
    "    let lastError = null",
    "    for (const executablePath of EXECUTABLE_CANDIDATES) {",
    "      try {",
    "        return await ENGINE.launch({ executablePath: executablePath, headless: !headed, args: ['--no-sandbox', '--disable-dev-shm-usage', '--no-default-browser-check'] })",
    "      } catch (err) {",
    "        lastError = err",
    "      }",
    "    }",
    "    throw new Error('could not launch chromium: ' + (lastError && lastError.message))",
    "  }",
    "  return ENGINE.launch({ headless: !headed })",
    "}",
    '',
    "function instRef(id) {",
    "  if (!instances[id]) instances[id] = {}",
    "  return instances[id]",
    "}",
    '',
    "function isClosedErr(err) {",
    "  return String((err && err.message) || err).includes('closed')",
    "}",
    '',
    "async function ensurePage(id, headed, allowCreate) {",
    "  let inst = instances[id]",
    "  if (!inst) {",
    "    if (!allowCreate) {",
    "      throw new Error('browser instance \"' + id + '\" is not open; use browser_open(instance:\"' + id + '\") first')",
    "    }",
    "    inst = instances[id] = {}",
    "  }",
    "  if (inst.headed === undefined) inst.headed = !!headed",
    "  if (inst.browser && inst.page) return inst",
    "  if (!inst.browser) inst.browser = await launchBrowser(inst.headed)",
    "  if (!inst.context) inst.context = await inst.browser.newContext({ viewport: { width: 1280, height: 800 } })",
    "  if (!inst.page) inst.page = await inst.context.newPage()",
    "  return inst",
    "}",
    '',
    "async function withPage(params, fn, allowCreate) {",
    "  const id = (params && params.instance) || currentInstance",
    "  const inst = await ensurePage(id, params && params.headed, allowCreate)",
    "  currentInstance = id",
    "  try {",
    "    return await fn(inst)",
    "  } catch (err) {",
    "    // A closed page or browser surfaces its natural error; only the stale",
    "    // instance state is dropped so the next explicit browser_open starts",
    "    // fresh. Post-close behavior policy belongs to the user's prompts, not",
    "    // the plugin: nothing is rebuilt and no guidance is added.",
    "    if (isClosedErr(err)) {",
    "      const inst = instances[id]",
    "      if (inst && inst.browser) inst.browser.close().catch(() => {})",
    "      delete instances[id]",
    "      if (currentInstance === id) currentInstance = 'main'",
    "    }",
    "    throw err",
    "  }",
    "}",
    '',
    "async function goto(params) {",
    "  return withPage(params, async (inst) => {",
    "    const resp = await inst.page.goto(params.url, { waitUntil: 'domcontentloaded', timeout: params.timeoutMs ?? 30000 })",
    "    return { ok: true, title: await inst.page.title(), url: inst.page.url(), status: resp ? resp.status() : null }",
    "  }, true)",
    "}",
    '',
    "const handlers = {",
    "  open(params) { return goto(params) },",
    "  navigate(params) { return goto(params) },",
    "  async extract(params) {",
    "    return withPage(params, async (inst) => {",
    "      const data = await inst.page.evaluate(() => {",
    "        const raw = document.body ? document.body.innerText : ''",
    "        return { title: document.title, url: location.href, text: raw.replace(/\\s+/g, ' ').trim().slice(0, 20000) }",
    "      })",
    "      return data",
    "    }, false)",
    "  },",
    "  async click(params) {",
    "    return withPage(params, async (inst) => {",
    "      await inst.page.click(params.selector, { timeout: 10000 })",
    "      return { ok: true, url: inst.page.url(), title: await inst.page.title() }",
    "    }, false)",
    "  },",
    "  async type(params) {",
    "    return withPage(params, async (inst) => {",
    "      await inst.page.fill(params.selector, params.text, { timeout: 10000 })",
    "      return { ok: true }",
    "    }, false)",
    "  },",
    "  async press(params) {",
    "    return withPage(params, async (inst) => {",
    "      await inst.page.keyboard.press(params.key)",
    "      return { ok: true, url: inst.page.url() }",
    "    }, false)",
    "  },",
    "  async screenshot(params) {",
    "    return withPage(params, async (inst) => {",
    "      const buf = await inst.page.screenshot({ type: 'png' })",
    "      const viewport = inst.page.viewportSize() || { width: 0, height: 0 }",
    "      let savedPath = null",
    "      if (params && params.path) {",
    "        fs.writeFileSync(params.path, buf)",
    "        savedPath = params.path",
    "      }",
    "      return { mime: 'image/png', width: viewport.width, height: viewport.height, sizeBytes: buf.length, savedPath: savedPath, dataBase64: buf.toString('base64') }",
    "    }, false)",
    "  },",
    "  async eval(params) {",
    "    return withPage(params, async (inst) => {",
    "      const result = await inst.page.evaluate(params.expression)",
    "      return { result }",
    "    }, false)",
    "  },",
    "  async close(params) {",
    "    const id = params && params.instance",
    "    if (id !== undefined && id !== null) {",
    "      const inst = instances[id]",
    "      if (inst && inst.browser) await inst.browser.close().catch(() => {})",
    "      delete instances[id]",
    "      if (currentInstance === id) currentInstance = 'main'",
    "      return { ok: true, closed: id }",
    "    }",
    "    const ids = Object.keys(instances)",
    "    for (const k of ids) {",
    "      const inst = instances[k]",
    "      if (inst && inst.browser) await inst.browser.close().catch(() => {})",
    "    }",
    "    instances = {}",
    "    currentInstance = 'main'",
    "    return { ok: true, closed: ids }",
    "  },",
    "}",
    '',
    "const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })",
    "rl.on('line', (line) => {",
    "  let req",
    "  try { req = JSON.parse(line) } catch (err) { send({ id: null, ok: false, error: 'invalid json: ' + err.message }); return }",
    "  const handler = handlers[req.method]",
    "  if (!handler) { send({ id: req.id, ok: false, error: 'unknown method: ' + req.method }); return }",
    "  Promise.resolve()",
    "    .then(() => handler(req.params || {}))",
    "    .then((result) => send({ id: req.id, ok: true, result }))",
    "    .catch((err) => send({ id: req.id, ok: false, error: String((err && err.message) || err) }))",
    "})",
    '',
    "process.stdout.write(JSON.stringify({ ready: true, pid: process.pid, playwright: pwPath }) + '\\n')",
  ]
  // Inject the configured engine into the driver source before the driver is
  // spawned (plain Playwright launch() supports chromium/firefox/webkit alike).
  const DRIVER_SOURCE = 'const ENGINE_NAME = ' + JSON.stringify(engineName) + ';\n' + RAW_DRIVER_LINES.join('\n')

  /** One agent's private browser manager: its own driver process and state. */
  function createBrowserManager() {
    let handle = undefined
    let ready = null
    let nextId = 1
    const pending = new Map()
    let buf = ''
    let stderrTail = ''

    function noteStderr() {
      if (handle && handle.collected && handle.collected.stderr) {
        try {
          const read = handle.collected.stderr.readFrom(0)
          if (read && read.text) stderrTail = read.text.slice(-2000)
        } catch (e) { /* ignore */ }
      }
    }

    function failDriver(err) {
      noteStderr()
      const detail = stderrTail ? err.message + ' (driver stderr: ' + stderrTail + ')' : err.message
      const wrapped = new Error(detail)
      // The ready promise may already have resolved (a healthy driver that
      // later crashed) — its reject was nulled on the ready message. Guard
      // before calling and never let a rejection throw here: this is the
      // crash path and must always finish cleaning state up, or the next
      // command would hang against stale ready/handle references.
      const r = ready
      if (r) {
        try { if (typeof r.reject === 'function') r.reject(wrapped) } catch (e) { /* ignore */ }
        ready = null
      }
      for (const entry of pending.values()) {
        try { entry.reject(wrapped) } catch (e) { /* ignore */ }
      }
      pending.clear()
      handle = undefined
    }

    function startDriver() {
      if (ready) return ready.promise
      const subprocess = ctx.get('subprocess')
      if (subprocess === undefined) {
        return Promise.reject(new Error('[dsh-browser] subprocess service not mounted'))
      }
      let resolveReady
      let rejectReady
      ready = { promise: new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject }) }
      ready.resolve = resolveReady
      ready.reject = rejectReady
      ready.promise.catch(() => {})
      const boot = (async () => {
        let nodePath
        try {
          nodePath = await subprocess.resolveExecutable('node')
        } catch (err) {
          nodePath = '/usr/bin/node'
        }
        handle = subprocess.spawn({
          argv: [nodePath, '-e', DRIVER_SOURCE],
          cwd: workspaceRoot,
          stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: 65536 } },
          graceMs: 5000,
        })
        // A write to a dead driver's stdin surfaces as an 'error' event on
        // the pipe; absorb it so the harness process is never taken down by a
        // command racing the driver's exit (failDriver rejects that pending
        // entry through the done handler instead).
        if (handle.stdin) handle.stdin.on('error', () => { /* best-effort pipe */ })
        handle.stdout.setEncoding('utf8')
        handle.stdout.on('data', (chunk) => {
          buf += chunk
          let i
          while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i)
            buf = buf.slice(i + 1)
            if (!line.trim()) continue
            let msg
            try { msg = JSON.parse(line) } catch (e) { continue }
            if (msg.ready) {
              const resolve = ready && ready.resolve
              if (ready) { ready.resolve = null; ready.reject = null }
              if (resolve) resolve(true)
              continue
            }
            const entry = pending.get(msg.id)
            if (entry) {
              pending.delete(msg.id)
              if (msg.ok) entry.resolve(msg.result)
              else entry.reject(new Error(msg.error || 'browser command failed'))
            }
          }
        })
        handle.done.then((outcome) => {
          const why = outcome.exitCode !== null ? 'with code ' + outcome.exitCode : 'via ' + outcome.signal
          failDriver(new Error('browser driver exited ' + why))
        }).catch((err) => {
          failDriver(new Error('browser driver failed to start: ' + (err && err.message)))
        })
      })()
      boot.catch((err) => failDriver(err))
      return ready.promise
    }

    async function sendCommand(method, params, exec) {
      if (!ready) await startDriver()
      else await ready.promise
      const id = nextId++
      return new Promise((resolve, reject) => {
        const onAbort = () => {
          pending.delete(id)
          reject(new Error('browser command cancelled'))
        }
        // Drop the abort listener once the command settles so settled
        // commands do not accumulate listeners on the caller's signal.
        const removeAbort = () => {
          if (exec && exec.signal) exec.signal.removeEventListener('abort', onAbort)
        }
        pending.set(id, {
          resolve: (value) => { removeAbort(); resolve(value) },
          reject: (err) => { removeAbort(); reject(err) },
        })
        if (exec && exec.signal) {
          if (exec.signal.aborted) { onAbort(); return }
          exec.signal.addEventListener('abort', onAbort, { once: true })
        }
        try {
          handle.stdin.write(JSON.stringify({ id, method, params: params || {} }) + '\n')
        } catch (err) {
          pending.delete(id)
          removeAbort()
          reject(err)
        }
      })
    }

    function cleanup() {
      if (ready) {
        try { if (typeof ready.reject === 'function') ready.reject(new Error('browser plugin stopped')) } catch (e) { /* ignore */ }
        ready = null
      }
      if (handle) {
        try { handle.terminate() } catch (e) { /* already gone */ }
        handle = undefined
      }
      for (const entry of pending.values()) {
        try { entry.reject(new Error('browser plugin stopped')) } catch (e) { /* ignore */ }
      }
      pending.clear()
    }

    return { sendCommand, cleanup }
  }

  const jsonRender = (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }]
  const shotRender = (_args, value) => [{
    type: 'text',
    text: value.savedPath
      ? 'Screenshot saved to ' + value.savedPath + ' (' + value.width + 'x' + value.height + ' PNG, ' + value.sizeBytes + ' bytes).'
      : 'Screenshot captured: ' + value.width + 'x' + value.height + ' PNG, ' + value.sizeBytes + ' bytes (base64 in the stored result; pass path to save a file).',
  }]

  const INSTANCE_PARAM = {
    type: 'string',
    description: 'Browser instance id for this session (default: the most recently used instance; "main" initially). Passing a new id opens a separate browser instance; later commands target it with the same id.',
  }

  function makeToolDefs(mgr) {
    return [
      {
        name: 'browser_open',
        description: 'Open (or navigate) a URL in this session\u2019s browser. Each session owns its own browser, and each `instance` id is a separate browser process \u2014 use browser_open(instance:"b") to open a second browser in parallel. By default it runs headless (no window); pass headed:true to open a visible browser window. Returns the page title, final URL, and HTTP status. Then read content with browser_extract, interact with browser_click/browser_type/browser_press, or capture browser_screenshot.',
        parameters: {
          type: 'object',
          properties: {
            url: { type: 'string', description: 'Absolute URL to open (http or https).' },
            headed: { type: 'boolean', description: 'When true, launch a visible browser window instead of headless. Only the first open of an instance decides.' },
            timeoutMs: { type: 'integer', description: 'Navigation timeout in milliseconds (default 30000).' },
            instance: INSTANCE_PARAM,
          },
          required: ['url'],
        },
        output: { schema: { type: 'object' }, render: jsonRender },
        execute: (args, exec) => mgr.sendCommand('open', args, exec),
      },
      {
        name: 'browser_extract',
        description: 'Extract the current page as plain text (body innerText, whitespace-collapsed, capped at 20000 characters) plus the document title and URL.',
        parameters: { type: 'object', properties: { instance: INSTANCE_PARAM } },
        output: { schema: { type: 'object' }, render: jsonRender },
        execute: (args, exec) => mgr.sendCommand('extract', args, exec),
      },
      {
        name: 'browser_click',
        description: 'Click the element matching a CSS selector on the current page. Returns the resulting URL and title, because the click may trigger navigation. Selectors are standard CSS, e.g. "#search", "button.submit", "a[href*=docs]".',
        parameters: {
          type: 'object',
          properties: {
            selector: { type: 'string', description: 'CSS selector of the element to click.' },
            instance: INSTANCE_PARAM,
          },
          required: ['selector'],
        },
        output: { schema: { type: 'object' }, render: jsonRender },
        execute: (args, exec) => mgr.sendCommand('click', args, exec),
      },
      {
        name: 'browser_type',
        description: 'Type text into the input, textarea, or contenteditable element matching a CSS selector, replacing its current value. Use it to fill forms before clicking a submit control.',
        parameters: {
          type: 'object',
          properties: {
            selector: { type: 'string', description: 'CSS selector of the input element.' },
            text: { type: 'string', description: 'Text to enter.' },
            instance: INSTANCE_PARAM,
          },
          required: ['selector', 'text'],
        },
        output: { schema: { type: 'object' }, render: jsonRender },
        execute: (args, exec) => mgr.sendCommand('type', args, exec),
      },
      {
        name: 'browser_press',
        description: 'Press a keyboard key on the current page, using Playwright key names such as "Enter", "Tab", "Escape", "Control+A", "F5". Useful for submitting forms or triggering shortcuts that a plain click cannot.',
        parameters: {
          type: 'object',
          properties: {
            key: { type: 'string', description: 'Playwright keyboard key name.' },
            instance: INSTANCE_PARAM,
          },
          required: ['key'],
        },
        output: { schema: { type: 'object' }, render: jsonRender },
        execute: (args, exec) => mgr.sendCommand('press', args, exec),
      },
      {
        name: 'browser_screenshot',
        description: 'Capture a PNG screenshot of the current page viewport. Pass an absolute path to save the PNG to disk (the driver writes the file directly); otherwise the base64 data is only in the stored tool result.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Optional absolute file path to save the PNG to, e.g. /home/user/Desktop/shot.png.' },
            instance: INSTANCE_PARAM,
          },
        },
        output: { schema: { type: 'object' }, render: shotRender },
        execute: (args, exec) => mgr.sendCommand('screenshot', args, exec),
      },
      {
        name: 'browser_eval',
        description: 'Run an arbitrary JavaScript expression in the page context and return its JSON-serializable result. A powerful escape hatch for extraction or actions not covered by the other tools: the expression runs inside the page with document, window, location, and friends available.',
        parameters: {
          type: 'object',
          properties: {
            expression: { type: 'string', description: 'JavaScript expression to evaluate in the page; its value must be JSON-serializable.' },
            instance: INSTANCE_PARAM,
          },
          required: ['expression'],
        },
        output: { schema: { type: 'object' }, render: jsonRender },
        execute: (args, exec) => mgr.sendCommand('eval', args, exec),
      },
      {
        name: 'browser_close',
        description: 'Close browser instances of this session. Pass an `instance` id to close just that browser; omit it to close all instances of this session. The browser restarts lazily on the next browser_open.',
        parameters: { type: 'object', properties: { instance: { type: 'string', description: 'Instance id to close; omit to close ALL instances of this session.' } } },
        output: { schema: { type: 'object' }, render: jsonRender },
        execute: (args, exec) => mgr.sendCommand('close', args, exec),
      },
    ]
  }

  // Register per-agent browser managers and tools as agents are created.
  // Effects live on the agent's fiber and unwind with it (driver terminated,
  // tools unregistered). A throwing listener would veto agent creation, so
  // failures are contained and logged.
  ctx.on('agent/created', ({ agent }) => {
    const agentCtx = agent && agent.ctx
    if (!agentCtx) return
    const tools = agentCtx.get('tools')
    if (tools === undefined) return
    const mgr = createBrowserManager()
    try {
      for (const def of makeToolDefs(mgr)) {
        agentCtx.effect(() => tools.register(def))
      }
      agentCtx.effect(() => () => mgr.cleanup())
    } catch (err) {
      console.error('[dsh-browser] register failed for agent:', (err && err.message) || err)
    }
  })
}
