// The job board as a panel of the Herdr App: what waits on you first, with its buttons.
//
// The board stays on the machine of the space the panel sits in. The panel asks that machine's
// `board.mjs panel …` for it and sends presses the same way; it keeps nothing here. What it knows
// and decides is in model.js. This file draws, and starts the calls.
//
// Card text is written by agents: it is only ever drawn as plain text, never as Markdown or HTML,
// and only http(s) addresses open.
//
// Props, for a test or an unusual setup: { machine, board, node }.

import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { checking, exec, panes, props, run, setBadge, settings, spaces, terminals, theme, window } from "herdr";

import { ARMED_MS, CALL_LIMIT_MS, INSTALL, PRESS_LIMIT_MS, WAIT_LIMIT_MS, WAIT_S, Feed, Presses, boardCall, cut, isWeb, oldText, pressArgs, readReply, terminalFor, wordsOf } from "./model.js";

const ICON = (name) => `mods/job-board/${name}.svg`;
// The person's terminal font, as the shipped mods use it. Never a font by name alone: one the
// computer lacks stops the whole App.
const mono = () => settings().font_family ?? "JetBrains Mono";
// Under this width a card's buttons stand under each other.
const NARROW = 380;
// A long section shows this many cards until asked for the rest.
const FEW = 40;

export default class JobBoard extends View {
  init(_props, cx) {
    this.feed = new Feed();
    this.presses = new Presses();
    this.folded = { done: true };
    this.all = {};
    this.open = null; // the card opened: { id, details, error, more }
    this.said = {}; // a line under a card, by its key: { text, tone }
    this.copied = "";
    this.width = 400;
    this.machine = this.findMachine();
    if (checking()) return;
    cx.spawn((cx) => this.follow(cx));
    // The board stops being current by itself when nothing confirms it; ages move on, and while the
    // line is down the age of the whole board does too.
    cx.timer.every(2000, (cx) => {
      if (this.closed) return;
      const now = Date.now();
      const flipped = this.live() !== this.drawnLive;
      if (flipped) this.badge();
      if (window()?.visible === false) return;
      const drawn = now - (this.drawnAt ?? 0);
      if (flipped || drawn >= 30000 || (this.feed.silent(now) && drawn >= 5000)) cx.notify();
    });
  }

  close() {
    this.closed = true;
    setBadge(null);
  }

  /** The board on screen is current: buttons work, the count is known. */
  live() {
    return this.feed.current(Date.now());
  }

  badge() {
    const need = this.feed.need(Date.now());
    if (!this.closed) setBadge(need ? String(need) : null);
  }

  /** The machine this panel's space is on (null: this computer). */
  findMachine() {
    const given = props()?.machine;
    if (given !== undefined) return given;
    const mine = new Set(panes().filter((p) => p.mod === "job-board").map((p) => p.tab));
    const holding = spaces().filter((s) => s.tabs.some((tab) => mine.has(tab.id)));
    // A copy starts when it is first shown, so with several panels it is the shown space's.
    return ((holding.length === 1 ? holding[0] : null) ?? spaces().find((s) => s.active))?.machine ?? null;
  }

  call(args, timeout) {
    const p = props() ?? {};
    const options = { on: this.machine, timeout };
    if (p.board) return exec(p.node ?? "node", [p.board, "panel", ...args.map(String)], options);
    return exec("sh", boardCall(args), options);
  }

  // --- reading the board -------------------------------------------------------------------------

  /** One call after another, each waiting on the board's machine until something changes. */
  async follow(cx) {
    while (!this.closed) {
      const { sig } = this.feed;
      let result = null;
      let error = null;
      try {
        // Not known to be current: ask for an answer now, wait for changes after that.
        const args = ["snapshot", ...(sig ? ["--since", sig, "--wait", this.live() ? WAIT_S : 0] : [])];
        result = await this.call(args, WAIT_LIMIT_MS);
      } catch (e) {
        error = e;
      }
      if (this.closed) return;
      const now = Date.now();
      const changed = result ? this.feed.took(result, now) : this.feed.failed(error, now);
      if (this.feed.sig !== sig) {
        this.presses.settle(this.feed.view, Date.now());
        this.said = {};
        if (this.open) this.load(this.open.id, cx);
      }
      if (changed || this.live() !== this.drawnLive) {
        this.badge();
        cx.notify();
      }
      const pause = this.feed.pause();
      if (pause) await cx.sleep(pause);
    }
  }

