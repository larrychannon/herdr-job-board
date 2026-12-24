// Run: node --test (from the repo root)
// A card's description in parts (0.9.0): paragraphs, "- " / "• " items and "Why:" labels kept in
// the details panel and in `ls`; a card or row in the pane shows its first paragraph, cut with "…".
import "./guard.mjs"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

import { buildView, cleanDesc, copyPayload, descLines, descParts, descPreview, detailLines, readBoard, renderBoard } from "../board.mjs"

const BOARD = join(fileURLToPath(new URL("../", import.meta.url)), "board.mjs")
const NOW = "2026-10-23T10:00:00.000Z"

// Card 304 as the coordinator now writes a card: what it is, why, what changes, risk, the answers.
const CARD_304 = `First checks that Claude Code accepts a home-made channel plugin, then builds a small Go plugin so job messages and your button answers arrive as their own channel instead of being typed into the chat.

Why: today a job's stop needs a Node watcher the coordinator keeps alive (~107 MB), and a button press is typed into the coordinator's input box.

What changes:
- a Go channel plugin pushes each inbox message into the coordinator's session
- a button answer goes through the same channel
• card details keep paragraphs and lists

Risk: channels are a research preview.

Your answers:
- Merge: I merge both PRs and install the board
- Not now: the PRs stay open`

function setup() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "board-desc-")))
  const env = { ...process.env, HOME: base, JOB_BOARD_FILE: "", JOB_BOARD_HOME: join(base, "store"), JOB_BOARD_NOW: NOW, TZ: "UTC", NO_COLOR: "1" }
  delete env.HERDR_ENV
  const board = (...args) => {
    const r = spawnSync(process.execPath, [BOARD, ...args], { cwd: base, env, encoding: "utf8" })
    assert.equal(r.status, 0, r.stderr)
    return r.stdout
  }
  const file = join(base, "store", "board.json")
  return { base, env, file, board, done: () => rmSync(base, { recursive: true, force: true }) }
}

const plain = (lines) => lines.map((l) => l.map((s) => s.t).join("").trimEnd())

test("cleanDesc: lines kept, a blank line between paragraphs, \\n as a line break, controls gone", () => {
  assert.equal(cleanDesc("One.\n\n\n\nTwo\r\n  - a   b  \n\n"), "One.\n\nTwo\n- a b")
  assert.equal(cleanDesc("One.\\n\\nTwo\\n- x"), "One.\n\nTwo\n- x")
  assert.equal(cleanDesc("\n\nA\u0007B​\tC"), "AB C")
  assert.equal(cleanDesc(""), "")
  assert.equal(cleanDesc(undefined), "")
  // A description from before 0.9.0 (one line) is unchanged.
  assert.equal(cleanDesc("Just one paragraph, as before."), "Just one paragraph, as before.")
})

test("descParts and descPreview: lines, items, gaps; the first paragraph with 'more'", () => {
  const parts = descParts(CARD_304)
  assert.deepEqual(
    parts.map((p) => p.kind),
    ["line", "gap", "line", "gap", "line", "item", "item", "item", "gap", "line", "gap", "line", "item", "item"],
  )
  assert.equal(parts[5].text, "a Go channel plugin pushes each inbox message into the coordinator's session")
  assert.equal(parts[7].text, "card details keep paragraphs and lists")
  assert.deepEqual(descPreview(CARD_304), { text: CARD_304.split("\n")[0], more: true })
  assert.deepEqual(descPreview("A\nB\n- c"), { text: "A B", more: true })
  assert.deepEqual(descPreview("Only this."), { text: "Only this.", more: false })
  assert.deepEqual(descPreview("- a list first\n- b"), { text: "- a list first", more: true })
})

test("descLines: paragraphs wrapped, items with a hanging indent, labels as headings", () => {
  const lines = descLines(CARD_304, 60)
  const text = plain(lines)
  assert.equal(text[0], "First checks that Claude Code accepts a home-made channel")
  assert.ok(text.includes(""), "a blank line between paragraphs")
  const items = text.filter((t) => t.startsWith("• "))
  assert.equal(items.length, 5)
  assert.ok(text.includes("  inbox message into the coordinator's session") || text.some((t) => /^ {2}\S/.test(t)), "an item's next line hangs under its text")
  // The labels: their own segment in the heading style.
  const labels = lines.flat().filter((s) => s.s === "head").map((s) => s.t)
  assert.deepEqual(labels, ["Why:", "What changes:", "Risk:", "Your answers:"], "no label inside an item (0.20.0)")
  // Not a label: a lower-case start, a URL, more than four words.
  assert.deepEqual(descLines("see https://x.y/z: here\nthis is not: a label\nOne two three four five: no", 80).flat().filter((s) => s.s === "head"), [])
  for (const t of text) assert.ok(t.length <= 60, t)
})

