"use strict";

// What a forward whose far side was REAPED must not be able to do.
//
// Field report, 0.2.13 on a real phone: the app was frozen long enough for the
// far session's 120 s lease to lapse, so the supervisor dropped the session and
// the forward's far end with it. When the phone came back, the next write into
// that forward met EPIPE — and a stream that has no 'error' listener THROWS the
// event at the process. The request's own socket was left open with nothing
// reading it, and the log had no sentence about either: the same class of defect
// as "a request racing the teardown throws from the connection handler", one
// layer down.
//
// Both forwards in this tree are `sock.pipe(stream).pipe(sock)` — a pipe does not
// own its ends, so it cannot end them. ui/src/host/tunnel-net.ts's joinSocket
// pipes AND wires both, and both call sites use it. All three facts are checked
// here: the function is driven from the real source (sliced, not paraphrased),
// and the built host files are read to prove no site went back to a bare pipe.
//
// Run: node tests/join-socket-test.js

const fs = require("fs");
const path = require("path");
const { check, summary, slicer, runnableSnippet } = require("./harness.js");

const ROOT = path.join(__dirname, "..");
const NET_SRC = fs.readFileSync(path.join(ROOT, "ui", "src", "host", "tunnel-net.ts"), "utf8");
const NET = fs.readFileSync(path.join(ROOT, "ui", "tunnel-net.js"), "utf8");

// ---- 1. the real function, driven ----
const JOIN_SRC = slicer(NET_SRC).fnBody("joinSocket");
check(/function joinSocket\(sock, stream\)/.test(JOIN_SRC),
  "the runner found joinSocket in ui/src/host/tunnel-net.ts — no paraphrase to drift from it");
check(/\.pipe\(stream\)\.pipe\(sock\)/.test(JOIN_SRC),
  "it is the pipe the forwards already had (both directions), not a replacement for it");
const joinSocket = (0, eval)(runnableSnippet("(function () {" + JOIN_SRC + "\nreturn joinSocket;\n})()"));
check(typeof joinSocket === "function", "the function itself was sliced out of the source and is what runs below");

const { EventEmitter } = require("events");

// the least a socket has to be for this: an EventEmitter that pipes and destroys
class End extends EventEmitter {
  constructor(name) {
    super();
    this.name = name;
    this.destroyed = false;
    this.pipedTo = null;
  }
  pipe(to) {
    this.pipedTo = to;
    return to;
  }
  destroy() {
    this.destroyed = true;
  }
}

let sock = new End("sock");
let stream = new End("stream");
joinSocket(sock, stream);
check(sock.pipedTo === stream && stream.pipedTo === sock,
  "the two ends are piped together in both directions: the request's bytes go out, the answer's come back");

// the field failure: the far side is reaped, and the write that finds out is an
// 'error' EVENT on the stream — the request never sees a callback
sock = new End("sock");
stream = new End("stream");
joinSocket(sock, stream);
stream.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
check(sock.destroyed && stream.destroyed,
  "an EPIPE from the reaped far side destroys BOTH ends — the request fails on its own socket instead of throwing the event at the host process");

// and the ordinary case: the local request finishes, the far channel has nothing
// left to say, and neither end is left open
sock = new End("sock");
stream = new End("stream");
joinSocket(sock, stream);
sock.emit("close");
check(sock.destroyed && stream.destroyed, "a local socket that closes takes its far channel with it — no forward outlives its request");

// a listener on the socket's own error must not change the rule, and neither may
// an end that answers without complaints
sock = new End("sock");
stream = new End("stream");
let surfaced = 0;
joinSocket(sock, stream);
sock.on("error", () => surfaced++);
stream.emit("close");
check(sock.destroyed && stream.destroyed && surfaced === 0,
  "a channel that closes first is not an error to report: the socket dies quietly, which is what the waiting request sees");

// ---- 2. both forwards were moved onto it ----
for (const name of ["tunnel-lifecycle", "tunnel-connect"]) {
  const built = fs.readFileSync(path.join(ROOT, "ui", name + ".js"), "utf8");
  check(/joinSocket\(sock, stream\);/.test(built),
    `ui/${name}.js joins its socket and its channel through joinSocket`);
  check(!/sock\.pipe\(stream\)\.pipe\(sock\)/.test(built),
    `…and no bare pipe is left in ui/${name}.js: a forward with no error listener is the crash this replaced`);
}
check(/joinSocket,/.test(NET.slice(NET.indexOf("module.exports"))),
  "and both call sites can reach it: the helper is on tunnel-net's own surface, the module they already take their socket plumbing from");

summary("join-socket");
