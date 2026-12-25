// Run: node --test (from the repo root)
// Checks that keep the user's view whole (0.16.0): `<command> --help` prints that command's
// usage; edit and move that change a card's question also say where it stands ("Now:" in the
// description, same call); a parent with no job or question of its own builds its status line
// from the cards under it, so it is never out of date; and the Stop hook's question check skips
// "Sources:" and "Memory read:" trailers, hears "waiting for your yes", and reads this turn's
// Telegram replies from the transcript.
import "./guard.mjs"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

import { COMMAND_FLAGS, buildView, commandHelp, detailLines, readBoard, render, shownColumn } from "../board.mjs"
import { asksNew, asksUser, blockReason, handle, questionOf, staleReminder, telegramReplies } from "../hooks/board-hook.mjs"

const ROOT = fileURLToPath(new URL("../", import.meta.url))
const BOARD = join(ROOT, "board.mjs")
const PANE = "w1:p1"

function setup() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "board-checks-")))
  spawnSync("git", ["-C", base, "init", "-q"])
  const state = join(base, ".git", "board-state")
  const home = join(base, ".git", "home")
  const env = (now) => ({ ...process.env, HERDR_ENV: "0", JOB_BOARD_FILE: "", JOB_BOARD_HOME: state, HOME: home, JOB_BOARD_NOW: now, TZ: "UTC", NO_COLOR: "1" })
  const run = (now, ...args) => spawnSync(process.execPath, [BOARD, ...args], { cwd: base, env: env(now), encoding: "utf8" })
  const ok = (now, ...args) => {
    const r = run(now, ...args)
    assert.equal(r.status, 0, `board ${args.join(" ")}: ${r.stderr}`)
    return r
  }
  const file = join(state, "board.json")
  const item = (id) => readBoard(file).items.find((i) => i.id === id)
  const hash = () => createHash("sha256").update(readFileSync(file)).digest("hex")
  const own = (...ids) => {
    const s = JSON.parse(readFileSync(file, "utf8"))
    for (const i of s.items) if (ids.includes(i.id)) i.origin = PANE
    writeFileSync(file, JSON.stringify(s))
  }
  return { base, state, file, run, ok, item, hash, own, done: () => rmSync(base, { recursive: true, force: true }) }
}

const T = "2026-11-02T10:00:00Z"

// --- per-command help ----------------------------------------------------------------------------

test("<command> --help prints that command's usage and flags, for every command; help <command> too", () => {
  const t = setup()
  try {
    for (const command of Object.keys(COMMAND_FLAGS)) {
      const r = t.run(T, command, "--help")
      assert.equal(r.status, 0, `${command} --help: ${r.stderr}`)
      assert.match(r.stdout, new RegExp(`^  ${command.replace(/[-]/g, "\\-")}\\b`, "m"), `${command} --help names it`)
      assert.match(r.stdout, new RegExp(`^${command.replace(/[-]/g, "\\-")} takes`, "m"))
    }
    const edit = t.run(T, "edit", "--help").stdout
    assert.match(edit, /^ {2}edit <ref> \[--title T\]/m)
    assert.match(edit, /--clear-options/)
    assert.match(edit, /line that starts "Now:"/, "the question rule is in edit's help")
    assert.match(edit, /never only in the chat/, "and the command-on-the-card rule")
    assert.doesNotMatch(edit, /^ {2}add </m, "no other command's lines")
    assert.equal(t.run(T, "help", "edit").stdout, edit)
    const move = t.run(T, "move", "--help").stdout
    assert.match(move, /^ {2}move <ref> <column>/m)
    assert.match(move, /line that starts "Now:"/, "the question rule is in move's help too")
    assert.match(move, /a command\s+the user must run goes on the card/)
    assert.doesNotMatch(move, /^ {2}edit </m)
    assert.equal(commandHelp("edit"), edit.trimEnd())
    // A command with several entries gets them all, and only its own: inbox, not inbox's neighbours.
    const inbox = t.run(T, "inbox", "--help").stdout
    for (const sub of ["wait", "ls", "ack", "get"]) assert.match(inbox, new RegExp(`^ {2}inbox ${sub}\\b`, "m"))
    assert.doesNotMatch(inbox, /^ {2}front\b/m)
    // project is not projects.
    assert.doesNotMatch(t.run(T, "project", "--help").stdout, /^ {2}projects\b/m)
    // Bare --help: the whole list, exit 0 (no command at all is still exit 2).
    const all = t.run(T, "--help")
    assert.equal(all.status, 0)
    assert.match(all.stdout, /^ {2}add <column>/m)
    assert.equal(t.run(T, "help", "--help").status, 0)
    assert.equal(t.run(T).status, 2)
    // An unknown command: exit 2, and nothing written.
    const bad = t.run(T, "nosuch", "--help")
    assert.equal(bad.status, 2)
    assert.match(bad.stderr, /unknown command nosuch/)
    // --help as a flag's value is that value, not a request for help.
    t.ok(T, "add", "todo", "Login page: fix the redirect", "--desc", "It loops.")
    t.ok(T, "edit", "1", "--desc", "--help")
    assert.equal(t.item(1).desc, "--help")
  } finally {
    t.done()
  }
})