// Card 862 as the user liked it (16 Dec): a sentence, headings with brackets over lists, Suggested.
const CARD_862 = `AWS is ending support for the software versions 9 of TOY's AWS functions run on. I checked which ones still run.

Still running (keep, move to a supported version):
- toy-get-stock-item-list: fetches the warehouse stock list every 5 minutes

Not running any more (safe to switch off):
- dns-sync: last ran 21 Oct
- OLD-EXPORT: last ran 28 May
- BANNER: last ran 4 Mar

None of the 9 is used by the TOY Manager code.

Suggested: update the 2 that still run; switch the other 7 off first (can be switched back on), delete them after a few weeks.`

const heads = (desc, width = 80) => descLines(desc, width).flat().filter((s) => s.s === "head").map((s) => s.t)

test("descLines: a line that ends in ':' right above a list is its heading, whatever its words; nothing in an item or a step is bold", () => {
  assert.deepEqual(heads(CARD_862), ["Still running (keep, move to a supported version):", "Not running any more (safe to switch off):", "Suggested:"])
  // A heading that wraps is bold on each of its lines.
  assert.deepEqual(heads("Still running (keep, move to a supported version):\n- a", 30), ["Still running (keep, move to a", "supported version):"])
  // Above numbered steps too, whose own labels stay plain.
  assert.deepEqual(heads("what to do (in this order):\n1. Merge: the fix\n2. Deploy: the site"), ["what to do (in this order):"])
  // Not a heading: a blank line before the list, or text after the colon.
  assert.deepEqual(heads("still running (keep):\n\n- a"), [])
  assert.deepEqual(heads("still running (keep): two\n- a"), [])
})

test("descLines: wrapped text hangs under the text after a short label, else starts where the line does", () => {
  const text = "the account team tops up by hand, since the provider has no automatic top-up for this pool."
  const second = (label, width) => plain(descLines(`${label} ${text}`, width))[1]
  assert.match(second("Suggested:", 70), /^ {11}\S/)
  // A long label on a wide pane left a wide empty column (card 574's "Failures say what happened:").
  assert.match(second("Failures say what happened:", 90), /^\S/)
  // A short label on a narrow pane, over a third of its width.
  assert.match(second("Suggested:", 30), /^\S/)
})

test("add, edit, move and job-start print what lint says of the --desc they write, and write the card; without --desc, or on a Done card, nothing", () => {
  const s = setup()
  const run = (...args) => {
    const r = spawnSync(process.execPath, [BOARD, ...args], { cwd: s.base, env: s.env, encoding: "utf8" })
    assert.equal(r.status, 0, r.stderr)
    return r.stderr
  }
  const card = (id) => readBoard(s.file).items.find((i) => i.id === id)
  const label = /board: card \d+: the description says "What happened:", a label where its first sentence should be: start with one or two plain sentences, .* \(a warning: written as it is\)/
  const long = /board: card \d+: the description says "Evidence \(read-only[^"]*…", a line over three lines long: split it into a plain heading that ends in ":", then one fact per "- " item \(a warning/
  const bad = `What happened: 9 functions are on ended versions.\nEvidence (read-only, 16 Dec): ${"one more function that nobody has called for months, ".repeat(5)}and that is all.`
  const both = (err) => {
    assert.match(err, label)
    assert.match(err, long)
    assert.equal(err.match(/a warning/g).length, 2, err)
  }
  try {
    both(run("add", "todo", "Old functions: retire", "--desc", bad))
    assert.equal(card(1).desc, bad, "written as it is")
    assert.equal(run("edit", "1", "--title", "Old functions: update or retire"), "", "no --desc: nothing said")
    assert.equal(run("edit", "1", "--desc", CARD_862), "", "the good shape: nothing said")
    both(run("edit", "1", "--desc", bad))
    both(run("move", "1", "doing", "--desc", bad))
    both(run("move", "1", "waiting", "--desc", `${bad}\nNow: checked.`, "--ask", "Retire the old functions?", "--option", "Retire them", "--option", "Leave them", "--suggest", "Retire them"))
    assert.equal(card(1).column, "waiting")
    both(run("job-start", "old-functions", "--title", "Old functions: check", "--desc", bad))
    both(run("job-start", "old-functions-check", "--id", "2", "--round", "check", "--report", join(s.base, "r.json"), "--desc", bad))
    // A move to another column than Waiting isn't refused for its words: it says so.
    assert.match(run("move", "1", "todo", "--desc", "The fix is in PR #12."), /the description says "PR #12"[^\n]*\(a warning: written as it is\)/)
    assert.equal(run("move", "1", "done", "--desc", bad), "", "lint leaves Done cards alone")
    // The board's own "Earlier: …" line, kept when it is all there is, is nobody's first sentence.
    assert.equal(run("add", "todo", "Docs: tidy", "--desc", "Earlier: waiting for the review."), "")
  } finally {
    s.done()
  }
})