  /** The opened card's details; the ones shown stay until the new ones are here. */
  load(id, cx) {
    cx.spawn(async (cx) => {
      let details = null;
      let error = "";
      try {
        const { reply, problem } = readReply(await this.call(["card", id], CALL_LIMIT_MS));
        if (problem) error = problem.text;
        else if (reply.gone) error = "This card isn't on the board any more.";
        else details = reply;
      } catch {
        error = "The card's details couldn't be read: no connection.";
      }
      if (this.open?.id !== id) return;
      this.open = { ...this.open, details: details ?? this.open.details, error };
      cx.notify();
    });
  }

  // --- what a click does ---------------------------------------------------------------------------

  show(card, cx) {
    if (card.id == null) return this.goTo(card, cx);
    this.open = { id: card.id, details: null, error: "", more: false };
    this.load(card.id, cx);
    cx.notify();
  }

  press(card, button, cx) {
    if (!this.live()) return cx.notify();
    const press = this.presses.click(card, button, Date.now());
    delete this.said[card.key];
    cx.notify();
    if (!press) return this.disarmLater(cx);
    cx.spawn(async (cx) => {
      try {
        const { reply, problem } = readReply(await this.call(pressArgs(press), PRESS_LIMIT_MS));
        this.presses.answered(card.key, press.id, problem ? { status: "error", text: problem.text } : reply, Date.now());
      } catch {
        this.presses.dropped(card.key, press.id, Date.now());
      }
      cx.notify();
      this.disarmLater(cx);
    });
  }

  /** An armed button goes back to normal by itself. */
  disarmLater(cx) {
    cx.timer.after(ARMED_MS + 100, (cx) => cx.notify());
  }

  queue(card, cx) {
    cx.spawn(async (cx) => {
      let said;
      try {
        const { reply, problem } = readReply(await this.call(["queue", card.id, "--to", card.queue], CALL_LIMIT_MS));
        if (problem || reply.status !== "ok") said = { text: problem?.text ?? reply.text, tone: "blocked" };
      } catch {
        said = { text: "The connection dropped: look where the card is before trying again.", tone: "blocked" };
      }
      if (!said) return;
      this.said[card.key] = said;
      cx.notify();
    });
  }

  /** Shows the terminal of a card's job, or (`chat`) the coordinator's for an answer in words. */
  goTo(card, cx, chat = false) {
    const target = chat ? { pane: card.chat?.pane } : { pane: card.pane, job: card.job };
    const at = terminalFor({ ...target, machine: this.machine }, terminals(), panes(), spaces().flatMap((s) => s.tabs));
    if (at) return run("agent.focus", { terminal: at });
    const text = chat
      ? card.chat?.pane ? "The coordinator's chat isn't open in this App. Answer in its own window." : `No coordinator to answer: ${card.chat?.error ?? "none is running"}.`
      : "Its job isn't open in this App.";
    this.said[card.key] = { text, tone: "muted" };
    cx.notify();
  }

  copy(what, text, cx) {
    cx.write_to_clipboard(text);
    this.copied = what;
    cx.notify();
    cx.timer.after(1500, (cx) => {
      this.copied = "";
      cx.notify();
    });
  }

  // --- parts -------------------------------------------------------------------------------------------

  tone(t, s) {
    return { working: t.working, blocked: t.blocked, warn: t.muted, done: t.done, idle: t.muted, dim: t.dim, muted: t.muted, head: t.foreground }[s] ?? t.foreground;
  }

  text(value, color, size = 13) {
    return div().min_w(0).max_w_full().whitespace_normal().text_size(size).text_color(color).child(String(value));
  }

  /** A small quiet button: Other…, Copy, Go to its tab. */
  link(id, label, t, onClick, icon = "") {
    return h_flex().id(id).role("button").h(24).px(8).gap(5).flex_none().items_center().rounded(6).text_size(12).text_color(t.muted).cursor_pointer()
      .hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click(onClick)
      .when(Boolean(icon), (el) => el.child(svg(ICON(icon)).size(12).flex_none().text_color(t.muted)))
      .child(label);
  }

  age(card) {
    return card.at ?? (card.since ? this.feed.age(card.since, Date.now()) : "");
  }