// --- a new question says where it stands ---------------------------------------------------------

test("edit and move that change the question need a 'Now:' line in --desc, in the same call; nothing is written otherwise", () => {
  const t = setup()
  try {
    t.ok(T, "add", "todo", "Login page: fix the redirect", "--desc", "It loops after sign-in.")
    const before = t.hash()
    // edit --ask alone: refused, exit 2, the board as it was.
    let r = t.run(T, "edit", "1", "--ask", "Fix it before the release?")
    assert.equal(r.status, 2)
    assert.match(r.stderr, /card 1: a new question needs its explanation in the same call, so nothing was written/)
    assert.match(r.stderr, /line that starts "Now:"/)
    assert.match(r.stderr, /A command the user must run \(a line starting "! ", or a code line\) goes on the card too/)
    assert.equal(t.hash(), before)
    // A description without a "Now:" line, or with "Now:" only mid-line: refused too.
    assert.equal(t.run(T, "edit", "1", "--ask", "Fix it before the release?", "--desc", "It loops after sign-in.").status, 2)
    assert.equal(t.run(T, "edit", "1", "--ask", "Fix it before the release?", "--desc", "It loops. Now: ready.").status, 2)
    // --allow-wording is for the word check, not this one.
    assert.equal(t.run(T, "edit", "1", "--ask", "Fix it before the release?", "--allow-wording").status, 2)
    assert.equal(t.hash(), before)

    // With the line: written. Markdown around "Now:" is fine. The line is the card's status
    // line, out of the description (0.17.0).
    t.ok(T, "edit", "1", "--ask", "Fix it before the release?", "--desc", "It loops after sign-in.\n**Now:** the fix is ready; yes ships it with the release.")
    assert.equal(t.item(1).ask, "Fix it before the release?")
    assert.equal(t.item(1).desc, "It loops after sign-in.")
    assert.equal(t.item(1).now.text, "the fix is ready; yes ships it with the release.")
    // A literal \n (a shell's one-line --desc) is a line break there too.
    t.ok(T, "edit", "1", "--ask", "Ship the fix today?", "--desc", "It loops after sign-in.\\nNow: the fix is ready.")
    assert.equal(t.item(1).desc, "It loops after sign-in.")
    assert.equal(t.item(1).now.text, "the fix is ready.")
    t.ok(T, "edit", "1", "--ask", "Fix it before the release?", "--desc", "It loops after sign-in.\nNow: the fix is ready; yes ships it with the release.")
    // The same question again, or clearing it, asks nothing new.
    t.ok(T, "edit", "1", "--ask", "Fix it before the release?")
    t.ok(T, "edit", "1", "--title", "Login page: fix the redirect first")
    t.ok(T, "edit", "1", "--ask", "")
    assert.equal(t.item(1).ask, "")

    // move … waiting --ask: the same rule, before the word check.
    t.ok(T, "add", "todo", "Docs: tidy the old pages", "--desc", "Old pages.")
    const moved = t.hash()
    r = t.run(T, "move", "2", "waiting", "--ask", "Tidy the docs now?")
    assert.equal(r.status, 2)
    assert.match(r.stderr, /card 2: a new question needs its explanation/)
    assert.equal(t.hash(), moved)
    assert.equal(t.item(2).column, "todo")
    // With the line it reaches the word check (no buttons: refused there, for its own reason).
    r = t.run(T, "move", "2", "waiting", "--ask", "Tidy the docs now?", "--desc", "Old pages.\nNow: nothing started; yes starts a job.")
    assert.equal(r.status, 2)
    assert.match(r.stderr, /no answer buttons/)
    assert.doesNotMatch(r.stderr, /needs its explanation/)
    // A move with no new question is untouched by it.
    t.ok(T, "move", "2", "doing")
  } finally {
    t.done()
  }
})