test("the details: a note written as an object shows its text, else its plain values; nested ones stay (not text); a secret stays hidden", () => {
  const s = setup()
  try {
    const report = join(s.base, "report.json")
    const notes = [{ text: "The cache was cleared.", by: "me" }, { host: "w4", cards_seen: 3, files: ["a.md", "b.md"], deep: { x: 1 } }, { deep: { x: 1 } }, [["no"]], { password: "Xk29vQmz81LpRt" }]
    writeFileSync(report, JSON.stringify({ status: "done", summary: "All good.", notes }))
    s.board("job-start", "docs", "--title", "Docs: tidy", "--report", report)
    const text = plain(detailLines(readBoard(s.file).items[0], 100).lines)
    assert.deepEqual(text.filter((t) => t.startsWith("  • ")), ["  • The cache was cleared.", "  • host: w4; cards seen: 3; files: a.md, b.md", "  • (not text)", "  • (not text)", "  • (hidden: looked like a secret)"])
  } finally {
    s.done()
  }
})

test("add and edit: real newlines and \\n stay; the details panel shows the parts", () => {
  const s = setup()
  try {
    s.board("add", "waiting", "Card 304: build", "--desc", CARD_304, "--ask", "Merge?", "--option", "Merge", "--option", "Not now", "--allow-wording")
    s.board("add", "todo", "One-liner", "--desc", "Para one.\\n\\nPara two\\n- an item")
    const [a, b] = readBoard(s.file).items
    assert.equal(a.desc, cleanDesc(CARD_304))
    assert.equal(b.desc, "Para one.\n\nPara two\n- an item")
    s.board("edit", String(b.id), "--desc", "New.\n\nSecond.")
    assert.equal(readBoard(s.file).items[1].desc, "New.\n\nSecond.")
    const panel = plain(detailLines(a, 72).lines)
    const at = panel.indexOf("  What it is")
    assert.ok(at > 0)
    assert.deepEqual(panel.slice(at + 1, at + 4), ["  First checks that Claude Code accepts a home-made channel plugin, then", "  builds a small Go plugin so job messages and your button answers", "  arrive as their own channel instead of being typed into the chat."])
    assert.ok(panel.includes("  What changes:"))
    assert.ok(panel.includes("  • a button answer goes through the same channel"))
    assert.ok(panel.includes("  • Merge: I merge both PRs and install the board"))
    // A paragraph break is an empty line, not one with an indent only.
    assert.ok(panel.slice(at, panel.indexOf("  What you need to do")).includes(""))
    // Copying the card keeps its lines.
    assert.match(copyPayload(a).text, /\n\nWhy: today/)
  } finally {
    s.done()
  }
})

test("ls: a Waiting card's description in full with its parts; other cards and rows the first paragraph, cut with …", () => {
  const s = setup()
  try {
    s.board("add", "waiting", "Card 304: build", "--desc", CARD_304, "--ask", "Merge?", "--option", "Merge", "--option", "Not now", "--allow-wording")
    s.board("add", "doing", "A doing card", "--desc", CARD_304)
    s.board("add", "todo", "Short", "--desc", "Para one.\n\nPara two")
    for (const width of [100, 150]) {
      const out = s.board("ls", "--width", String(width))
      assert.match(out, /^ *What changes:$/m, `width ${width}`)
      assert.match(out, /^ *• a Go channel plugin pushes each inbox message/m)
      assert.match(out, /^ *• Not now: the PRs stay open$/m)
      assert.match(out, /^ *Risk: channels are a research preview\.$/m)
      // The Doing card: its first paragraph only.
      const doing = out.slice(out.indexOf("A doing card"))
      assert.doesNotMatch(doing.split("\n").slice(0, 4).join("\n"), /Why:/)
    }
    // The pane's rows (inbox layout, nothing selected, To do open): no Why: anywhere, the first
    // paragraph cut.
    const state = readBoard(s.file)
    const view = buildView(state, [], { now: new Date(NOW) })
    const screen = renderBoard(view, { width: 90, height: 40, color: false, now: new Date(NOW), interactive: true, layout: "inbox", scroll: { todoOpen: true } }).text
    assert.doesNotMatch(screen, /Why:|What changes:/)
    const wide = renderBoard(view, { width: 160, height: 50, color: false, now: new Date(NOW), interactive: true, layout: "wide", scroll: { todoOpen: true } }).text
    assert.doesNotMatch(wide, /Why:|What changes:/)
    assert.match(wide, /Para one\. …/)
  } finally {
    s.done()
  }
})

test("a description from before 0.9.0 (one long line) shows as it did: wrapped, three lines on a card", () => {
  const long = "word ".repeat(80).trim()
  const lines = plain(descLines(long, 40))
  assert.ok(lines.length > 3 && lines.every((l) => l.length <= 40 && l))
  assert.deepEqual(descPreview(long), { text: long, more: false })
  assert.match(readFileSync(BOARD, "utf8"), /desc: cleanDesc\(opts\.desc\)/)
})
