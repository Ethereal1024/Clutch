"use strict";

// A message typed into a turn that is still open.
//
// The bug this pins: `run(task)` on a log whose last turn never closed dropped
// `task` on the floor and drove the turn it found. The words reached nothing, no
// `user_message` line was written, and the page's composer — which empties ONLY
// when the log has the row (render-events.ts's outbox) — kept them forever. The
// field report: "ui 发不出用户消息，agent 还在动，输入框的文字也不消失", and it
// showed up in SOME sessions because the dangling turn lives in that session's
// own .clc: a run that failed, an app killed mid-turn, a tab nobody came back to.
//
// The fix is a rule, not a timeout: a typed message is never discarded. It JOINS
// the open turn as one `user_message` line — which is what the fold already reads
// as part of the turn, what the page already draws mid-run, and what hands the
// words to the model. Nothing here closes a turn the reader did not close.
//
// Run: node tests/open-turn-send-test.js

const fs = require("fs");
const path = require("path");
const { check, summary } = require("./harness.js");
const { createRun } = require("../ui/run.js");
const { foldRun } = require("../ui/run-state.js");
const { createDerive } = require("../ui/context.js");

const ROOT = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

// ---- the log as the loop sees it: one array, appended to, read back ----
function store(events = []) {
  const log = events.slice();
  return {
    log,
    read: async () => log.slice(),
    append: async (ev) => {
      log.push(ev);
      return { ...ev, log_offset: log.length - 1 };
    },
    types: () => log.map((e) => e.type),
    users: () => log.filter((e) => e.type === "user_message").map((e) => e.content),
  };
}

// The real derivation (ui/context.js), so "the words reached the model" is a
// statement about the messages a turn is actually asked with, not about a stub.
function ports(s, over = {}) {
  const derive = createDerive({ mode: "work" });
  return {
    read: s.read,
    append: s.append,
    derive,
    model: async () => ({ content: "answered", toolCalls: [], finishReason: "stop" }),
    runTool: async () => ({ content: "ok", isError: false, diff: "" }),
    text: (key) => `note:${key}`,
    shouldCompact: async () => false,
    compact: async () => false,
    ...over,
  };
}

const user = (content) => ({ type: "user_message", content });
const said = (content, tool_calls = []) => ({ type: "assistant_message", content, tool_calls, reasoning: "" });
const call = (id, name = "run_command") => ({
  type: "tool_call",
  name,
  arguments: "{}",
  tool_call_id: id,
  ui: {},
  path_arg: "",
});

// The messages the model was handed contain this text in a user turn.
function askedWith(asked, text) {
  return asked.some(
    (m) => m && m.role === "user" && typeof m.content === "string" && m.content.includes(text)
  );
}