// --- a parent's status line built from its cards ------------------------------------------------

/** 1 Release (no job) ← 2 check (job), 3 fix (job), 4 docs; 5 apart. */
function family(t) {
  t.ok(T, "add", "doing", "Login fix: release", "--desc", "Ship the login fix.")
  t.ok(T, "add", "doing", "Login fix: check", "--parent", "1", "--job", "login-check", "--desc", "A fresh check.")
  t.ok(T, "add", "doing", "Login fix: fix the redirect", "--parent", "1", "--job", "login-redirect", "--desc", "The loop.")
  t.ok(T, "add", "todo", "Login fix docs: write", "--parent", "1", "--desc", "The help page.")
  t.ok(T, "add", "todo", "Export to CSV", "--desc", "Another thing.")
}

test("a parent shows where its most urgent open part is: Waiting, Doing, To do, or Done with only follow-ups left; its stored column stays", () => {
  const t = setup()
  try {
    family(t)
    const now = new Date("2026-11-02T10:05:00Z")
    let state = readBoard(t.file)
    // Two parts in Doing: the parent shows in Doing.
    assert.equal(shownColumn(state, t.item(1)), "doing")
    // A part's job blocked on a question: that part asks the user, so the parent shows in Waiting
    // too, drawn over it; "need you" counts the one question, not the parent.
    const agents = [{ name: "login-check", agent_status: "working", workspace_id: "", pane_id: "w1:p2" }, { name: "login-redirect", agent_status: "blocked", workspace_id: "", pane_id: "w1:p3" }]
    let view = buildView(state, agents, { now })
    assert.deepEqual(view.waiting.map((e) => e.id).sort(), [1, 3])
    assert.equal(view.counts.need, 1)
    assert.equal(view.waiting.find((e) => e.id === 1).shown, "waiting")
    const details = detailLines(view.waiting.find((e) => e.id === 1), 100, { now }).lines.map((l) => l.map((s) => s.t ?? "").join("")).join("\n")
    assert.match(details, /Shows in Waiting on you: #3 asks you \(its own column: Doing\)/)
    // Both parts done, the docs part left: real work waits, so To do.
    t.ok("2026-11-02T10:02:00Z", "done", "2")
    t.ok("2026-11-02T10:02:00Z", "done", "3")
    state = readBoard(t.file)
    assert.equal(shownColumn(state, t.item(1)), "todo")
    view = buildView(state, null, { now })
    assert.deepEqual(view.todo.map((e) => e.id).sort(), [1, 4, 5])
    // Only a follow-up left: the parent is Done (today, so in Done), its follow-up a plain To do
    // card that says whose it was.
    t.ok("2026-11-02T10:03:00Z", "edit", "4", "--title", "Follow-up: write the login help page")
    state = readBoard(t.file)
    assert.equal(shownColumn(state, t.item(1)), "done")
    view = buildView(state, null, { now })
    assert.ok(view.doneToday.some((e) => e.id === 1))
    assert.deepEqual(view.todo.map((e) => e.id).sort(), [4, 5])
    assert.match(render(view, { width: 100, height: 30, color: false, now, scroll: { todoOpen: true } }), /for #1 Login fix \(done\)/)
    // Worked out, never written: the card is still stored in Doing, and json says where it shows.
    assert.equal(t.item(1).column, "doing")
    const json = JSON.parse(t.ok("2026-11-02T10:04:00Z", "json", "--project", "all").stdout)
    assert.equal(json.items.find((i) => i.id === 1).shown_column, "done")
    assert.equal(json.items.find((i) => i.id === 1).column, "doing")
    // --follow-up marks a card so whatever its title.
    t.ok("2026-11-02T10:04:00Z", "edit", "4", "--title", "Login help page: write", "--follow-up")
    assert.equal(t.item(4).follow_up, true)
    assert.equal(shownColumn(readBoard(t.file), t.item(1)), "done")
  } finally {
    t.done()
  }
})

test("a card with no parts shows in its stored column; a Done card shows To do while real work is left under it, Done once only follow-ups are", () => {
  const items = [
    { id: 1, title: "A: plan", column: "doing" },
    { id: 2, title: "B: release", column: "done", since: T },
    { id: 3, title: "B part: later", column: "todo", parent: 2 },
    { id: 4, title: "C: build", column: "done", since: T },
    { id: 5, title: "C check: answer", column: "waiting", parent: 4, ask: "Merge?" },
    { id: 6, title: "D: not started", column: "todo" },
    { id: 7, title: "D part: build", column: "doing", parent: 6 },
  ]
  const state = { items }
  assert.equal(shownColumn(state, items[0]), "doing")
  // The agreed rule: To do while real work is left, whatever its job reported.
  assert.equal(shownColumn(state, items[1]), "todo")
  items[2].follow_up = true
  assert.equal(shownColumn(state, items[1]), "done")
  items[2].follow_up = false
  items[2].column = "done"
  assert.equal(shownColumn(state, items[1]), "done")
  // A Done card with a part that asks shows in Waiting until it is answered.
  assert.equal(shownColumn(state, items[3]), "waiting")
  assert.equal(shownColumn(state, items[5]), "doing")
})

test("Stop no longer blocks on an out-of-date status line; the turn reminder still lists it", () => {
  const t = setup()
  try {
    family(t)
    t.ok("2026-11-02T10:01:00Z", "now", "2", "the check is running")
    t.own(1, 2, 3, 4)
    const env = { HERDR_ENV: "1", HERDR_PANE_ID: PANE, JOB_BOARD_HOME: t.state, HOME: join(t.base, ".git", "home") }
    const prompt = { hook_event_name: "UserPromptSubmit", session_id: "s1", cwd: t.base, prompt: "hi" }
    const stop = { hook_event_name: "Stop", session_id: "s1", cwd: t.base, stop_hook_active: false, last_assistant_message: "Done. Tests pass." }
    handle(prompt, env)
    t.ok("2026-11-02T10:02:00Z", "done", "4")
    assert.match(staleReminder(readBoard(t.file)), /#1 "Login fix: release"/)
    assert.equal(handle(stop, env).stdout, "")
  } finally {
    t.done()
  }
})

// --- the question check: trailers, "waiting for your yes", Telegram -------------------------------

// The 1 Nov reply that slipped through: the question went out on Telegram, the chat ended with
// "I'm waiting for your yes", then a Sources list and the Memory line.
const NOV_1 =
  "The bug is a local privilege escalation in the kernel's networking code. Several security sites describe it; the fixed versions differ by branch.\n\n" +
  "I offered to open a read-only job to check our exposure, and I'm waiting for your yes.\n\n" +
  "Sources:\n- [Kernel advisory](https://example.com/advisory)\n- [Distro tracker](https://example.com/tracker)\n\n" +
  "Memory read: SessionStart digest; memory not updated."

test("asksUser: trailing Sources and Memory read paragraphs are skipped; 'waiting for your yes / OK / pick' asks", () => {
  assert.equal(asksUser(NOV_1), true)
  const yes = [
    "Built.\n\nShip the fix now?\n\nSources:\n\n- [a](https://a.test)\n- [b](https://b.test)\n\nMemory read: digest.",
    "Built.\n\nWant me to merge it.\n\n**Sources:**\n- https://a.test\n\n**Memory read:** digest; not updated.",
    "Built.\n\nMerge it?\n\n## Sources\n\n1. https://a.test",
    "Ready. Waiting for your OK to deploy.",
    "Three ways to go, listed on the card. I'll wait for your pick.",
    "The draft is up. Your yes is still pending.",
  ]
  const no = [
    "Deployed and verified.\n\nSources:\n- [Why does it fail?](https://a.test)\n\nMemory read: digest.",
    "Done. The job is waiting for its tests.",
    "Merged. I waited for your OK earlier and got it.",
    "Sources: the kernel's own record.\n\nMemory read: digest.",
  ]
  for (const text of yes) assert.equal(asksUser(text), true, text)
  for (const text of no) assert.equal(asksUser(text), false, text)
  // A worker's "[job waiting]" line quotes the question, not the Memory line.
  assert.equal(questionOf("Built.\n\nShip the fix now?\n\nMemory read: digest; not updated."), "Ship the fix now?")
})

const line = (o) => JSON.stringify(o)
const user = (text) => line({ type: "user", message: { role: "user", content: text } })
const toolResult = () => line({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "sent" }] } })
const assistant = (...content) => line({ type: "assistant", message: { role: "assistant", content } })
const telegram = (text) => ({ type: "tool_use", id: "t1", name: "mcp__plugin_telegram_telegram__reply", input: { chat_id: "1", text } })

