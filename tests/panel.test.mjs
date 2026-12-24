// `board.mjs panel …`: what the Herdr App's panel reads and presses (panel.mjs). A press goes the
// terminal board's way, once, and only for the question the user saw.
import "./guard.mjs"
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

import { contract, coordinatorNotes, noteCoordinatorSession, outliving, PANEL, readBoard } from "../board.mjs"
import { herdrOf } from "../hooks/board-hook.mjs"
import { carryOut, confirmText, panelEnv, panelView, pressRefusal, questionSig, runsWhat, snapshot } from "../panel.mjs"

const ROOT = fileURLToPath(new URL("../", import.meta.url))
const BOARD = join(ROOT, "board.mjs")
const FAKE_HERDR = join(ROOT, "tests", "fixtures", "fake-herdr.mjs")
const COORD = { name: "coord", agent_status: "idle", workspace_id: "w9", pane_id: "w9:p1", interactive_ready: true }

/** A scratch board with a coordinator in the fake Herdr, called as the App does: outside any pane. */
function setup({ agents = [COORD] } = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "panel-")))
  spawnSync("git", ["-C", base, "init", "-q"])
  const herdr = join(base, "herdr.json")
  writeFileSync(herdr, JSON.stringify({ agents }))
  const env = { ...process.env, HERDR_BIN_PATH: FAKE_HERDR, FAKE_HERDR_STATE: herdr, JOB_BOARD_FILE: "", JOB_BOARD_HOME: join(base, ".git", "board-state"), HOME: join(base, ".git", "home"), NO_COLOR: "1", TZ: "UTC" }
  for (const key of ["CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "HC_TERMINAL_ID", "HC_SCOPE", "JOB_BOARD_NOW"]) delete env[key]
  // The coordinator's own pane, for writing cards.
  const pane = { HERDR_ENV: "1", HERDR_WORKSPACE_ID: "w9", HERDR_PANE_ID: "w9:p1" }
  const board = (...args) => {
    const r = spawnSync(process.execPath, [BOARD, ...args], { cwd: base, env: { ...env, ...pane }, encoding: "utf8" })
    assert.equal(r.status, 0, `board ${args.join(" ")}: ${r.stderr}`)
    return r.stdout
  }
  const raw = (args, extra = {}) => spawnSync(process.execPath, [BOARD, "panel", ...args], { cwd: base, env: { ...env, ...extra }, encoding: "utf8" })
  const panel = (args, extra) => {
    const r = raw(args, extra)
    assert.equal(r.status, 0, `panel ${args.join(" ")}: ${r.stderr}`)
    return JSON.parse(r.stdout)
  }
  const file = join(env.JOB_BOARD_HOME, "board.json")
  const sent = () => JSON.parse(readFileSync(herdr, "utf8")).log.filter((a) => a[0] === "agent" && a[1] === "prompt")
  const card = (id) => readBoard(file).items.find((i) => i.id === id)
  const ask = (...extra) => board("add", "waiting", "Choose the export format", "--desc", "Both open in a spreadsheet.", "--ask", "Which format should the export use?", "--option", "Use the short format", "--option", "Use the full format", "--suggest", "Use the short format", ...extra)
  const waiting = () => panel(["snapshot"]).view.sections[0].cards
  let n = 0
  const press = (id, label, more = [], pressId = `press-${++n}-test`, extra) => panel(["press", id, label, "--question", waiting().find((c) => c.id === id)?.question ?? "none", "--press", pressId, ...more].map(String), extra)
  return { base, env, file, herdr, board, raw, panel, sent, card, ask, waiting, press, done: () => rmSync(base, { recursive: true, force: true }) }
}
const using = (options, body) => async () => {
  const s = setup(options)
  try {
    await body(s)
  } finally {
    s.done()
  }
}

test("the snapshot: every section in the terminal board's order, a waiting card with its question, buttons and where Other… goes", using({}, (s) => {
  s.ask()
  s.board("add", "todo", "Tidy the settings page", "--desc", "Group the switches.")
  s.board("add", "queue", "Show the address on the slip", "--desc", "Packers look it up by hand.")
  s.board("job-start", "export-dialog", "--title", "Build the export dialog", "--desc", "Pick the dates, then download.")
  s.board("now", "4", "drawing the date picker")
  const got = s.panel(["snapshot"])
  assert.equal(got.protocol, PANEL.protocol)
  assert.equal(got.view.need, 1)
  assert.deepEqual(got.view.sections.map((x) => [x.id, x.cards.length]), [["waiting", 1], ["doing", 1], ["queue", 1], ["todo", 1], ["done", 0]])
  const [card] = got.view.sections[0].cards
  assert.equal(card.title, "Choose the export format")
  assert.deepEqual(card.asks, ["Which format should the export use?"])
  assert.deepEqual(card.buttons, [{ label: "Use the short format", suggested: true }, { label: "Use the full format" }])
  assert.equal(card.chat.pane, "w9:p1")
  const [doing] = got.view.sections[1].cards
  assert.deepEqual([doing.job, doing.now.t], ["export-dialog", "drawing the date picker"])
  assert.equal(got.view.sections[3].cards[0].queue, "queue")
  assert.equal(got.view.sections[2].cards[0].queue, "todo")
}))

test("ages are times, not words: a quiet board keeps its mark as the clock moves on", using({}, (s) => {
  s.ask()
  const at = (ms) => JSON.stringify(panelView(s.file, { agents: [COORD], now: new Date(Date.now() + ms) }))
  assert.equal(at(0), at(5 * 60_000))
}))

test("waiting for a change: nothing new gives no view back after the wait; a write ends the wait at once", using({}, async (s) => {
  s.ask()
  const { sig } = s.panel(["snapshot"])
  const quiet = await snapshot(s.file, { since: sig, wait: 0.5 }, s.env)
  assert.deepEqual([quiet.sig, quiet.view], [sig, undefined])
  const started = Date.now()
  const waiting = snapshot(s.file, { since: sig, wait: 20 }, s.env)
  await new Promise((done) => setTimeout(done, 300))
  await new Promise((done) => spawn(process.execPath, [BOARD, "edit", "1", "--title", "Choose the file format"], { cwd: s.base, env: { ...s.env, HERDR_ENV: "1", HERDR_WORKSPACE_ID: "w9", HERDR_PANE_ID: "w9:p1" }, stdio: "ignore" }).on("close", done))
  const got = await waiting
  assert.equal(got.view.sections[0].cards[0].title, "Choose the file format")
  assert.notEqual(got.sig, sig)
  assert.ok(Date.now() - started < 8000, "well before the 20 s were up")
}))

test("an agent's state reaches a waiting snapshot without any write", using({}, async (s) => {
  s.board("job-start", "export-dialog", "--title", "Build the export dialog", "--desc", "Pick the dates.")
  const { sig } = s.panel(["snapshot"])
  const waiting = snapshot(s.file, { since: sig, wait: 12 }, s.env)
  setTimeout(() => writeFileSync(s.herdr, JSON.stringify({ agents: [COORD, { name: "export-dialog", agent_status: "working", pane_id: "w9:p2", workspace_id: "w9" }] })), 300)
  const card = (await waiting).view.sections[1].cards[0]
  assert.deepEqual([card.state.t, card.state.s, card.pane], ["working", "working", "w9:p2"])
  // Its status line older than its last event: the line says so, the state still says it works.
  s.board("now", "1", "drawing the date picker")
  await new Promise((done) => setTimeout(done, 20))
  const raw = JSON.parse(readFileSync(s.file, "utf8"))
  raw.items[0].event = { kind: "job report", at: new Date().toISOString() }
  writeFileSync(s.file, JSON.stringify(raw))
  const later = s.panel(["snapshot"]).view.sections[1].cards[0]
  assert.deepEqual([later.state.t, later.now.stale], ["working", true])
}))

test("no Herdr on the machine: the board still shows, and says the jobs' states aren't known", using({}, (s) => {
  s.ask()
  const { view } = s.panel(["snapshot"], { HERDR_BIN_PATH: "/nonexistent" })
  assert.equal(view.noAgents, true)
  assert.equal(view.sections[0].cards.length, 1)
}))

test("a press: the coordinator gets the terminal board's message, the card moves with the same record", using({}, (s) => {
  s.ask()
  const r = s.press(1, "Use the full format")
  assert.equal(r.status, "sent")
  assert.equal(s.sent().length, 1)
  assert.match(s.sent()[0].join(" "), /Board card 1 \(.*Choose the export format\): Use the full format/)
  const c = s.card(1)
  assert.equal(c.column, "doing")
  assert.equal(c.answered.label, "Use the full format")
  assert.equal(s.waiting().length, 0)
}))

test("a press reaches a coordinator that keeps an inbox socket, in the Herdr its session note names, as a post and not typed in", using({}, async (s) => {
  s.ask()
  const path = join(s.base, "coord.sock")
  let got = ""
  const server = createServer((c) => c.on("data", (d) => (got += d)))
  await new Promise((done) => server.listen(path, done))
  try {
    noteCoordinatorSession(s.file, { socket: path, pane: "w9:p1", sessionId: "one", workspace: "w9", herdr: { HERDR_BIN_PATH: FAKE_HERDR } })
    // As the App starts it: no Herdr in the environment at all. Not spawnSync: the socket is ours.
    const { HERDR_BIN_PATH: _b, ...env } = s.env
    const call = (args) => new Promise((done) => {
      let out = ""
      const c = spawn(process.execPath, [BOARD, "panel", ...args], { cwd: s.base, env })
      c.stdout.on("data", (d) => (out += d))
      c.on("close", () => done(JSON.parse(out)))
    })
    const [card] = (await call(["snapshot"])).view.sections[0].cards
    assert.equal(card.chat.pane, "w9:p1")
    assert.equal((await call(["press", "1", "Use the short format", "--question", card.question, "--press", "by-the-socket"])).status, "sent")
    for (let i = 0; i < 100 && !got; i++) await new Promise((done) => setTimeout(done, 20))
    assert.match(got, /\[board answer\] card 1 \(.*Choose the export format\): Use the short format/)
    assert.equal(got.split("[board answer]").length, 2, "once")
    assert.equal(s.sent().length, 0)
  } finally {
    server.close()
  }
}))

test("the same press asked for twice (a dropped line) is sent once and gives the same result", using({}, async (s) => {
  s.ask()
  const q = s.waiting()[0].question
  const args = ["press", "1", "Use the short format", "--question", q, "--press", "same-press-id"]
  const call = () => new Promise((done) => {
    let out = ""
    const c = spawn(process.execPath, [BOARD, "panel", ...args], { cwd: s.base, env: s.env })
    c.stdout.on("data", (d) => (out += d))
    c.on("close", () => done(JSON.parse(out)))
  })
  const [a, b] = await Promise.all([call(), call()])
  assert.deepEqual(a, b)
  assert.equal(a.status, "sent")
  assert.deepEqual(s.panel(args), a)
  assert.equal(s.sent().length, 1)
}))

test("two computers press different buttons at once: one goes through", using({}, async (s) => {
  s.ask()
  const q = s.waiting()[0].question
  const call = (label, id) => new Promise((done) => {
    let out = ""
    const c = spawn(process.execPath, [BOARD, "panel", "press", "1", label, "--question", q, "--press", id], { cwd: s.base, env: { ...s.env, FAKE_HERDR_DELAY_MS: "400" } })
    c.stdout.on("data", (d) => (out += d))
    c.on("close", () => done(JSON.parse(out).status))
  })
  const got = await Promise.all([call("Use the short format", "computer-one"), call("Use the full format", "computer-two")])
  assert.equal(got.filter((x) => x === "sent").length, 1, got.join(", "))
  assert.equal(s.sent().length, 1)
}))

test("the call goes away while the press is on its way: the press still arrives, once", using({}, async (s) => {
  s.ask()
  const q = s.waiting()[0].question
  const env = { ...s.env, FAKE_HERDR_DELAY_MS: "500", HC_SCOPE: "the-call" }
  const c = spawn(process.execPath, [BOARD, "panel", "press", "1", "Use the short format", "--question", q, "--press", "cut-off-press"], { cwd: s.base, env, stdio: "ignore" })
  const record = join(s.env.JOB_BOARD_HOME, "panel", "press-cut-off-press.json")
  while (!existsSync(record) || !readFileSync(record, "utf8")) await new Promise((done) => setTimeout(done, 10))
  c.kill("SIGKILL")
  for (let i = 0; i < 300 && s.card(1).column === "waiting"; i++) await new Promise((done) => setTimeout(done, 20))
  assert.equal(s.panel(["press", "1", "Use the short format", "--question", q, "--press", "cut-off-press"]).status, "sent")
  assert.equal(s.sent().length, 1)
}))

test("an old view sends nothing: a new question, the same words asked again, other buttons, a card that moved on", using({}, (s) => {
  s.ask()
  const old = s.waiting()[0].question
  const press = (label, id) => s.panel(["press", "1", label, "--question", old, "--press", id]).status
  s.board("now", "1", "the import needs the same choice")
  s.board("edit", "1", "--ask", "Which format should the export and the import use?")
  assert.equal(press("Use the short format", "old-view-1"), "changed")
  s.board("move", "1", "doing")
  assert.equal(press("Use the short format", "old-view-2"), "gone")
  s.board("move", "1", "waiting", "--ask", "Which format should the export use?", "--option", "Use the short format", "--option", "Use the full format", "--suggest", "Use the short format")
  assert.equal(press("Use the short format", "old-view-3"), "changed")
  assert.equal(s.press(1, "Send it to everyone").status, "changed", "only the card's own buttons, never other text")
  assert.equal(s.sent().length, 0)
  assert.equal(s.card(1).column, "waiting")
}))

test("a button that merges asks for a second click, on the board's side too", using({}, (s) => {
  s.board("add", "waiting", "Merge the faster search page", "--desc", "Checked.", "--ask", "Merge it now?", "--option", "Merge the search page", "--option", "Hold the merge", "--suggest", "Merge the search page")
  const [card] = s.waiting()
  assert.match(card.buttons[0].confirm, /Merge the faster search page/)
  assert.equal(card.buttons[1].confirm, undefined)
  assert.equal(s.press(1, "Merge the search page").status, "confirm")
  assert.equal(s.sent().length, 0)
  assert.equal(s.press(1, "Merge the search page", ["--confirmed"]).status, "sent")
  assert.equal(s.sent().length, 1)
}))

test("which buttons ask twice", () => {
  const twice = (label, action) => Boolean(runsWhat({ label, ...(action ? { action: { stage: action } } : {}) }))
  for (const label of ["Merge the login page", "Deploy the new pages", "Release it to everyone", "Publish the guide", "Yes, install the update"]) assert.equal(twice(label), true, label)
  for (const label of ["Hold the merge", "Don't deploy it", "Review before the merge", "Use the short format", "Read the release notes", "Notify the shops"]) assert.equal(twice(label), false, label)
  assert.equal(twice("Go ahead with it", "merge+install"), true)
  assert.equal(confirmText({ label: "Go ahead", action: { stage: "merge+install+verify" } }, "Faster search"), "This runs the merge, install and verify for “Faster search”.")
})

test("a second press the terminal board asks for is asked for here, and goes through once the user saw it", using({ agents: [{ ...COORD, name: "elsewhere", workspace_id: "w3", pane_id: "w3:p1" }] }, async (s) => {
  s.ask()
  // The card's own coordinator is gone; one of another project runs.
  const raw = JSON.parse(readFileSync(s.file, "utf8"))
  raw.projects.work = { tag: "work" }
  raw.coordinators = { "w3:p1": { project: "work", seen: new Date().toISOString() } }
  writeFileSync(s.file, JSON.stringify(raw))
  const first = s.press(1, "Use the short format")
  assert.equal(first.status, "ask", first.text)
  assert.match(first.text, /press Use the short format again to send it to the newest live coordinator/)
  assert.equal(s.sent().length, 0)
  assert.equal(s.press(1, "Use the short format", ["--again", "something else"]).status, "ask", "only the note that was shown counts")
  assert.equal(s.press(1, "Use the short format", ["--again", first.text]).status, "sent")
  assert.equal(s.sent().length, 1)
}))

test("a button with an action starts its run, once, and only after the second click", using({}, async (s) => {
  s.board("add", "waiting", "Merge the faster search page", "--desc", "Checked.", "--ask", "Merge it now?", "--option", "Merge the search page", "--option", "Hold the merge", "--suggest", "Merge the search page", "--action", "Merge the search page=merge")
  const started = []
  const asked = { id: 1, label: "Merge the search page", question: questionSig(s.card(1)) }
  const deps = { runner: (...a) => started.push(a) }
  assert.equal((await carryOut(s.file, asked, s.env, deps)).status, "confirm")
  assert.equal(started.length, 0)
  assert.deepEqual(await carryOut(s.file, { ...asked, confirmed: true }, s.env, deps), { status: "sent", text: "started: merge" })
  assert.equal(started.length, 1)
  assert.equal(s.card(1).run.stage, "merge")
}))

test("a press is the user's: an agent's shell is refused, and nothing is sent", using({}, (s) => {
  s.ask()
  const q = s.waiting()[0].question
  for (const extra of [{ JOB_AGENT_ROLE: "worker" }, { CLAUDECODE: "1" }, { HERDR_PANE_ID: "w9:p1" }, { HC_TERMINAL_ID: "t5" }]) {
    const r = s.raw(["press", "1", "Use the short format", "--question", q, "--press", "from-an-agent"], extra)
    assert.equal(r.status, 2, JSON.stringify(extra))
    assert.ok(pressRefusal({ ...s.env, ...extra }))
  }
  assert.equal(pressRefusal(s.env), "")
  assert.equal(s.sent().length, 0)
  // Reading is anyone's.
  assert.equal(s.raw(["snapshot"], { JOB_AGENT_ROLE: "worker" }).status, 0)
}))

test("the Queue: a To do card goes in and comes back; one that is elsewhere says so", using({}, (s) => {
  s.board("add", "todo", "Tidy the settings page", "--desc", "Group the switches.")
  assert.equal(s.panel(["queue", "1", "--to", "queue"]).status, "ok")
  assert.equal(s.card(1).column, "queue")
  assert.equal(s.panel(["queue", "1", "--to", "queue"]).status, "gone")
  assert.equal(s.panel(["queue", "1", "--to", "todo"]).status, "ok")
  assert.equal(s.card(1).column, "todo")
  assert.equal(s.raw(["queue", "1", "--to", "done"]).status, 2)
}))

test("one card in full: its text as plain blocks, links apart, its result, no terminal keys; a card that left says so", using({}, (s) => {
  s.ask()
  s.board("edit", "1", "--desc", "Both <b>open</b> in a spreadsheet.\n\nWhat differs:\n- the short one has 4 columns\n- the full one has 20, see https://example.com/columns")
  s.board("result", "1", "Asked   Shops\nshort   41")
  const d = s.panel(["card", "1"])
  assert.equal(d.column, "waiting")
  assert.equal(d.blocks[0].k, "title")
  const words = [...d.blocks, ...d.more].map((b) => (b.runs ?? []).map((r) => r.t).join("")).join("\n")
  assert.match(words, /Both <b>open<\/b> in a spreadsheet\./, "as written: the panel draws it as text")
  assert.equal(d.blocks.filter((b) => b.k === "item").length, 2)
  assert.equal(d.blocks.filter((b) => b.k === "buttons").length, 1)
  assert.deepEqual(d.blocks.flatMap((b) => b.runs ?? []).filter((r) => r.link).map((r) => r.link), ["https://example.com/columns"])
  assert.equal(d.result, "Asked   Shops\nshort   41")
  assert.equal(d.links[0].url, "https://example.com/columns")
  assert.match(d.text, /^#1 Choose the export format/)
  assert.doesNotMatch(words, /\(u\)|\(s\)|press t/)
  s.board("add", "todo", "Tidy the settings page", "--desc", "Group the switches.")
  const todo = s.panel(["card", "2"])
  assert.equal(todo.blocks.filter((b) => b.k === "queue").length, 1)
  assert.doesNotMatch(JSON.stringify(todo.blocks), /Queue and start/)
  assert.deepEqual(s.panel(["card", "99"]), { protocol: PANEL.protocol, gone: true })
}))

test("text that looks like a secret isn't handed to the panel", using({}, (s) => {
  s.board("add", "todo", "Tidy the settings page", "--desc", "Group the switches.")
  const raw = JSON.parse(readFileSync(s.file, "utf8"))
  const secret = `ghp_${"a1B2".repeat(9)}`
  raw.items[0].desc = `the token is ${secret}`
  writeFileSync(s.file, JSON.stringify(raw))
  assert.doesNotMatch(s.raw(["snapshot"]).stdout + s.raw(["card", "1"]).stdout, new RegExp(secret))
}))

test("which Herdr: the coordinator's session note says it; only a program and sockets that exist are taken", using({}, (s) => {
  s.ask()
  assert.deepEqual(herdrOf({ HERDR_BIN_PATH: "/opt/herdr", HERDR_SOCKET_PATH: "sock", PATH: "/bin" }), { HERDR_BIN_PATH: "/opt/herdr" })
  assert.equal(herdrOf({ PATH: "/bin" }), null)
  const { HERDR_BIN_PATH: _b, ...env } = { ...s.env, HERDR_PANE_ID: "w9:p9" }
  assert.equal(panelEnv(s.file, env).HERDR_BIN_PATH, undefined)
  assert.equal(panelEnv(s.file, env).HERDR_PANE_ID, undefined, "the panel is in no pane")
  const note = (herdr) => noteCoordinatorSession(s.file, { socket: "/tmp/none.sock", pane: "w9:p1", sessionId: "one", workspace: "w9", herdr })
  note({ HERDR_BIN_PATH: FAKE_HERDR, HERDR_SOCKET_PATH: join(s.base, "missing.sock") })
  const got = panelEnv(s.file, env)
  assert.equal(coordinatorNotes(s.file).length, 1)
  assert.deepEqual([got.HERDR_BIN_PATH, got.HERDR_SOCKET_PATH, got.HERDR_ENV], [FAKE_HERDR, undefined, "1"])
  // The note wins over what herdr-core happened to be started from, whole: no mixed sockets.
  const other = panelEnv(s.file, { ...env, HERDR_BIN_PATH: "/usr/bin/true", HERDR_SOCKET_PATH: "/tmp" })
  assert.deepEqual([other.HERDR_BIN_PATH, other.HERDR_SOCKET_PATH], [FAKE_HERDR, undefined])
}))

test("a run outlives the call that started it: herdr-core's mark is taken off", () => {
  assert.deepEqual(outliving({ HC_SCOPE: "x", PATH: "/bin" }), { PATH: "/bin" })
})

test("the files of old presses go; the contract names the panel; bad arguments are refused", using({}, (s) => {
  s.ask()
  const dir = join(s.env.JOB_BOARD_HOME, "panel")
  mkdirSync(dir, { recursive: true })
  const old = join(dir, "press-long-ago-1.json")
  writeFileSync(old, "{}")
  utimesSync(old, new Date(Date.now() - 2 * 86400_000), new Date(Date.now() - 2 * 86400_000))
  s.press(1, "Use the short format")
  assert.equal(readdirSync(dir).includes("press-long-ago-1.json"), false)
  assert.deepEqual(contract(s.env).panel, PANEL)
  for (const args of [["nope"], ["card", "x"], ["press", "1", "Use the short format"], ["snapshot", "--to", "queue"], ["press", "1", "x", "--question", "q", "--press", "../../etc"]]) assert.equal(s.raw(args).status, 2, args.join(" "))
}))
