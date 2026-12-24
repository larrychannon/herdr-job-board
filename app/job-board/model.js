// What the panel knows and decides, without drawing: how it calls the board, whether its data is
// current, and what a click does. No import from the App, so `node --test` runs it as it is
// (tests/panel-app.test.mjs).

// The same two numbers as PANEL in board.mjs (a test compares them): what `board.mjs panel`
// speaks, and this folder's revision, raised with every change to it.
export const PROTOCOL = 1;
export const REVISION = 1;

export const INSTALL = "curl -fsSL https://raw.githubusercontent.com/larrychannon/herdr-job-board/main/app/install.sh | sh";

// One call waits this long on the board's machine for a change; the App gives up a little later.
export const WAIT_S = 10;
export const WAIT_LIMIT_MS = 16000;
// A board nothing has confirmed for this long isn't current, whatever the call on its way says: a
// computer that slept, or a line that died without a word, leaves the call hanging.
export const FRESH_MS = 15000;
export const CALL_LIMIT_MS = 15000;
export const PRESS_LIMIT_MS = 40000;

// Runs on the board's machine, in sh: finds the board Herdr installed (the newest folder: each
// update gets its own) and node, then hands over the arguments. "$@" is never read as code.
// herdr-core passes on the environment it was started in: from an agent's shell or a pane, that
// says "an agent" about a click of the user's, so those marks go first.
const FIND = `
unset CLAUDECODE CLAUDE_CODE_SESSION_ID HERDR_PANE_ID HERDR_TAB_ID HERDR_WORKSPACE_ID HC_TERMINAL_ID
for v in $(env | sed -nE 's/^([A-Za-z_][A-Za-z0-9_]*_AGENT_ROLE)=.*/\\1/p'); do unset "$v"; done
plugins="\${XDG_CONFIG_HOME:-$HOME/.config}/herdr/plugins"
board=
for f in "$plugins"/github*/herdr-job-board-*/board.mjs "$plugins"/github*/herdr-job-board-*/*/checkout/board.mjs; do
  case "$f" in */herdr-job-board-qa*) continue ;; esac
  [ -f "$f" ] || continue
  if [ -z "$board" ] || [ "$f" -nt "$board" ]; then board=$f; fi
done
[ -n "$board" ] || exit 90
PATH="$PATH:$HOME/.local/bin:/usr/local/bin:/opt/homebrew/bin:/usr/bin"
command -v node >/dev/null 2>&1 || exit 91
exec node "$board" panel "$@"
`;

/** The arguments for exec("sh", …) that run `board.mjs panel <args>`. */
export const boardCall = (args) => ["-c", FIND, "job-board", ...args.map(String)];

/** What a finished call says: { reply }, or { problem: { kind, text, command? } }. */
export function readReply({ code, stdout = "", stderr = "" }) {
  if (code === 90) return { problem: { kind: "setup", text: "The job board isn't installed on this machine." } };
  if (code === 91) return { problem: { kind: "setup", text: "Node.js wasn't found on this machine, and the job board needs it." } };
  const said = String(stderr).trim().split("\n").pop().replace(/^board: /, "");
  if (code !== 0) {
    if (/unknown command|usage: board\.mjs(?! panel)/.test(stderr)) return { problem: { kind: "setup", text: "The job board on this machine is older than this panel. Update it there." } };
    return { problem: { kind: "error", text: said || `The job board stopped with exit code ${code}.` } };
  }
  let reply = null;
  try {
    reply = JSON.parse(stdout);
  } catch {}
  if (!reply || typeof reply !== "object") return { problem: { kind: "error", text: "The job board's answer couldn't be read." } };
  if (reply.protocol !== undefined && reply.protocol !== PROTOCOL)
    return { problem: reply.protocol > PROTOCOL
      ? { kind: "setup", text: "This panel is older than the job board. Update the panel on this computer:", command: INSTALL }
      : { kind: "setup", text: "The job board on this machine is older than this panel. Update it there." } };
  return { reply };
}

/** An age in the board's words. */
export function ageText(ms) {
  const min = Math.floor(Math.max(0, ms) / 60000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 10) return min % 60 ? `${h} h ${min % 60} min` : `${h} h`;
  return h < 48 ? `${h} h` : `${Math.floor(h / 24)} days`;
}