test("telegramReplies: this turn's Telegram reply texts, after the transcript's last prompt", () => {
  const t = setup()
  try {
    const path = join(t.base, "transcript.jsonl")
    const last = assistant(telegram("Want me to put a check of our exposure on the board as a read-only job?"))
    writeFileSync(
      path,
      [
        user("first question"),
        assistant(telegram("An old turn: want me to deploy it?")),
        toolResult(),
        user('<channel source="telegram">What is it?</channel>'),
        assistant({ type: "text", text: "Looking." }, { type: "tool_use", id: "t0", name: "WebSearch", input: { query: "x" } }),
        toolResult(),
        line({ type: "user", isMeta: true, message: { role: "user", content: "a meta line" } }),
        assistant(telegram("It is a kernel bug.")),
        toolResult(),
        last,
        "not json",
        "",
      ].join("\n"),
    )
    assert.deepEqual(telegramReplies(path), ["It is a kernel bug.", "Want me to put a check of our exposure on the board as a read-only job?"])
    // Only the file's end is read: the line cut in the middle (a tool result here) is skipped, not misread.
    assert.deepEqual(telegramReplies(path, { maxBytes: Buffer.byteLength(`${last}\nnot json\n`) + 10 }), ["Want me to put a check of our exposure on the board as a read-only job?"])
    assert.deepEqual(telegramReplies(join(t.base, "missing.jsonl")), [])
    assert.deepEqual(telegramReplies(undefined), [])
  } finally {
    t.done()
  }
})

