// The board for the Herdr App's panel (app/job-board): `board.mjs panel …`, all of it JSON.
//
//   panel snapshot [--since S] [--wait SEC]   the board as the panel draws it. With --since (the
//                          `sig` of the last one) it waits, up to SEC seconds, until something on
//                          it changes: one call every 10 s on a quiet board instead of a poll
//   panel card <id>        one card in full: the terminal board's details, as text blocks
//   panel press <id> <label> --question Q --press P [--again TEXT]… [--confirmed]
//                          a button press, by the same path as one on the terminal board
//                          (createAnswerer), with the same record
//   panel queue <id> --to queue|todo          what u does in the terminal board's details
//
// The panel runs on the user's computer; the App runs these here, on the board's machine, outside
// any terminal and any Herdr pane. So every rule stays in board.mjs, and the panel only draws.
//
// Four things a panel needs that a pane doesn't:
// - Its view can be seconds old. A press names the question it answers (--question); a card with
//   a new question since sends nothing.
// - The line can drop while a press is on its way. The press runs in a process of its own that the
//   dropped call doesn't end, once per --press id: asking again with the same id gives its result.
// - Two computers can press at once: a card takes one press at a time (a claim file).
// - It isn't in a pane, so it doesn't know which Herdr the coordinator runs in. The coordinator's
//   session note says (`herdr`, written by its SessionStart hook).
//
// A press is the user's: an agent's shell (a job, a coordinator, any Claude session) is refused.
// Like the job guard this is a guardrail, not a security boundary.

import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, watch, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import {
  archivedSubs,
  asksOf,
  buildView,
  cardText,
  checkWrite,
  clean,
  cleanResult,
  coordinatorNotes,
  copyLinks,
  createAnswerer,
  descPreview,
  detailLines,
  forText,
  hideSecret,
  importNotice,
  listAgentsAsync,
  listTabsAsync,
  manyProjects,
  nestView,
  notRunLine,
  nowText,
  optionsOf,
  outliving,
  PANEL,
  questionOf,
  queueCard,
  queueTarget,
  readBoard,
  readStops,
  repostDue,
  roleOf,
  roundsLine,
  routeAnswer,
  routeNote,
  routeNotes,
  sandboxed,
  shortTime,
  shownOptions,
  sideDir,
  statusText,
  UNREVIEWED_TEXT,
  UNVERIFIED_ROW_TEXT,
  VERSION,
} from "./board.mjs"

export const MAX_WAIT_S = 60
// How often a waiting snapshot looks at what no file change tells: the agents' states, the clock.
const LOOK_MS = 4000
// A burst of writes (a job start is several) is one answer.
const SETTLE_MS = 120
const CLAIM_STALE_MS = 60_000
const PRESS_WAIT_MS = 25_000
const PRESS_KEEP_MS = 24 * 3600_000
// The list shows this much of a question; the card opened shows all of it.
const ASK_MAX = 600
const PRESS_ID = /^[A-Za-z0-9-]{8,64}$/

const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 20)
const cut = (text, max) => {
  const chars = [...String(text)]
  return chars.length > max ? `${chars.slice(0, max - 1).join("").trimEnd()}…` : String(text)
}

/**
 * The environment for Herdr calls: which Herdr the coordinator runs in. The board's own calls need
 * HERDR_ENV=1; the program and sockets come from the newest live coordinator's note, else from this
 * process (which has those of whatever herdr-core was started from), else the `herdr` on the path.
 * No pane of our own: a press must never count as "to this pane itself".
 */
export function panelEnv(file, env = process.env) {
  const out = { ...env, HERDR_ENV: "1" }
  for (const key of ["HERDR_PANE_ID", "HERDR_TAB_ID", "HERDR_WORKSPACE_ID", "HERDR_PLUGIN_ID", "HERDR_PLUGIN_ROOT"]) delete out[key]
  let notes = []
  try {
    notes = coordinatorNotes(file)
  } catch {}
  const herdr = notes.sort((a, b) => String(b.at).localeCompare(String(a.at)))[0]?.herdr
  if (typeof herdr?.HERDR_BIN_PATH !== "string" || !existsSync(herdr.HERDR_BIN_PATH)) return out
  // All of one Herdr: never the note's program with this process's socket.
  for (const key of ["HERDR_BIN_PATH", "HERDR_SOCKET_PATH", "HC_TERMINAL_SOCKET"]) {
    delete out[key]
    if (typeof herdr[key] === "string" && existsSync(herdr[key])) out[key] = herdr[key]
  }
  return out
}