/** How old the shown board is, for the lost line: seconds count here. */
export const oldText = (ms) => (ms < 60000 ? `${Math.max(1, Math.round(ms / 1000))} s old` : `${ageText(ms)} old`);

/**
 * The board as last read, and whether it is current: not from the first failed call (`lost`) or
 * FRESH_MS without a good one, until the next good one. The panel then says so and takes no presses.
 */
export class Feed {
  constructor() {
    this.view = null;
    this.sig = "";
    this.revision = REVISION;
    // The board's clock less this computer's: ages are counted on the board's.
    this.skew = 0;
    this.okAt = 0;
    this.lost = null;
    this.problem = null;
    this.fails = 0;
  }

  /** A finished call. Returns whether what is shown changes. */
  took(result, now) {
    const { reply, problem } = readReply(result);
    if (problem) {
      const same = !this.lost && this.problem?.text === problem.text;
      // The machine answered: the line is back, the trouble is there.
      this.lost = null;
      this.problem = problem;
      this.fails++;
      return !same;
    }
    const was = Boolean(this.problem || this.lost);
    this.problem = this.lost = null;
    this.fails = 0;
    this.okAt = now;
    this.skew = Number(reply.now) - now || 0;
    this.revision = reply.revision ?? this.revision;
    if (reply.view) [this.view, this.sig] = [reply.view, reply.sig];
    return was || Boolean(reply.view);
  }

  /** The call itself failed: the machine can't be reached, or nothing came back in time. */
  failed(error, now) {
    const first = !this.lost;
    this.lost = { at: this.lost?.at ?? now, why: String(error?.message ?? error) };
    this.fails++;
    return first;
  }

  /**
   * How long to wait before the next call: none after a good one. While the machine is away a call
   * fails at once on this computer, so asking every 2 s costs nothing and the board is back soon.
   */
  pause() {
    if (!this.fails) return 0;
    return Math.min(this.lost ? 2000 : 15000, 500 * 2 ** Math.min(this.fails, 5));
  }

  /** No answer: the last call failed, or none has come back for too long. */
  silent(now) {
    return Boolean(this.lost) || (Boolean(this.view) && !this.problem && (now - this.okAt > FRESH_MS || now < this.okAt));
  }

  /** Ready for presses: current data and no problem. */
  current(now) {
    return Boolean(this.view) && !this.problem && !this.silent(now);
  }

  age(since, now) {
    return ageText(now + this.skew - since);
  }

  /** What waits on the user; null while it isn't known. */
  need(now) {
    return this.current(now) ? this.view.need : null;
  }

  get outdated() {
    return this.revision > REVISION;
  }
}

// A second click this soon is a double-click, not a decision.
export const DOUBLE_MS = 600;
// How long a button stays armed for its second click (the board's own limit is 10 s).
export const ARMED_MS = 10000;