test("Stop: a question sent on Telegram this turn needs a Waiting card too; an older turn's doesn't count", () => {
  const t = setup()
  try {
    t.ok(T, "add", "todo", "Kernel bug: check our exposure", "--desc", "A local privilege escalation.")
    const env = { HERDR_ENV: "1", HERDR_PANE_ID: PANE, JOB_BOARD_HOME: t.state, HOME: join(t.base, ".git", "home") }
    const path = join(t.base, "transcript.jsonl")
    const prompt = { hook_event_name: "UserPromptSubmit", session_id: "s1", cwd: t.base, prompt: "hi" }
    const stop = { hook_event_name: "Stop", session_id: "s1", cwd: t.base, stop_hook_active: false, transcript_path: path, last_assistant_message: "Answered on Telegram. Done." }

    // The chat reply asks nothing; the Telegram reply this turn does: blocked, once, saying where.
    writeFileSync(path, [user("<channel>What is it?</channel>"), assistant(telegram("Want me to put a check of our exposure on the board as a read-only job?")), toolResult()].join("\n"))
    handle(prompt, env)
    const first = JSON.parse(handle(stop, env).stdout)
    assert.equal(first.decision, "block")
    assert.equal(first.reason, blockReason(undefined, { telegram: true }))
    assert.match(first.reason, /^You asked the user something \(on Telegram\), but no Waiting card/)
    assert.equal(handle(stop, env).stdout, "", "once a turn")

    // A new turn: the question was in the turn before; this turn's Telegram reply asks nothing.
    writeFileSync(path, [user("<channel>What is it?</channel>"), assistant(telegram("Want me to check it?")), toolResult(), user("thanks"), assistant(telegram("You're welcome."))].join("\n"))
    handle(prompt, env)
    assert.equal(handle(stop, env).stdout, "")
    // No transcript, or an unreadable one: no block.
    handle(prompt, env)
    assert.equal(handle({ ...stop, transcript_path: join(t.base, "missing.jsonl") }, env).stdout, "")

    // The question asked on Telegram, with the Waiting card made this turn: passes.
    writeFileSync(path, [user("<channel>What is it?</channel>"), assistant(telegram("Want me to check our exposure?"))].join("\n"))
    handle(prompt, env)
    t.ok(T, "add", "waiting", "Kernel bug: check our exposure", "--desc", "A local privilege escalation.\nNow: nothing checked yet.")
    assert.equal(handle(stop, env).stdout, "")
  } finally {
    t.done()
  }
})