// --- the second click ---------------------------------------------------------------------------

// A label that merges, deploys or releases without an action of its own (the coordinator does the
// work): asked twice as well. One that begins by holding back or looking isn't.
const RUNS = /\b(?:merge|deploy|release(?!\s+notes?\b)|publish|install|ship|roll\s?-?(?:out|back)|go\s+live)\b/i
const HOLDS = /^(?:no|not|don['’]?t|do not|hold|keep|wait|skip|stop|cancel|leave|review|look|show|check|read|test|later|ask|see|open|write|draft|plan|discuss|explain)\b/i

/** What pressing `option` sets going, in words ("merge and install"), "it" when only its label says so, "" when one click is enough. */
export function runsWhat(option) {
  if (option?.action) {
    const stages = option.action.stage.split("+")
    return stages.length > 1 ? `${stages.slice(0, -1).join(", ")} and ${stages.at(-1)}` : stages[0]
  }
  const label = clean(option?.label)
  return RUNS.test(label) && !HOLDS.test(label) ? "it" : ""
}

/** The line that asks for the second click, naming the thing. "" when one click is enough. */
export function confirmText(option, title) {
  const what = runsWhat(option)
  if (!what) return ""
  return what === "it" ? `This sets it going for “${clean(title)}”.` : `This runs the ${what} for “${clean(title)}”.`
}

/** The question a card asks now: what a press must name. `since` too: the same words asked again are a new question. */
export const questionSig = (item) => hash([questionOf(item), item?.since ?? ""])

// --- the board, as the panel draws it -------------------------------------------------------------

/**
 * The state shown on a card, as the terminal board's row picks it: { t, s, since? }, or null. A
 * Waiting or Doing card says on its "Now" line that it is out of date, so there the state stays
 * what the job does.
 */
function stateOf(entry, item, column) {
  if (entry.live === "blocked") return { t: "blocked", s: "blocked" }
  if (column === "done") return entry.proof?.ok === false ? { t: UNVERIFIED_ROW_TEXT, s: "warn" } : null
  if (entry.running) {
    const since = Date.parse(item?.running?.since || entry.run?.at || "")
    return { t: `${entry.running.label}${entry.running.stuck ? ", stuck?" : ""}`, s: entry.running.stuck ? "warn" : "working", ...(since ? { since } : {}) }
  }
  if (column === "doing" && entry.unreviewed) return { t: UNREVIEWED_TEXT.replace(" — ", ", "), s: "warn" }
  if (entry.stale && column !== "doing" && column !== "waiting") return { t: "status out of date", s: "warn" }
  if (column === "waiting" && entry.proof?.ok === false) return { t: UNVERIFIED_ROW_TEXT, s: "warn" }
  if (entry.flag) return { t: entry.flag, s: "warn" }
  if (column === "doing" && (entry.live || entry.reportStatus)) return { t: statusText(entry), s: { working: "working", done: "done" }[entry.live || "done"] || "idle" }
  if (entry.startMarked) return { t: "starts without asking", s: "idle" }
  return null
}

/** One card for the panel: only text, numbers and booleans; ages as times (the panel counts on). */
function cardOf(entry, column, ctx) {
  const state = stateOf(entry, ctx.items.get(entry.id), column)
  const out = { key: entry.id == null ? `agent:${entry.job}` : String(entry.id), id: entry.id ?? null, title: clean(entry.title) }
  if (ctx.tags && entry.project) out.tag = clean(ctx.state.projects?.[entry.project]?.tag || entry.project)
  if (entry.depth) out.depth = entry.depth
  if (entry.parentOf && !(entry.depth && entry.parentOf.id === entry.nest)) out.for = clean(forText(entry))
  const since = Date.parse(entry.since || entry.updated || "")
  if (column === "done") out.at = shortTime(entry.since, ctx.now)
  else if (entry.age != null && since) out.since = since
  if (state) out.state = state
  if (entry.job) out.job = clean(entry.job)
  if (entry.agentPane) out.pane = entry.agentPane
  if (queueTarget(entry)) out.queue = queueTarget(entry)
  if (column !== "waiting" && column !== "doing") return out
  const pre = descPreview(entry.desc)
  if (pre.text) out.desc = cut(pre.text, 240)
  const now = nowText(entry)
  if (now) out.now = { t: cut(now.text, 240), ...(entry.stale ? { stale: true } : {}) }
  if (roundsLine(entry)) out.rounds = roundsLine(entry)
  if (column === "waiting") Object.assign(out, questionParts(entry, ctx))
  return out
}

/** A Waiting card's question: its lines, its buttons (none on a blocked job's card), and where an answer goes. */
function questionParts(entry, ctx) {
  const item = ctx.items.get(entry.id)
  const out = {}
  const asks = asksOf(entry.ask).map(clean).filter(Boolean)
  if (entry.live === "blocked" && !asks.length) asks.push("Its job is waiting on an answer in its own tab.")
  if (asks.length) out.asks = asks.map((a) => cut(a, ASK_MAX))
  if (item?.column !== "waiting") return out
  if (entry.not_run) out.notRun = notRunLine(entry)
  const options = shownOptions(entry)
  if (options.length) {
    out.question = questionSig(item)
    out.buttons = options.map((o) => ({ label: o.label, ...(o.suggested ? { suggested: true } : {}), ...(runsWhat(o) ? { confirm: confirmText(o, item.title) } : {}) }))
    // Said only when it isn't the plain case (the card's own coordinator).
    const note = routeNote(ctx.state, entry, ctx.agents, "", ctx.notes)
    if (note && note.s !== "dim") out.route = note.t
  }
  // Where Other… goes: the coordinator's pane, with or without buttons.
  const route = routeAnswer(ctx.state, item, ctx.agents, { notes: ctx.notes })
  out.chat = route.error ? { error: route.error } : { pane: route.pane, to: route.to }
  return out
}

const COLUMNS = [["waiting", "Waiting on you"], ["doing", "Doing"], ["queue", "Queue"], ["todo", "To do"], ["done", "Done today"]]

/** The store read once: the view as the terminal board builds it, and what cardOf needs beside it. */
function readView(file, agents, now) {
  const state = readBoard(file)
  const view = nestView(buildView(state, agents, { now, stops: readStops(file), archived: archivedSubs(file) }))
  const ctx = { state, agents, now, notes: routeNotes(file), items: new Map(state.items.map((i) => [i.id, i])), tags: manyProjects(view) }
  return { state, view, ctx, listOf: (column) => (column === "done" ? view.doneToday : view[column]) || [] }
}

/** Everything the panel shows. `need` is what waits on the user; `noAgents`: Herdr gave no agent list. */
export function panelView(file, { agents = null, now = new Date() } = {}) {
  const { state, view, ctx, listOf } = readView(file, agents, now)
  const notice = importNotice(state)
  return {
    need: view.counts.need,
    ...(notice ? { notice: clean(notice) } : {}),
    ...(agents ? {} : { noAgents: true }),
    sections: COLUMNS.map(([id, title]) => ({ id, title, cards: listOf(id).map((e) => cardOf(e, id, ctx)) })),
  }
}

/**
 * `panel snapshot`: { protocol, revision, version, now, sig, view }, or without `view` when the
 * board is still the one marked `since` after `wait` seconds. While it waits it watches the
 * store's folder (every write replaces the file) and asks Herdr for the agents every few seconds,
 * as a board pane does.
 */
export async function snapshot(file, { since = "", wait = 0 } = {}, env = process.env) {
  const until = Date.now() + Math.min(MAX_WAIT_S, Math.max(0, wait)) * 1000
  const herdrEnv = panelEnv(file, env)
  let wake = () => {}
  let touched = false
  let watcher = null
  if (since && wait > 0)
    try {
      // Before the first look, and remembered between looks: no write is missed.
      watcher = watch(dirname(file), () => {
        touched = true
        wake()
      })
      watcher.on("error", () => {})
    } catch {}
  // A board pane posts unacked messages again after 10 minutes; so does the panel, in its place.
  const reposted = repostDue(file, { env: herdrEnv })
  try {
    let agents = await listAgentsAsync(herdrEnv)
    for (;;) {
      touched = false
      const view = panelView(file, { agents })
      const sig = hash(view)
      const left = until - Date.now()
      if (sig !== since || left <= 0) {
        await reposted
        return { ...PANEL, version: VERSION, now: Date.now(), sig, ...(sig !== since ? { view } : {}) }
      }
      if (!touched)
        await new Promise((done) => {
          const timer = setTimeout(done, Math.min(left, LOOK_MS))
          wake = () => (clearTimeout(timer), done())
        })
      wake = () => {}
      if (touched) await new Promise((done) => setTimeout(done, SETTLE_MS))
      else agents = await listAgentsAsync(herdrEnv)
    }
  } finally {
    watcher?.close()
  }
}

// --- one card in full -----------------------------------------------------------------------------

const TONES = { title: "title", head: "head", dim: "dim", unreviewed: "warn", note: "warn", old: "warn", blocked: "blocked", working: "working", finished: "done", gone: "dim" }
// What only the terminal board has, named in its own details: its keys, and its "Queue and start".
const KEYS = / \((?:press t|u|s|f|f or Enter)\)| · c copies it|press t for its tab| Queue and start: .*$/g

/**
 * detailLines (what the terminal board shows when a card is opened) as blocks: { k: "title" |
 * "head" | "text" | "item" | "gap" | "buttons" | "queue", s?: tone, runs: [{ t, s?, link? }] }.
 * Laid out without a width, so a paragraph is one line and the panel wraps it. The buttons
 * themselves are left out ("buttons" and "queue" mark their places), and so is the More… line:
 * what it shows is `more`.
 */
export function detailBlocks(entry, opts = {}) {
  const { lines } = detailLines({ ...entry, result: "" }, 1_000_000, { ...opts, more: true })
  const out = { blocks: [], more: [] }
  let list = out.blocks
  for (const line of lines) {
    if (line.some((s) => s.queue)) {
      if (list.at(-1)?.k !== "queue") list.push({ k: "queue" })
      continue
    }
    if (line.some((s) => s.more)) {
      list = out.more
      continue
    }
    if (line.some((s) => s.button)) {
      if (list.at(-1)?.k !== "buttons") list.push({ k: "buttons" })
      continue
    }
    const segs = line.map((s) => ({ ...s, t: s.t.replace(KEYS, "") })).filter((s) => s.t.trim())
    if (!segs.length) {
      if (list.length && list.at(-1).k !== "gap") list.push({ k: "gap" })
      continue
    }
    const item = segs.length > 1 && segs[0].t === "• "
    const parts = item ? segs.slice(1) : segs
    const same = parts.every((s) => (s.s || "") === (parts[0].s || ""))
    const tone = same ? TONES[parts[0].s] || "" : ""
    const kind = item ? "item" : tone === "title" || tone === "head" ? tone : "text"
    const runs = parts.map((s, i) => ({ t: i ? s.t : s.t.trimStart(), ...(s.link ? { link: s.link } : {}), ...(!same && TONES[s.s] ? { s: TONES[s.s] } : {}) }))
    list.push({ k: kind, ...(tone && kind !== tone ? { s: tone } : {}), runs })
  }
  for (const l of [out.blocks, out.more]) while (l.at(-1)?.k === "gap") l.pop()
  return out
}

/** `panel card <id>`: the card as the list has it, its details, result and links, and its text to copy. */
export async function cardDetails(file, id, env = process.env, now = new Date()) {
  const herdrEnv = panelEnv(file, env)
  const [agents, tabs] = await Promise.all([listAgentsAsync(herdrEnv), listTabsAsync(herdrEnv)])
  const { ctx, listOf } = readView(file, agents, now)
  for (const [column] of COLUMNS) {
    const entry = listOf(column).find((e) => e.id === id)
    if (!entry) continue
    const result = cleanResult(entry.result)
    return {
      protocol: PANEL.protocol,
      now: now.getTime(),
      column,
      card: cardOf(entry, column, ctx),
      ...detailBlocks(entry, { agents, tabs, now }),
      ...(result ? { result, resultAt: shortTime(entry.result_at, now) } : {}),
      links: copyLinks(entry),
      text: cardText(entry),
    }
  }
  return { protocol: PANEL.protocol, gone: true }
}

// --- a press ----------------------------------------------------------------------------------------

const pressDir = (file) => join(sideDir(file), "panel")

/** Why this shell may not press: it is a job's or an agent's. "" for the App's own call. */
export function pressRefusal(env = process.env) {
  const role = roleOf(env)
  if (role) return `a ${role} doesn't press the user's buttons`
  if (env.HERDR_PANE_ID || env.HC_TERMINAL_ID || env.CLAUDECODE || env.CLAUDE_CODE_SESSION_ID) return "a press is the user's, from the App's panel; to pass on an answer the user gave, use board.mjs answer"
  return ""
}

const readRecord = (path) => {
  try {
    return JSON.parse(readFileSync(path, "utf8"))
  } catch {
    return null
  }
}
function writeRecord(path, value) {
  const tmp = `${sandboxed(path)}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 })
  renameSync(tmp, path)
}
/** Create `path` for this caller only: false when it is there already. */
function claimed(path) {
  try {
    closeSync(openSync(sandboxed(path), "wx", 0o600))
    return true
  } catch (e) {
    if (e.code !== "EEXIST") throw e
    return false
  }
}

/** The files of presses go after a day. */
function sweepPresses(dir, now = Date.now()) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    try {
      if (/^press-.*\.json$/.test(name) && now - statSync(path).mtimeMs > PRESS_KEEP_MS) rmSync(sandboxed(path), { force: true })
    } catch {}
  }
}

/**
 * `panel press`: hands the press to a process of its own (press-run) and waits for its result.
 * Only the first call with a press id starts it, so a call repeated after a dropped line sends
 * nothing twice. Resolves to { status, text }: "sent"; "ask" (press again with --again TEXT);
 * "confirm" (press again with --confirmed); "changed" and "gone" (nothing sent); "busy"; "error";
 * "unknown" (no result yet).
 */
export async function press(file, { id, label, question, press: pressId, again = [], confirmed = false }, env = process.env, waitMs = PRESS_WAIT_MS) {
  checkWrite(file)
  const dir = pressDir(file)
  mkdirSync(sandboxed(dir), { recursive: true, mode: 0o700 })
  sweepPresses(dir)
  const path = join(dir, `press-${pressId}.json`)
  if (claimed(path)) {
    writeRecord(path, { id, label, question, again, confirmed, at: Date.now() })
    const board = join(dirname(fileURLToPath(import.meta.url)), "board.mjs")
    const child = spawn(process.execPath, [board, "panel", "press-run", pressId], { env: { ...outliving(env), JOB_BOARD_FILE: file }, cwd: dirname(file), detached: true, stdio: "ignore" })
    child.on("error", (e) => writeRecord(path, { result: { status: "error", text: `couldn't start the press: ${clean(e.message)}` } }))
    child.unref()
  }
  const until = Date.now() + waitMs
  while (Date.now() < until) {
    const result = readRecord(path)?.result
    if (result) return result
    await new Promise((done) => setTimeout(done, 40))
  }
  return { status: "unknown", text: "no answer from the press yet: look at the card before pressing again" }
}

/** `panel press-run <press id>`: the process that carries out the press written in its file. */
export async function pressRun(file, pressId, env = process.env) {
  const path = join(pressDir(file), `press-${pressId}.json`)
  const asked = readRecord(path)
  if (!asked || asked.result || !Number.isSafeInteger(asked.id)) return 1
  const claim = join(pressDir(file), `card-${asked.id}.claim`)
  try {
    if (Date.now() - statSync(claim).mtimeMs > CLAIM_STALE_MS) rmSync(sandboxed(claim), { force: true })
  } catch {}
  let result = { status: "busy", text: "another press on this card is on its way" }
  if (claimed(claim)) {
    try {
      result = await carryOut(file, asked, env)
    } catch (e) {
      result = { status: "error", text: `couldn't send: ${clean(e?.message || e)}` }
    } finally {
      rmSync(sandboxed(claim), { force: true })
    }
  }
  writeRecord(path, { ...asked, result })
  return 0
}

/** The press itself, through the terminal board's own answerer. `deps`: tests' stand-ins for its parts. */
export async function carryOut(file, { id, label, question, again = [], confirmed = false }, env = process.env, deps = {}) {
  const item = readBoard(file).items.find((i) => i.id === id)
  if (!item || item.column !== "waiting") return { status: "gone", text: "this card isn't waiting on you any more; nothing was sent" }
  if (questionSig(item) !== question) return { status: "changed", text: "the card has a new question since; nothing was sent" }
  const option = optionsOf(item).find((o) => o.label === label)
  if (!option) return { status: "changed", text: "the card has other buttons now; nothing was sent" }
  if (runsWhat(option) && !confirmed) return { status: "confirm", text: confirmText(option, item.title) }
  const herdrEnv = panelEnv(file, env)
  const agents = await listAgentsAsync(herdrEnv)
  const answers = createAnswerer({ file, env: herdrEnv, agents: () => agents, ...deps })
  const action = { type: "send", id, key: `#${id}`, label, asked: questionOf(item) }
  // The answerer asks for a second press in some cases (sent already; another project's
  // coordinator). `again` holds the notes the user has read and pressed again on: only those are
  // pressed through, each once; a new one goes back to the user.
  const seen = [...again]
  for (;;) {
    await answers.press(action)
    const note = answers.notes[action.key]
    if (note?.again && seen.includes(note.t)) {
      seen.splice(seen.indexOf(note.t), 1)
      continue
    }
    if (note?.again) return { status: "ask", text: note.t }
    if (note) return { status: note.s === "blocked" ? "error" : "sent", text: note.t }
    break
  }
  const after = readBoard(file).items.find((i) => i.id === id)
  if (after?.column === "waiting") return { status: "error", text: "the press didn't reach the card; nothing was sent" }
  return { status: "sent", text: option.action ? `started: ${runsWhat(option)}` : `sent: ${label}${after?.answered?.to ? ` to ${after.answered.to}` : ""}` }
}

// --- the command --------------------------------------------------------------------------------------

const TAKES = {
  snapshot: { args: 1, flags: ["since", "wait"] },
  card: { args: 2, flags: [] },
  press: { args: 3, flags: ["question", "press", "again", "confirmed"] },
  "press-run": { args: 2, flags: [] },
  queue: { args: 2, flags: ["to"] },
}

/** `board.mjs panel …`. Prints one line of JSON; resolves to the exit code. */
export async function panelCommand(file, rest, opts, { env, raw, err, usage }) {
  const [what, ref, label] = rest
  // To another computer: text that looks like a secret stays here (a card shouldn't hold one).
  const print = (value) => (raw(JSON.stringify(value, (key, v) => (key === "sig" || key === "question" ? v : hideSecret(v)))), 0)
  try {
    const takes = Object.hasOwn(TAKES, what ?? "") ? TAKES[what] : null
    if (!takes) throw usage("usage: board.mjs panel snapshot | card <id> | press <id> <label> | queue <id> --to queue|todo")
    for (const key of Object.keys(opts)) if (!takes.flags.includes(key)) throw usage(`panel ${what} does not take --${key}`)
    if (rest.length !== takes.args) throw usage(`panel ${what} takes ${takes.args - 1} argument${takes.args === 2 ? "" : "s"}`)
    if (what === "snapshot") {
      const wait = Number(opts.wait ?? 0)
      if (!Number.isFinite(wait) || wait < 0) throw usage("--wait takes seconds")
      return print(await snapshot(file, { since: opts.since || "", wait }, env))
    }
    if (what !== "press-run" && !/^[1-9]\d{0,8}$/.test(ref)) throw usage(`panel ${what} takes a card's number`)
    if (what === "card") return print(await cardDetails(file, Number(ref), env))
    const refused = pressRefusal(env)
    if (refused) throw usage(refused)
    if (what === "press-run") {
      if (!PRESS_ID.test(ref)) throw usage("not a press")
      return pressRun(file, ref, env)
    }
    if (what === "press") {
      if (!opts.question || !PRESS_ID.test(opts.press || "")) throw usage("panel press needs --question and --press")
      return print(await press(file, { id: Number(ref), label: clean(label), question: opts.question, press: opts.press, again: opts.again || [], confirmed: Boolean(opts.confirmed) }, env))
    }
    if (!["queue", "todo"].includes(opts.to)) throw usage("--to takes queue or todo")
    checkWrite(file)
    const text = queueCard(file, Number(ref), opts.to)
    return print(text ? { status: "ok", text } : { status: "gone", text: `the card isn't in ${opts.to === "queue" ? "To do" : "the Queue"} any more` })
  } catch (e) {
    err(`board: ${e.message}`)
    return e.usage ? 2 : 1
  }
}