  stateChip(card, t) {
    const s = card.state;
    const color = this.tone(t, s.s);
    const since = s.since ? ` · ${this.feed.age(s.since, Date.now())}` : "";
    return h_flex().min_w(0).gap(5).items_center().text_size(11.5).text_color(color)
      .child(div().size(6).flex_none().rounded(3).bg(s.s === "warn" ? t.blocked : color))
      .child(div().min_w(0).truncate().child(`${s.t}${since}`));
  }

  /** The line over a card's title: number, project, state, age. */
  meta(card, t) {
    return h_flex().w_full().gap(8).items_center().text_size(11.5).text_color(t.dim)
      .when(card.id != null, (el) => el.child(div().flex_none().child(String(card.id))))
      .when(Boolean(card.tag), (el) => el.child(div().min_w(0).truncate().text_color(t.muted).child(card.tag)))
      .when(Boolean(card.state), (el) => el.child(this.stateChip(card, t)))
      .child(div().flex_1())
      .child(div().flex_none().child(this.age(card)));
  }

  /** A card's answer buttons, what a press said, and Other…. */
  answers(card, t, where) {
    const now = Date.now();
    const p = this.presses.of(card);
    const live = this.live() && p?.phase !== "sending" && p?.phase !== "sent";
    const narrow = this.width < NARROW;
    const buttons = (card.buttons ?? []).map((b, i) => {
      const armed = this.presses.armed(card, b.label, now);
      const mine = p?.label === b.label && (p.phase === "sending" || p.phase === "sent");
      const [bg, fg, edge] = armed ? [t.blocked, t.background, t.blocked] : b.suggested && (live || mine) ? [t.solid, t.solid_foreground, t.solid] : [t.raised, t.foreground, t.input];
      return h_flex().id(`${where}-b-${card.key}-${i}`).role("button").min_h(30).max_w_full().px(12).py(5).gap(6).items_center().rounded(8).border_1().border_color(edge).bg(bg).text_color(fg).text_size(12.5)
        .when(narrow, (el) => el.w_full())
        .when(live, (el) => el.cursor_pointer().hover((s) => s.opacity(0.88)).on_click((_e, cx) => this.press(card, b, cx)))
        .when(!live && !mine && this.live(), (el) => el.opacity(0.5))
        .when(mine && p.phase === "sending", (el) => el.child(svg(ICON("spinner")).size(12).flex_none().text_color(fg).spin(900)))
        .when(mine && p.phase === "sent", (el) => el.child(svg(ICON("check")).size(12).flex_none().text_color(fg)))
        .child(div().min_w(0).whitespace_normal().child(armed ? `Click again: ${b.label}` : b.label))
        .when(Boolean(b.suggested) && !armed && !mine, (el) => el.child(div().flex_none().text_size(11).opacity(0.7).child("suggested")));
    });
    const armedNow = p?.phase === "armed" && now - p.at < ARMED_MS;
    const line = armedNow ? [p.why === "confirm" ? `${p.text} Click again to go ahead.` : p.text, t.blocked]
      : p?.phase === "sent" ? [p.text, t.done]
      : p?.phase === "unknown" || p?.phase === "failed" ? [p.text, t.blocked]
      : null;
    return v_flex().w_full().gap(8)
      .when(buttons.length > 0, (el) => el.child((narrow ? v_flex() : h_flex().flex_wrap()).w_full().gap(6).children(buttons)))
      .when(Boolean(line), (el) => el.child(this.text(line?.[0], line?.[1], 12)))
      .when(Boolean(card.route) && !line, (el) => el.child(this.text(card.route, t.muted, 12)))
      .child(h_flex().w_full().ml(-8).gap(2).flex_wrap()
        .when(armedNow, (el) => el.child(this.link(`${where}-no-${card.key}`, "Cancel", t, (_e, cx) => { this.presses.cancel(card.key); cx.notify(); })))
        .when(Boolean(card.chat), (el) => el.child(this.link(`${where}-other-${card.key}`, "Other…", t, (_e, cx) => this.goTo(card, cx, true))))
        .when(Boolean(card.job), (el) => el.child(this.link(`${where}-tab-${card.key}`, "Go to its tab", t, (_e, cx) => this.goTo(card, cx)))));
  }

