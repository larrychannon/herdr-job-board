// The App's panel (app/job-board): what it decides without drawing (model.js), the shell that finds
// the board on the other machine, and its installer. main.js needs the App: it is only read here.
import "./guard.mjs"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"

import { PANEL } from "../board.mjs"

const ROOT = fileURLToPath(new URL("../", import.meta.url))
const APP = join(ROOT, "app", "job-board")
// The App loads model.js as a module; Node needs telling (this repo's package.json has no "type").
const model = await import(`data:text/javascript;base64,${Buffer.from(readFileSync(join(APP, "model.js"), "utf8")).toString("base64")}`)
const { ARMED_MS, DOUBLE_MS, FRESH_MS, Feed, Presses, PROTOCOL, REVISION, WAIT_LIMIT_MS, WAIT_S, ageText, boardCall, isWeb, oldText, pressArgs, readReply, terminalFor, wordsOf } = model

const reply = (value) => ({ code: 0, stdout: JSON.stringify(value), stderr: "" })
const view = (...waiting) => ({ need: waiting.length, sections: [{ id: "waiting", cards: waiting }] })
const card = (key, extra = {}) => ({ key: String(key), id: key, question: `q${key}`, buttons: [], ...extra })
const plain = { label: "Use the short format" }
const merge = { label: "Merge it", confirm: "This runs the merge." }

test("the panel and the board name the same protocol and revision", () => {
  assert.deepEqual({ protocol: PROTOCOL, revision: REVISION }, PANEL)
})