// --- only a new question stops the reply (0.20.0) ----------------------------------------------

// As Claude Code stores them: a message from outside is meta too, with its origin or prompt source.
const from = (kind, text) => line({ type: "user", isMeta: true, promptSource: "system", origin: { kind }, message: { role: "user", content: text } })
const scheduled = (text) => line({ type: "user", isMeta: true, promptSource: "system", message: { role: "user", content: text } })
const added = (content, extra = {}) => line({ type: "user", isMeta: true, ...extra, message: { role: "user", content } })

test("telegramReplies: a Telegram, job, board or scheduled message starts a turn; a hook's or a skill's text doesn't", () => {
  const t = setup()
  try {
    const path = join(t.base, "transcript.jsonl")
    const old = [user("hi"), assistant(telegram("Want me to rebuild the toy index?")), toolResult()]
    const starts = {
      telegram: from("channel", '<channel source="plugin:telegram:telegram">Is the toy red?</channel>'),
      job: from("peer", "Another Claude session sent a message:\n[job finished] toy-export — done"),
      board: from("peer", "Another Claude session sent a message:\n[board answer] card 3 (toy): Start it"),
      schedule: scheduled("Weekly toy check: start it"),
    }
    for (const [name, start] of Object.entries(starts)) {
      writeFileSync(path, [...old, start, assistant(telegram("Yes, it is red.")), toolResult()].join("\n"))
      assert.deepEqual(telegramReplies(path), ["Yes, it is red."], name)
    }
    // Added to a running turn: the question before it is still this turn's.
    const during = {
      "this hook": added("Stop hook feedback:\nYou asked the user something, but no Waiting card was added", { hookFeedback: { event: "Stop" } }),
      "another hook": added("Stop hook feedback:\nThe reply is too long."),
      skill: added([{ type: "text", text: "Base directory for this skill: /toy" }], { sourceToolUseID: "t1" }),
      image: added([{ type: "text", text: "[Image: source: /toy/a.png]" }]),
    }
    for (const [name, entry] of Object.entries(during)) {
      writeFileSync(path, [starts.telegram, assistant(telegram("Want me to rebuild the toy index?")), toolResult(), entry, assistant({ type: "text", text: "Done." })].join("\n"))
      assert.deepEqual(telegramReplies(path), ["Want me to rebuild the toy index?"], name)
    }
  } finally {
    t.done()
  }
})