let made = 0;
const pressId = () => `${Date.now().toString(36)}-${(++made).toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

/**
 * The presses, one per card: { phase, label, text, at, id, again, confirmed }.
 * phase: "armed" (waiting for the second click), "sending", "sent", "unknown" (the line dropped on
 * the way) or "failed".
 */
export class Presses {
  constructor() {
    this.cards = new Map();
    this.order = "";
    this.movedAt = 0;
  }

  of(card) {
    return this.cards.get(card.key) ?? null;
  }

  /** Whether `label` on `card` takes its second click now. */
  armed(card, label, now) {
    const p = this.of(card);
    return p?.phase === "armed" && p.label === label && now - p.at < ARMED_MS;
  }

  /**
   * A click on `button`. Returns the press to send, or null: the button was only armed, a press of
   * this card is on its way or went through, or it was the second half of a double-click.
   */
  click(card, button, now) {
    // The cards just moved: this click was aimed at what was here before.
    if (now - this.movedAt < DOUBLE_MS) return null;
    const was = this.of(card);
    if (was?.phase === "sending" || was?.phase === "sent") return null;
    const armed = this.armed(card, button.label, now);
    if (armed && now - was.at < DOUBLE_MS) return null;
    // Nothing may follow a first click by a slip: another button this soon doesn't count either.
    if (was && !armed && now - was.at < DOUBLE_MS) return null;
    const confirmed = armed ? was.confirmed || was.why === "confirm" : false;
    if (button.confirm && !confirmed) {
      this.cards.set(card.key, { phase: "armed", why: "confirm", label: button.label, text: button.confirm, at: now, question: card.question, again: [], confirmed: false });
      return null;
    }
    const again = armed ? [...was.again, ...(was.why === "ask" ? [was.text] : [])] : [];
    // After a dropped line the same press goes again under its own id: if it had arrived, the board
    // answers with its result and sends nothing twice.
    const id = was?.phase === "unknown" && was.label === button.label && was.question === card.question ? was.id : pressId();
    const press = { id, card: card.id, label: button.label, question: card.question, again, confirmed };
    this.cards.set(card.key, { phase: "sending", label: button.label, text: "", at: now, ...press });
    return press;
  }

  /** The board's answer to press `id` ({ status, text }). */
  answered(key, id, result, now) {
    const p = this.cards.get(key);
    if (p?.phase !== "sending" || p.id !== id) return;
    const text = String(result?.text ?? "");
    if (result?.status === "sent") this.cards.set(key, { ...p, phase: "sent", text, at: now });
    else if (result?.status === "ask" || result?.status === "confirm") this.cards.set(key, { ...p, phase: "armed", why: result.status, text, at: now });
    else if (result?.status === "unknown") this.dropped(key, id, now);
    else this.cards.set(key, { ...p, phase: "failed", text: text || "The press failed; nothing is known to be sent.", at: now });
  }

  /** The line dropped, or no answer came: it may or may not have arrived. */
  dropped(key, id, now) {
    const p = this.cards.get(key);
    if (p?.phase !== "sending" || p.id !== id) return;
    this.cards.set(key, { ...p, phase: "unknown", text: `The connection dropped while “${p.label}” was on its way, so it may not have arrived. If the card still asks, press it again: it is sent only once.`, at: now });
  }

  cancel(key) {
    if (this.cards.get(key)?.phase === "armed") this.cards.delete(key);
  }

  /** With a new board: forget the presses of cards that no longer ask, or ask something else. */
  settle(view, now) {
    const asking = new Map((view.sections.find((s) => s.id === "waiting")?.cards ?? []).map((c) => [c.key, c.question]));
    const order = [...asking.keys()].join(" ");
    if (order !== this.order) [this.order, this.movedAt] = [order, now];
    for (const [key, p] of this.cards) if (p.phase !== "sending" && asking.get(key) !== p.question) this.cards.delete(key);
  }
}

/** The arguments of `board.mjs panel press` for a press from Presses.click. */
export const pressArgs = (p) => ["press", p.card, p.label, "--question", p.question, "--press", p.id, ...p.again.flatMap((t) => ["--again", t]), ...(p.confirmed ? ["--confirmed"] : [])];

/**
 * The App's terminal for a pane the board names, or null: by address (`t5`, on machine `dev`:
 * `dev/t5`), else the one labelled or whose tab is named after the job. A coordinator or job in
 * the terminal Herdr has a pane like `w1:p2`, which no App terminal is.
 */
export function terminalFor({ pane, job, machine }, terminals, panes, tabs) {
  const here = (address) => (machine ? address.startsWith(`${machine}/`) : !address.includes("/"));
  const live = terminals.filter((t) => typeof t.address === "string" && here(t.address) && t.state !== "finished");
  const address = pane && (machine ? `${machine}/${pane}` : pane);
  if (address && live.some((t) => t.address === address)) return address;
  if (!job) return null;
  const labelled = live.find((t) => t.labels?.agent === job || t.name === job);
  if (labelled) return labelled.address;
  const tab = tabs.find((t) => t.named && t.name === job);
  return (tab && panes.find((p) => p.tab === tab.id && p.terminal && here(p.terminal))?.terminal) ?? null;
}

/** Only what the App may open in a browser: an absolute http(s) address. */
export const isWeb = (url) => /^https?:\/\/[A-Za-z0-9][^\s"'<>`\\]*$/i.test(String(url));

/** A paragraph that holds a link, as words that wrap one by one: [{ t, s?, link? }]. */
export const wordsOf = (runs) => runs.flatMap((r) => (r.link ? [r] : r.t.split(/\s+/).filter(Boolean).map((t) => ({ t, ...(r.s ? { s: r.s } : {}) }))));

/** `text` cut to `max` characters, ending in "…". */
export function cut(text, max) {
  const chars = [...String(text ?? "")];
  return chars.length > max ? `${chars.slice(0, max - 1).join("").trimEnd()}…` : chars.join("");
}