  queueButton(card, t) {
    const live = this.live() && Boolean(card.queue);
    return h_flex().w_full().child(h_flex().id("d-queue").role("button").h(30).px(12).items_center().rounded(8).border_1().border_color(t.input).bg(t.raised).text_size(12.5)
      .when(live, (el) => el.cursor_pointer().hover((s) => s.opacity(0.88)).on_click((_e, cx) => this.queue(card, cx)))
      .child(card.queue === "todo" ? "Back to To do" : "Add to the Queue"));
  }

  saidLine(card, t) {
    const said = this.said[card.key];
    return said ? [this.text(said.text, this.tone(t, said.tone), 12)] : [];
  }

  /** A Waiting or Doing card. */
  card(card, section, t) {
    const waiting = section === "waiting";
    const inset = Math.min(card.depth ?? 0, 3) * 14;
    return div().w_full().pl(inset).child(
      v_flex().w_full().gap(8).p(12).rounded(8).border_1().border_color(waiting ? t.input : t.border).bg(waiting ? t.raised : t.surface)
        .child(v_flex().id(`c-${card.key}`).w_full().gap(4).cursor_pointer().on_click((_e, cx) => this.show(card, cx))
          .child(this.meta(card, t))
          .child(this.text(card.title, t.foreground, 13.5).font_semibold())
          .when(Boolean(card.for), (el) => el.child(this.text(card.for, t.dim, 12)))
          .when(Boolean(card.desc) && waiting, (el) => el.child(this.text(cut(card.desc, 160), t.muted, 12.5)))
          .when(Boolean(card.now), (el) => el.child(this.text(`${card.now?.stale ? "Now (out of date)" : "Now"}: ${card.now?.t}`, t.muted, 12.5)))
          .when(Boolean(card.rounds), (el) => el.child(this.text(card.rounds, t.dim, 12)))
          .children((card.asks ?? []).map((a) => this.text(a, t.foreground, 13).mt(2)))
          .when(Boolean(card.notRun), (el) => el.child(this.text(card.notRun, t.blocked, 12))))
        .when(waiting, (el) => el.child(this.answers(card, t, "l")))
        .when(!waiting && Boolean(card.job), (el) => el.child(h_flex().w_full().ml(-8).child(this.link(`l-tab-${card.key}`, "Go to its tab", t, (_e, cx) => this.goTo(card, cx)))))
        .children(this.saidLine(card, t)));
  }