async function main() {
  // ---- 1. the report, reproduced: a dangling turn ate the typed message ----
  {
    // A turn that never closed: the task, one assistant line, no final.
    const s = store([user("old task"), said("working on it")]);
    check((await createRun(ports(s)).state()).phase === "open", "the log holds an open turn (the shape the field session had)");

    let asked = null;
    const run = createRun(
      ports(s, {
        model: async ({ messages }) => {
          asked = messages;
          return { content: "here is the new answer", toolCalls: [], finishReason: "stop" };
        },
      })
    );
    const out = await run.run("  read the second log  ");

    check(
      s.types().join(",") === "user_message,assistant_message,user_message,assistant_message,final",
      `the typed message is a line on the log, and the turn still closes once (${s.types().join(",")})`
    );
    check(s.users()[1] === "read the second log", "exactly what was typed (trimmed), as its own user_message record");
    check(askedWith(asked, "read the second log"), "…and the model is asked WITH those words: the agent really receives it");
    check(out.did === "final" && out.status === "completed", "the turn the message joined is the turn that ends");
    const fold = foldRun(s.log);
    check(fold.phase === "idle", "and it does end: the next message meets an idle log again");
    check(
      s.users().length === 2,
      "no second turn was opened behind the reader's back: the opening line is still the turn's own"
    );
  }

  // ---- 2. no message: a continuation is still just a drive ----
  {
    // The log already holds a durable answer whose final never landed, so the
    // fold's next step is to close the turn with that sentence — the point here
    // is what an EMPTY task does NOT do: write anything of its own.
    const s = store([user("old task"), said("working on it")]);
    let askedCount = 0;
    const run = createRun(
      ports(s, {
        model: async () => {
          askedCount += 1;
          return { content: "carried on", toolCalls: [], finishReason: "stop" };
        },
      })
    );
    const out = await run.run("");
    check(askedCount === 0 && out.did === "final", "an empty task continues the open turn, exactly as before");
    check(out.summary === "working on it", "the sentence the log already holds is the one that closes it");
    check(
      s.types().join(",") === "user_message,assistant_message,final",
      "a continuation writes no user_message: the log's own task is what opens the turn"
    );
  }

  // ---- 3. an open turn waiting on a tool: the message joins, the call still runs ----
  {
    const s = store([user("old task"), said("", [call("c1")])]);
    let toolRan = 0;
    let asked = null;
    const run = createRun(
      ports(s, {
        runTool: async () => {
          toolRan += 1;
          return { content: "ok", isError: false, diff: "" };
        },
        model: async ({ messages }) => {
          asked = messages;
          return { content: "done now", toolCalls: [], finishReason: "stop" };
        },
      })
    );
    await run.run("stop after this one");
    check(toolRan === 1, "the call the turn left unanswered still runs (the fold is the authority on the next step)");
    check(askedWith(asked, "stop after this one"), "…and the typed message is in the ask that follows it");
    check(s.types().slice(-2).join(",") === "assistant_message,final", "the turn closes on the model's answer");
  }

  // ---- 4. a typed message is a new intent: a Stop that never got its step does not eat it ----
  {
    const s = store([user("old task"), said("working on it")]);
    const run = createRun(ports(s));
    run.stop(); // the intent is recorded; nothing steps it
    const out = await run.run("try again");
    check(out.status === "completed", "the message revives the turn instead of being closed as cancelled");
    check(
      !s.log.some((e) => e.type === "final" && e.status === "aborted"),
      "no aborted final was written over the reader's new instruction"
    );
    check(s.users()[1] === "try again", "and the words are on the log either way");
  }

  // ---- 5. the journal says what happened: the turn was stepped, not re-opened ----
  {
    const s = store([user("old task"), said("working on it")]);
    const emits = [];
    const journalFor = () => ({
      writer: (author) => ({ emit: (value, o) => emits.push({ author, value, cause: (o && o.cause) || null }) }),
    });
    const run = createRun(ports(s, { journalFor }));
    await run.run("one more thing");
    const openings = emits.filter((e) => e.value === "opened");
    const fromUser = emits.filter((e) => e.cause === "user_message");
    check(emits.every((e) => e.author === "loop"), "the turn channel still has one author");
    check(openings.length === 0, "a message into an open turn is not a second turn: no `turn:opened`");
    check(
      fromUser.length === 1 && fromUser[0].value === "stepped",
      `the line is a step of the turn it joined (${JSON.stringify(fromUser)})`
    );
    check(emits[emits.length - 1].value === "closed", "and the turn still closes with the final's own status");
    check(emits[emits.length - 1].cause === "final", "…naming the closer it was");
  }

  // ---- 6. opening a turn on top of an open one is still refused ----
  {
    const s = store([user("old task"), said("working on it")]);
    const run = createRun(ports(s));
    let err = null;
    try {
      await run.start("second task");
    } catch (e) {
      err = e;
    }
    check(err && /already open/.test(err.message), "start() still refuses: one turn is one run, never two");
    check(s.users().length === 1, "and the refusal wrote nothing");
    check(s.users()[0] === "old task", "the log is untouched by it");
  }

  // ---- 7. the wiring that makes the page clear its box ----
  {
    const main = read("ui/src/host/main.ts");
    check(
      !/the task is ignored/.test(main),
      "the host no longer documents a typed task as ignored on an open turn"
    );
    check(
      /run\.run\(task\)/.test(main) && /run:run/.test(main),
      "run:run is still the one door the composer's send goes through"
    );

    const src = read("ui/src/host/run.ts");
    const runBody = src.slice(src.indexOf("async function run(task)"), src.indexOf("// Ask the open turn to stop"));
    check(/await put\(\{ type: "user_message", content: asked \}\)/.test(runBody),
      "the loop writes the message the reader typed as the log's own record");
    check(/stopped = false;/.test(runBody), "and a typed message clears the stop intent it answers");
    check(
      /if \(!asked\) \{\s*throw new TypeError\("run\.run: a task is required when no turn is open"\);/.test(runBody) &&
        /else if \(asked\) \{[\s\S]*?await put\(\{ type: "user_message", content: asked \}\)/.test(runBody),
      "the fold's two answers are both handled: idle opens a turn, open joins it — neither discards the words"
    );

    const page = read("ui/src/renderer/render-events.ts");
    const atActive = page.indexOf('e.code === "run_active"');
    const activeBranch = page.slice(atActive, page.indexOf("return;", atActive));
    check(
      /notice\(/.test(activeBranch),
      "the one refusal that writes no row says so: a message that did not join the drive is never silent"
    );
    const events = read("ui/src/renderer/stream-events.ts");
    check(/noteUserMessage\(ev\.content\);/.test(events),
      "and the composer still empties on the row the log delivered, not on the click");
  }

  summary("open-turn-send: a message typed into a turn that never closed");
}

main();