test("the mod: its manifest, only plain text, and no font by a name the computer may lack", () => {
  const mod = JSON.parse(readFileSync(join(APP, "mod.json"), "utf8"))
  assert.deepEqual([mod.place, mod.palette[0].command, mod.palette[0].args.mod], ["none", "pane.split", "job-board"])
  const main = readFileSync(join(APP, "main.js"), "utf8")
  assert.doesNotMatch(main, /TextView|markdown\(|\.html\(|eval\(|new Function/i)
  for (const [, icon] of main.matchAll(/ICON\("(\w+)"\)/g)) assert.ok(existsSync(join(APP, `${icon}.svg`)), icon)
  // A font that isn't there stops the whole App: only the person's own, which the App has checked.
  for (const [, font] of main.matchAll(/font_family\(([^)]*\)?)\)/g)) assert.equal(font, "mono()")
})

test("the feed: a first board, then nothing new, then a dropped line and back", () => {
  const f = new Feed()
  assert.equal(f.current(0), false)
  assert.equal(f.need(0), null)
  assert.equal(f.took(reply({ protocol: 1, revision: REVISION, now: 5000, sig: "a", view: view(card(1)) }), 1000), true)
  assert.deepEqual([f.current(1000), f.need(1000), f.pause()], [true, 1, 0])
  assert.equal(f.took(reply({ protocol: 1, revision: REVISION, now: 15000, sig: "a" }), 11000), false, "nothing to draw")
  assert.equal(f.okAt, 11000)
  assert.equal(f.failed(new Error("lost the line"), 12000), true)
  assert.equal(f.failed(new Error("unreachable"), 13000), false)
  assert.deepEqual([f.current(13000), f.need(13000), Boolean(f.view)], [false, null, true], "the old board stays, but not as current")
  assert.ok(f.pause() > 0 && f.pause() <= 2000)
  assert.equal(f.took(reply({ protocol: 1, now: 40000, sig: "a" }), 36000), true, "back: drawn though the board is the same")
  assert.equal(f.current(36000), true)
})

test("a line that dies without a word, or a computer that slept: the board stops being current by itself", () => {
  const f = new Feed()
  f.took(reply({ protocol: 1, now: 0, sig: "a", view: view(card(1)) }), 100000)
  assert.equal(f.current(100000 + FRESH_MS), true)
  assert.equal(f.current(100000 + FRESH_MS + 1), false, "no call has failed yet")
  assert.equal(f.need(100000 + 8 * 3600000), null, "woken in the morning")
  assert.equal(f.current(90000), false, "a clock set back proves nothing")
  assert.ok(WAIT_S * 1000 + 3000 < FRESH_MS, "a quiet board answers well before that")
  assert.ok(WAIT_LIMIT_MS > WAIT_S * 1000 + 3000)
})

test("the machine answers with an error after a dropped line: the error is said, not a lost line", () => {
  const f = new Feed()
  f.took(reply({ protocol: 1, now: 0, sig: "a", view: view(card(1)) }), 1000)
  f.failed(new Error("lost the line"), 2000)
  assert.equal(f.took({ code: 1, stderr: "board: can't read board.json" }, 3000), true)
  assert.deepEqual([f.lost, f.problem.text, f.silent(3000), f.current(3000)], [null, "can't read board.json", false, false])
})

test("ages count on the board's clock, whatever this computer's says", () => {
  const f = new Feed()
  f.took(reply({ protocol: 1, now: 10 * 60000, sig: "a", view: view() }), 0)
  assert.equal(f.age(5 * 60000, 0), "5 min")
  assert.equal(f.age(5 * 60000, 2 * 60000), "7 min")
  assert.deepEqual([ageText(0), ageText(59 * 60000), ageText(61 * 60000), ageText(12 * 3600000), ageText(50 * 3600000)], ["just now", "59 min", "1 h 1 min", "12 h", "2 days"])
  assert.deepEqual([oldText(400), oldText(12000), oldText(180000)], ["1 s old", "12 s old", "3 min old"])
})

test("what a call can say: not installed, no Node, too old, too new, an error, nonsense", () => {
  assert.match(readReply({ code: 90 }).problem.text, /isn't installed/)
  assert.match(readReply({ code: 91 }).problem.text, /Node\.js/)
  assert.match(readReply({ code: 2, stderr: 'board: unknown command "panel"' }).problem.text, /older than this panel/)
  const newer = readReply(reply({ protocol: PROTOCOL + 1 })).problem
  assert.match(newer.text, /Update the panel/)
  assert.match(newer.command, /install\.sh/)
  assert.equal(readReply({ code: 1, stderr: "board: can't read board.json" }).problem.text, "can't read board.json")
  assert.match(readReply({ code: 0, stdout: "motd\n{" }).problem.text, /couldn't be read/)
  const f = new Feed()
  f.took(reply({ protocol: 1, revision: REVISION + 1, now: 0, sig: "a", view: view() }), 0)
  assert.deepEqual([f.current(0), f.outdated], [true, true], "a newer panel exists; this one still works")
})

test("a press: one click sends; more clicks while it is on its way or after it went don't", () => {
  const p = new Presses()
  const c = card(1)
  const sent = p.click(c, plain, 1000)
  assert.deepEqual([sent.card, sent.label, sent.question, sent.confirmed, sent.again], [1, plain.label, "q1", false, []])
  assert.equal(p.click(c, plain, 1100), null)
  assert.equal(p.click(c, { label: "Use the full format" }, 5000), null)
  p.answered("1", sent.id, { status: "sent", text: "sent" }, 1500)
  assert.equal(p.click(c, plain, 9000), null)
  assert.deepEqual(pressArgs(sent), ["press", 1, plain.label, "--question", "q1", "--press", sent.id])
})

test("a merge button: the first click arms, a double-click doesn't confirm, a later one does, and it disarms by itself", () => {
  const p = new Presses()
  const c = card(1)
  assert.equal(p.click(c, merge, 1000), null)
  assert.equal(p.click(c, merge, 1000 + DOUBLE_MS - 1), null)
  assert.equal(p.armed(c, merge.label, 2000), true)
  const sent = p.click(c, merge, 2000)
  assert.equal(sent.confirmed, true)
  assert.ok(pressArgs(sent).includes("--confirmed"))
  const late = new Presses()
  late.click(c, merge, 1000)
  assert.equal(late.click(c, merge, 1000 + ARMED_MS + 1), null, "too late: it only arms again")
  const other = new Presses()
  other.click(c, merge, 1000)
  assert.equal(other.click(c, plain, 1200), null, "a slip onto the next button")
  assert.equal(other.click(c, plain, 3000).label, plain.label)
  const cancelled = new Presses()
  cancelled.click(c, merge, 1000)
  cancelled.cancel("1")
  assert.equal(cancelled.click(c, merge, 3000), null)
})

test("the board asks again: the next click carries the note that was shown, and an earlier confirmation", () => {
  const p = new Presses()
  const c = card(1)
  p.click(c, merge, 1000)
  const first = p.click(c, merge, 2000)
  p.answered("1", first.id, { status: "ask", text: "press again to send it elsewhere" }, 2500)
  const second = p.click(c, merge, 4000)
  assert.notEqual(second.id, first.id)
  assert.deepEqual([second.again, second.confirmed], [["press again to send it elsewhere"], true])
})

test("the line drops on the way: it says so, and the same button repeats the same press, not a new one", () => {
  const p = new Presses()
  const c = card(1)
  const sent = p.click(c, plain, 1000)
  p.dropped("1", sent.id, 1200)
  assert.equal(p.of(c).phase, "unknown")
  assert.match(p.of(c).text, /may not have arrived/)
  assert.equal(p.click(c, plain, 5000).id, sent.id)
  p.dropped("1", sent.id, 5200)
  assert.notEqual(p.click(c, { label: "Use the full format" }, 9000).id, sent.id)
  p.answered("1", sent.id, { status: "sent" }, 9100)
  assert.equal(p.of(c).phase, "sending", "a late answer to an earlier press changes nothing")
})

test("cards that just moved: a click meant for what was there before does nothing", () => {
  const p = new Presses()
  p.settle(view(card(1), card(2)), 1000)
  const sent = p.click(card(1), plain, 3000)
  p.answered("1", sent.id, { status: "sent" }, 3300)
  p.settle(view(card(2)), 3400)
  assert.equal(p.of(card(1)), null, "the card moved on")
  assert.equal(p.click(card(2), plain, 3500), null)
  assert.ok(p.click(card(2), plain, 3400 + DOUBLE_MS))
  p.answered("2", p.of(card(2)).id, { status: "error", text: "couldn't send" }, 5000)
  p.settle(view(card(2)), 6000)
  assert.equal(p.of(card(2)).phase, "failed", "stays while the card asks the same")
  p.settle(view(card(2, { question: "new" })), 7000)
  assert.equal(p.of(card(2)), null)
})

test("the terminal of a job or a chat: its address on the board's machine, else the tab with the job's name", () => {
  const terminals = [{ address: "dev/t2" }, { address: "dev/t5", state: "finished" }, { address: "t2" }, { address: "dev/t7", labels: { agent: "photo-upload" } }, { address: "dev/t8" }]
  const tabs = [{ id: "dev/tb1", named: true, name: "export-dialog" }]
  const panes = [{ tab: "dev/tb1", terminal: "dev/t8" }]
  const at = (what, machine = "dev") => terminalFor({ machine, ...what }, terminals, panes, tabs)
  assert.equal(at({ pane: "t2" }), "dev/t2")
  assert.equal(at({ pane: "t2" }, null), "t2")
  assert.equal(at({ pane: "t5" }), null, "finished")
  assert.equal(at({ pane: "w1:p2" }), null, "a pane of the terminal Herdr")
  assert.equal(at({ pane: "w1:p2", job: "photo-upload" }), "dev/t7")
  assert.equal(at({ job: "export-dialog" }), "dev/t8")
  assert.equal(at({ job: "export-dialog" }, "other"), null)
})

test("only web addresses open; a paragraph with a link wraps word by word", () => {
  for (const url of ["https://example.com/a?b=c#d", "http://10.0.0.1:8080/"]) assert.equal(isWeb(url), true, url)
  for (const url of ["javascript:alert(1)", "file:///etc/passwd", "https://", "https://a b", 'https://a"b', "ssh://host"]) assert.equal(isWeb(url), false, url)
  assert.deepEqual(wordsOf([{ t: "See the " }, { t: "https://example.com/a", link: "https://example.com/a" }, { t: " page", s: "dim" }]), [{ t: "See" }, { t: "the" }, { t: "https://example.com/a", link: "https://example.com/a" }, { t: "page", s: "dim" }])
})

test("finding the board there: the newest installed copy, never the trial one; arguments are never read as code", () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "panel-find-")))
  try {
    const plugins = join(base, ".config", "herdr", "plugins")
    const bin = join(base, "bin")
    mkdirSync(bin)
    symlinkSync(process.execPath, join(bin, "node"))
    const run = (args) => spawnSync("/bin/sh", boardCall(args), { env: { HOME: base, PATH: bin }, encoding: "utf8" })
    assert.equal(run(["snapshot"]).status, 90)
    const put = (folder, name, at) => {
      mkdirSync(join(plugins, folder), { recursive: true })
      const f = join(plugins, folder, "board.mjs")
      writeFileSync(f, `console.log(JSON.stringify([${JSON.stringify(name)}, ...process.argv.slice(2)]))`)
      utimesSync(f, at, at)
    }
    put("github-installations/herdr-job-board-abcdef012345/1-0/checkout", "old", 1000)
    put("github-installations/herdr-job-board-abcdef012345/2-0/checkout", "new", 2000)
    put("github-installations/herdr-job-board-qa-abcdef012345/1-0/checkout", "trial", 3000)
    const nasty = '$(touch x) `id`; "quoted" \'single\''
    assert.deepEqual(JSON.parse(run(["press", 1, nasty]).stdout), ["new", "panel", "press", "1", nasty])
    put("github/herdr-job-board-abcdef012345", "newest", 4000)
    assert.deepEqual(JSON.parse(run(["snapshot"]).stdout), ["newest", "panel", "snapshot"])
    // herdr-core started from an agent's shell or a pane: its marks don't make the click an agent's.
    writeFileSync(join(plugins, "github/herdr-job-board-abcdef012345/board.mjs"), "console.log(JSON.stringify(Object.keys(process.env)))")
    const marks = { CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "x", HERDR_PANE_ID: "w1:p1", HC_TERMINAL_ID: "t1", JOB_AGENT_ROLE: "worker", SHOP_AGENT_ROLE: "worker" }
    for (const bin of ["env", "sed"]) symlinkSync(spawnSync("/bin/sh", ["-c", `command -v ${bin}`], { encoding: "utf8" }).stdout.trim(), join(base, "bin", bin))
    const seen = JSON.parse(spawnSync("/bin/sh", boardCall(["snapshot"]), { env: { HOME: base, PATH: bin, KEPT: "1", ...marks }, encoding: "utf8" }).stdout)
    assert.ok(seen.includes("KEPT"))
    assert.deepEqual(Object.keys(marks).filter((k) => seen.includes(k)), [])
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test("the installer: puts the panel in the App's folder, updates it, leaves other mods and a person's own folder alone", () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "panel-install-")))
  try {
    // A stand-in for the download: the repo's archive, as GitHub packs it.
    const src = join(base, "src", "herdr-job-board-main", "app")
    mkdirSync(src, { recursive: true })
    spawnSync("cp", ["-R", APP, src])
    const archive = join(base, "main.tar.gz")
    assert.equal(spawnSync("tar", ["-czf", archive, "-C", join(base, "src"), "herdr-job-board-main"]).status, 0)
    const home = join(base, "home")
    const app = join(home, ".config", "herdr-app")
    mkdirSync(join(app, "mods", "mine"), { recursive: true })
    writeFileSync(join(app, "mods", "mine", "main.js"), "// mine")
    const install = (extra = {}) => spawnSync("/bin/sh", [join(ROOT, "app", "install.sh")], { env: { PATH: process.env.PATH, HOME: home, TMPDIR: base, JOB_BOARD_PANEL_ARCHIVE: pathToFileURL(archive).href, ...extra }, encoding: "utf8" })
    const first = install()
    assert.equal(first.status, 0, first.stderr)
    const mod = join(app, "mods", "job-board")
    assert.deepEqual(readdirSync(mod).sort(), readdirSync(APP).sort())
    assert.equal(readFileSync(join(mod, "main.js"), "utf8"), readFileSync(join(APP, "main.js"), "utf8"))
    writeFileSync(join(mod, "main.js"), "// The job board as a panel of the Herdr App, an older one")
    assert.equal(install().status, 0)
    assert.equal(readFileSync(join(mod, "main.js"), "utf8"), readFileSync(join(APP, "main.js"), "utf8"))
    assert.equal(readFileSync(join(app, "mods", "mine", "main.js"), "utf8"), "// mine")
    // A folder of that name that isn't this panel is not touched.
    rmSync(mod, { recursive: true })
    mkdirSync(mod)
    writeFileSync(join(mod, "main.js"), "// someone's own board")
    const refused = install()
    assert.equal(refused.status, 1)
    assert.match(refused.stderr, /isn't this panel/)
    assert.equal(readFileSync(join(mod, "main.js"), "utf8"), "// someone's own board")
    // No App on this computer, or no download: one line, nothing written.
    assert.equal(install({ HOME: join(base, "nobody") }).status, 1)
    assert.equal(existsSync(join(base, "nobody")), false)
    rmSync(mod, { recursive: true })
    assert.equal(install({ JOB_BOARD_PANEL_ARCHIVE: "file:///nonexistent.tar.gz" }).status, 1)
    assert.equal(existsSync(mod), false)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})