  /** A Queue, To do or Done card: one row. */
  row(card, t) {
    return v_flex().w_full()
      .child(h_flex().id(`c-${card.key}`).w_full().min_h(30).pl(8 + Math.min(card.depth ?? 0, 3) * 14).pr(8).gap(8).items_center().rounded(6).cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.show(card, cx))
        .child(div().flex_none().min_w(24).text_size(11.5).text_color(t.dim).child(String(card.id ?? "")))
        .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(card.title))
        .when(Boolean(card.state) && this.width >= NARROW, (el) => el.child(div().max_w(150).child(this.stateChip(card, t))))
        .when(Boolean(card.tag) && this.width >= NARROW, (el) => el.child(div().max_w(110).flex_none().truncate().text_size(11.5).text_color(t.dim).child(card.tag)))
        .child(div().flex_none().text_size(11.5).text_color(t.dim).child(this.age(card))))
      .when(Boolean(card.for), (el) => el.child(div().w_full().pl(40).pr(8).pb(4).child(div().w_full().truncate().text_size(11.5).text_color(t.dim).child(card.for))))
      .children(this.saidLine(card, t).map((el) => div().pl(40).pb(6).child(el)));
  }

  section(s, t) {
    const folded = this.folded[s.id] ?? false;
    const cards = s.cards.length > FEW && !this.all[s.id] ? s.cards.slice(0, FEW) : s.cards;
    const big = s.id === "waiting" || s.id === "doing";
    const loud = s.id === "waiting" && s.cards.length > 0;
    return v_flex().w_full().gap(big ? 8 : 2)
      .child(h_flex().id(`s-${s.id}`).role("button").w_full().h(24).gap(6).items_center().text_size(12).font_semibold().text_color(loud ? t.foreground : t.muted).cursor_pointer()
        .on_click((_e, cx) => { this.folded[s.id] = !folded; cx.notify(); })
        .child(svg(ICON(folded ? "right" : "down")).size(11).flex_none().text_color(t.dim))
        .child(s.title)
        .child(div().px(6).rounded(6).text_size(11.5).bg(loud ? t.blocked : t.raised).text_color(loud ? t.background : t.muted).child(String(s.cards.length))))
      .when(!folded && !s.cards.length && s.id === "waiting", (el) => el.child(this.text("Nothing is waiting on you.", t.dim, 12.5).pl(17)))
      .when(!folded, (el) => el.children(cards.map((c) => (big ? this.card(c, s.id, t) : this.row(c, t)))))
      .when(!folded && cards.length < s.cards.length, (el) => el.child(this.link(`all-${s.id}`, `Show all ${s.cards.length}`, t, (_e, cx) => { this.all[s.id] = true; cx.notify(); })));
  }

  // --- one card opened ----------------------------------------------------------------------------------

  block(b, i, t, opened) {
    if (b.k === "gap") return div().h(6);
    if (b.k === "buttons") return this.answers(opened.card, t, "d");
    if (b.k === "queue") return this.queueButton(opened.card, t);
    const color = b.s ? this.tone(t, b.s) : t.foreground;
    const size = b.k === "title" ? 16 : 13;
    const plain = b.runs.every((r) => !r.link && !r.s);
    const words = plain ? null : wordsOf(b.runs);
    const body = plain
      ? this.text(b.runs.map((r) => r.t).join(""), color, size)
      : h_flex().w_full().min_w(0).flex_wrap().gap_x(3.5).text_size(size).text_color(color).children(words.map((w, j) =>
        w.link && isWeb(w.link)
          ? div().id(`u-${i}-${j}`).role("link").min_w(0).max_w_full().whitespace_normal().text_color(t.accent).underline().cursor_pointer().on_click((_e, cx) => cx.open_url(w.link)).child(w.t)
          : div().min_w(0).max_w_full().when(Boolean(w.s), (el) => el.text_color(w.s === "head" ? t.foreground : this.tone(t, w.s))).when(w.s === "head", (el) => el.font_semibold()).child(w.t)));
    if (b.k === "item") return h_flex().w_full().gap(8).items_start().child(div().flex_none().text_size(13).text_color(t.dim).child("•")).child(div().flex_1().min_w(0).child(body));
    return b.k === "title" || b.k === "head" ? body.font_semibold() : body;
  }

  details(t) {
    const { details: d, error, more } = this.open;
    const card = d?.card;
    return v_flex().w_full().gap(6)
      .when(Boolean(error), (el) => el.child(this.text(error, t.blocked)))
      .when(!d && !error, (el) => el.child(this.text("Reading the card…", t.dim)))
      .when(Boolean(d), (el) => el
        .child(this.meta(card, t))
        .children(d.blocks.map((b, i) => this.block(b, i, t, d)))
        // A card that waits without buttons still has Other… and its job's tab.
        .when(d.column === "waiting" && !d.blocks.some((b) => b.k === "buttons"), (el) => el.child(this.answers(card, t, "d")))
        .when(d.column !== "waiting" && Boolean(card.job), (el) => el.child(h_flex().ml(-8).child(this.link("d-tab", "Go to its tab", t, (_e, cx) => this.goTo(card, cx)))))
        .children(this.saidLine(card, t))
        .when(Boolean(d.result), (el) => el
          .child(h_flex().w_full().mt(6).items_center().child(this.text(`Result · ${d.resultAt}`, t.foreground).font_semibold().flex_1())
            .child(this.link("d-copy-result", this.copied === "result" ? "Copied" : "Copy", t, (_e, cx) => this.copy("result", d.result, cx), "copy")))
          .child(v_flex().w_full().p(10).rounded(8).bg(t.raised).font_family(mono()).children(d.result.split("\n").map((l) => this.text(l || " ", t.foreground, 12)))))
        .when(d.links.length > 0, (el) => el
          .child(this.text("Links", t.foreground).font_semibold().mt(6))
          .children(d.links.map((l, i) => h_flex().w_full().gap(4).items_center()
            .child(div().id(`k-${i}`).role("link").flex_1().min_w(0).truncate().text_size(12.5).text_color(t.accent).cursor_pointer().on_click((_e, cx) => isWeb(l.url) && cx.open_url(l.url)).child(l.label || l.url))
            .child(this.link(`kc-${i}`, this.copied === l.url ? "Copied" : "Copy", t, (_e, cx) => this.copy(l.url, l.url, cx), "copy")))))
        .when(d.more.length > 0, (el) => el
          .child(h_flex().ml(-8).mt(6).child(this.link("d-more", more ? "Less" : "More", t, (_e, cx) => { this.open.more = !more; cx.notify(); }, more ? "down" : "right")))
          .when(more, (el) => el.children(d.more.map((b, i) => this.block(b, 1000 + i, t, d))))));
  }

  // --- the panel --------------------------------------------------------------------------------------------

  /** A band under the header: no connection, a problem on the machine, an update. */
  band(id, text, t, color, command) {
    return v_flex().id(id).w_full().flex_none().px(12).py(8).gap(6).border_b_1().border_color(t.border).bg(t.raised)
      .child(h_flex().w_full().gap(8).items_start().child(div().size(7).mt(6).flex_none().rounded(4).bg(color)).child(div().flex_1().min_w(0).child(this.text(text, t.foreground, 12.5))))
      .when(Boolean(command), (el) => el.child(h_flex().w_full().pl(15).gap(4).items_center()
        .child(div().flex_1().min_w(0).truncate().font_family(mono()).text_size(11.5).text_color(t.muted).child(command))
        .child(this.link(`${id}-copy`, this.copied === id ? "Copied" : "Copy", t, (_e, cx) => this.copy(id, command, cx), "copy"))));
  }

  render(_cx) {
    const now = (this.drawnAt = Date.now());
    const live = (this.drawnLive = this.live());
    const t = theme();
    const f = this.feed;
    const silent = f.silent(now);
    const need = f.need(now);
    const where = this.machine ?? "this computer";
    const old = f.okAt ? oldText(now - f.okAt) : "";
    const d = this.open?.details;
    return v_flex().id("job-board").size_full().min_w(0).bg(t.background).text_size(13).text_color(t.foreground)
      .on_size_change((size, cx) => {
        const width = size.width / (Number(settings().zoom) || 1);
        if ((width < NARROW) !== (this.width < NARROW)) cx.notify();
        this.width = width;
      })
      .child(h_flex().w_full().h(40).flex_none().px(12).gap(8).items_center().border_b_1().border_color(t.border)
        .when(!this.open, (el) => el.child(div().flex_none().font_semibold().child(need === null ? "Job board" : need ? `${need} waiting on you` : "Nothing waiting on you")).child(div().flex_1()).child(div().min_w(0).truncate().text_size(12).text_color(t.dim).child(where)))
        .when(Boolean(this.open), (el) => el
          .child(h_flex().ml(-8).child(this.link("back", "Board", t, (_e, cx) => { this.open = null; cx.notify(); }, "back")))
          .child(div().flex_1())
          .when(Boolean(d), (el) => el.child(this.link("d-copy", this.copied === "card" ? "Copied" : "Copy card", t, (_e, cx) => this.copy("card", d.text, cx), "copy")))))
      .when(silent, (el) => el.child(this.band("lost", f.view ? `No connection to ${where}. This board is ${old}; buttons work again when it is back.` : `No connection to ${where}. Trying again…`, t, t.blocked)))
      .when(Boolean(f.problem) && !silent, (el) => el.child(this.band("problem", `${f.problem?.text}${f.view ? ` This board is ${old}.` : ""}`, t, t.blocked, f.problem?.command)))
      .when(live && f.outdated, (el) => el.child(this.band("update", "A newer version of this panel is out. To update it, run on this computer:", t, t.done, INSTALL)))
      .when(live && Boolean(f.view?.noAgents), (el) => el.child(this.band("agents", "Herdr isn't answering on this machine, so which jobs are running isn't known.", t, t.idle)))
      .when(live && Boolean(f.view?.notice), (el) => el.child(this.band("notice", f.view?.notice, t, t.idle)))
      .child(div().flex_1().min_h(0).w_full().child(v_flex().id(this.open ? "card" : "list").size_full().min_h(0).p(12).gap(16).overflow_y_scrollbar()
        .when(!live && Boolean(f.view), (el) => el.opacity(0.6))
        .when(!f.view && !silent && !f.problem, (el) => el.child(this.text("Reading the board…", t.dim)))
        .when(Boolean(this.open), (el) => el.child(this.details(t)))
        .when(!this.open && Boolean(f.view), (el) => el.children(f.view.sections.filter((s) => s.id === "waiting" || s.cards.length > 0).map((s) => this.section(s, t))))));
  }
}