const waiting = (id, title, ask, ...labels) => ({ id, column: "waiting", title, ask, options: labels.map((label) => ({ label })) })
const TOYS = {
  items: [
    waiting(12, "Toy check, week 3: fix what it found", "Fix the bugs this week's toy check found?", "Fix the three medium", "Fix all seven", "Leave them for now"),
    waiting(13, "Toy review: pick improvements", "Which of the review's three improvements should I make?", "Adopt all", "Adopt the small ones"),
    waiting(14, "Toy library updates", "Which toy library updates should be built?", "Fix all needing action", "Leave them"),
    waiting(15, "Toy export: go live", "Merge, release and deploy it now?", "Merge, release, deploy", "Hold it for now"),
    { ...waiting(18, "Toy painting", "Start the painting job?", "Start the job", "Put it live", "Leave it"), project: "toy-shop" },
    { ...waiting(16, "Toy host ELM-014: restart", ""), options: [] },
    { ...waiting(17, "Toy import", "Start the import?", "Start the import"), column: "doing" },
  ],
}

test("asksNew: a question that a Waiting card named in the reply already asks is not new", () => {
  const carried = [
    // What a card asks, explained: its button offered again, the card named earlier in the reply.
    "#12 is the toy check: it found seven bugs, three of them medium.\n\nFix the three medium bugs in one job?",
    "#13 asks which improvements to make.\n\nDo I adopt all, or only the small ones?",
    "#15 is ready. Merge, release and deploy it now?",
    "Should I merge and deploy #15 now?",
    "OK to go ahead with #15?",
    "#18 is about painting.\n\nShould I start one toy shop job for the painting?",
    // Says it waits on cards that ask.
    "The toy is live.\n\nThe improvements are waiting on your pick (#13).",
    "The toy scan runs daily.\n\nThe library updates wait on your choice on card 14.",
    "Toy sent.\n\n**#13 is on hold.** #14 is waiting for your answer as well.",
    "#13, the toy install, is waiting for your yes.",
    "I'm waiting for your OK to merge #15.",
    'Toy on its way.\n\nWaiting for your answer: "13 yes" (improvements) and "14 yes" (updates).',
    "Done.\n\n**Waiting for your answer, top one first:**\n1. **#15:** the export. My pick is yes.\n2. **#13:** the improvements.",
  ]
  for (const text of carried) {
    assert.equal(asksUser(text), true, `asks: ${text}`)
    assert.equal(asksNew(text, TOYS), false, text)
  }
  // Nothing asked at all: an answer to this hook, and an offer.
  for (const text of [
    "No new card: #13 has this question.",
    "I'm not waiting for your answer here: the toy is on its way.",
    "This question isn't waiting for your answer any more.",
    "The toy is red. I can paint it blue if you like.",
  ])
    assert.equal(asksNew(text, TOYS), false, text)
})

test("asksNew: a question no Waiting card asks is new, whatever cards the reply names", () => {
  const fresh = [
    // One week's three real ones, with made-up names: waiting cards named all around them.
    "- **Ready to go:** #15 (toy export).\n- **Open choices:** #13 (improvements), #14 and #12.\n\nAll toys counted.\n\nShould I sort the toy shelf now? It moves cards 3, 4 and 5 to the top, puts cards 12 and 13 in one box, and renames card 9.",
    'Card 14 covers the old toys only.\n\n**My pick:** "Fix all needing action" on 14, with `toypm` taken out as well.\n\nWant me to put the `toypm` clean-out on 14 and open a toy site card?',
    "**One job could do it:**\n- Wind up each toy at night.\n\nShould I start that job, with a look inside ELM-014 first?",
    // The second again, its card named as a card.
    "Want me to put the toypm clean-out on #14 and open a toy site card?",
    "#14 asks which updates to build.\n\nWant me to put the toypm clean-out on it?",
    // A button's words with something more joined on.
    "#12 has the bugs. Should I fix the three medium and drop the old table?",
    "#12 has the bugs.\n\nShould I fix the three medium\nand drop the old table?",
    // All of a button's words, for something else.
    "#18 is about painting.\n\nShould I start a job to delete the old toy backups?",
    "#18 is about painting.\n\nShould I put the new toy server live?",
    // A question before the carried one, and what a wait is about.
    "Which toy server should I delete? Merge, release and deploy #15 now?",
    "I'm waiting for your OK on deleting the toy backups, see #13.",
    // Two cards named and neither by the question: which one it means is a guess.
    "#15 is ready, and so is #13. Merge, release and deploy it now?",
    // Cards that ask nothing, aren't waiting, or don't exist.
    "#16 is waiting for your yes.",
    "#17 is waiting for your yes.",
    "#17: start the import?",
    "#99 is waiting for your yes.",
    "#15 and #17 are waiting for your yes.",
    // A question beside a carried one, and one line of a list with no card.
    "#13 is waiting for your pick. Should I also delete the toy backups?",
    "Waiting for your answer:\n- #13: the improvements\n- the old toy server: switch it off",
    "I'm waiting for your OK to drop the toy table.\n\n#13 is still open.",
    "#13's review found an old table: I'm waiting for your OK to drop it.",
    "No new card needed. Want me to delete the toy backups?",
    "I'm not waiting for your answer on #13, but I am waiting for your OK to drop the toy table.",
  ]
  for (const text of fresh) assert.equal(asksNew(text, TOYS), true, text)
})

test("Stop: a job-started turn isn't stopped for an older Telegram question; a carried question passes, a new one beside it doesn't", () => {
  const t = setup()
  try {
    t.ok(T, "add", "waiting", "Toy export: go live", "--desc", "The export is built.\nNow: checked; waiting for the answer.", "--ask", "Put the toy export live now?", "--option", "Put it live", "--option", "Keep it back", "--suggest", "Put it live")
    const env = { HERDR_ENV: "1", HERDR_PANE_ID: PANE, JOB_BOARD_HOME: t.state, HOME: join(t.base, ".git", "home") }
    const path = join(t.base, "transcript.jsonl")
    const turn = (entries, reply) => {
      writeFileSync(path, entries.join("\n"))
      handle({ hook_event_name: "UserPromptSubmit", session_id: "s1", cwd: t.base, prompt: "hi" }, env)
      const { stdout } = handle({ hook_event_name: "Stop", session_id: "s1", cwd: t.base, stop_hook_active: false, transcript_path: path, last_assistant_message: reply }, env)
      return stdout ? JSON.parse(stdout).reason : ""
    }
    const job = from("peer", "Another Claude session sent a message:\n[job finished] toy-export — done")
    const old = [user("hi"), assistant(telegram("Want me to rebuild the toy index?")), toolResult()]
    assert.equal(turn([...old, job, assistant(telegram("The export is checked."))], "Checked."), "")
    assert.equal(turn([job], "The toy export is checked. #1 is waiting for your yes."), "")
    // The chat's question is on the board, the one on Telegram isn't.
    assert.match(turn([job, assistant(telegram("Want me to rebuild the toy index?"))], "#1 is waiting for your yes."), /^You asked the user something \(on Telegram\)/)
    assert.match(turn([job], "#1 is waiting for your yes.\n\nWant me to rebuild the toy index?"), /^You asked the user something, but/)
  } finally {
    t.done()
  }
})
