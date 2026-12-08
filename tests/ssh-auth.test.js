// Standalone checks for the credential-exchange author (ui/ssh-auth.js) and for
// the regression it was written for, end to end through connectTunnel.
//
// Three questions, one author each: what we can offer (plan), what the far side
// will take (next/handler), and how the exchange ended (why/cut). The last one is
// the fix: a host that accepts publickey,password and hangs up with sshd's
// MaxAuthTries — a DISCONNECT, which ssh2 hands over as Error(desc) + the RFC's
// numeric reason and NO level — used to fall through every classifier and be
// reported as `unknown`, so the page never asked for the password that would have
// got in and every retry re-spent the same budget.
//
// Run: node tests/ssh-auth.test.js

"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const Module = require("module");
const { EventEmitter } = require("events");

// the tunnel log and the settings mirror live under HOME
const SCRATCH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "clutch-sshauth-"));
process.env.HOME = SCRATCH_HOME;
if (process.platform === "win32") process.env.USERPROFILE = SCRATCH_HOME;

const { check, summary } = require("./harness");

const sshAuth = require("../ui/ssh-auth");

// ---- 1. what we can offer ----------------------------------------------------
//
// The queue is built from what the machine HOLDS (the connect reads the mirror,
// ~/.ssh and the environment and passes booleans), in the order that gets a
// secret tried before a keyring: a password is one try, an agent is one try per
// identity, and the far side's budget counts tries.

(function plan() {
  const none = sshAuth.plan({ secret: false, key: false, agent: false });
  check(none.length === 1 && none[0] === "none", "holding nothing offers exactly 'none' (the RFC's way to ask what it takes)");

  const secret = sshAuth.plan({ secret: true, key: false, agent: false });
  check(secret[0] === "password", "a secret is offered first");
  check(secret.length === 2 && secret[1] === "keyboard-interactive", "…and keyboard-interactive after it, as the same password by another name");
  check(secret.indexOf("none") === -1, "…and never 'none' as well: it can only fail and still costs a try");

  const keyOnly = sshAuth.plan({ secret: false, key: true, agent: false });
  check(keyOnly[0] === "publickey", "a key alone offers publickey first");
  check(
    keyOnly.indexOf("keyboard-interactive") === -1,
    "…and does NOT offer keyboard-interactive: answering nothing is not an attempt"
  );

  const agentOnly = sshAuth.plan({ secret: false, key: false, agent: true });
  check(agentOnly.length === 1 && agentOnly[0] === "agent", "an agent alone offers agent and nothing else");

  const all = sshAuth.plan({ secret: true, key: true, agent: true });
  check(
    all.join(",") === "password,publickey,agent,keyboard-interactive",
    "everything at once is ordered secret → key → agent → keyboard-interactive (" + all.join(",") + ")"
  );
})();

// ---- 2. what the far side will take -----------------------------------------
//
// ssh2 hands the authHandler the far side's own "methods that can continue" list
// (RFC 4252 §5.1, lib/client.js :426-427). It is null only for the first call,
// before the far side has said anything.

(function next() {
  const offers = ["password", "publickey", "agent", "keyboard-interactive"];
  check(sshAuth.next(offers, [], null) === "password", "first call (no list yet) offers the head of the queue");
  check(
    sshAuth.next(offers, ["password"], ["publickey", "keyboard-interactive"]) === "publickey",
    "a method the far side did not name is skipped without being tried"
  );
  check(
    sshAuth.next(offers, ["password", "publickey"], ["keyboard-interactive"]) === "keyboard-interactive",
    "…and the one it did name is taken"
  );
  check(sshAuth.next(offers, ["password"], null) === "publickey", "a method already offered is never offered twice");
  check(sshAuth.next(offers, offers, null) === null, "a spent queue has nothing left");
  check(
    sshAuth.next(["agent"], [], ["publickey", "password"]) === null,
    "nothing in the queue is acceptable to the far side: nothing to try (no try spent to learn it)"
  );
})();

// ---- 3. the handler ssh2 calls ----------------------------------------------

(function handler() {
  const said = [];
  const phase = { ident: false, handshook: false, authed: false, offered: [] };
  const h = sshAuth.handler(["publickey", "agent"], phase, (line) => said.push(line));

  check(h(null, null, () => {}) === "publickey", "the handler answers with the method to offer now");
  check(
    h(["agent"], null, () => {}) === "agent",
    "…then prunes with the far side's list (publickey refused, agent still allowed)"
  );
  check(h(["agent"], null, () => {}) === false, "…and answers false once the plan is spent, which is how ssh2 is told to stop");
  check(
    phase.offered.join(",") === "publickey,agent",
    "the attempt's own record is what it asked, in order (" + phase.offered.join(",") + ")"
  );
  check(
    said.some((l) => /offering publickey/.test(l)) && said.some((l) => /nothing left to offer/.test(l)),
    "…and the log says what was offered and when nothing was left"
  );

  const nothing = { offered: [] };
  check(
    sshAuth.handler(["none"], nothing, null)(null, null, () => {}) === "none",
    "with nothing held, the one offer is 'none'"
  );
})();

// ---- 4. how it ended ---------------------------------------------------------
//
// Every case here is a shape ssh2 or the socket really produces, and NOT ONE of
// them is recognised by its sentence except the unreadable-key one (which ssh2
// throws before the far side is asked anything).

(function why() {
  const handshook = { ident: true, handshook: true, authed: false, offered: [] };
  const authed = { ident: true, handshook: true, authed: true, offered: [] };
  const beforeHandshake = { ident: false, handshook: false, authed: false, offered: [] };

  const disconnect = (reason) => Object.assign(new Error("Too many authentication failures"), { code: reason });

  check(sshAuth.cut(disconnect(2), handshook) === true, "a DISCONNECT between handshake and ready is a cut of the credential exchange");
  check(
    sshAuth.why(disconnect(2), handshook) === "auth",
    "…and classifies as auth — the regression: sshd's MaxAuthTries is a credential answer"
  );
  check(sshAuth.cut(disconnect(2), beforeHandshake) === false, "the same DISCONNECT before the handshake is not one");
  check(sshAuth.cut(disconnect(2), authed) === false, "…nor is it one after authentication succeeded (that is runtime)");
  check(sshAuth.why(disconnect(2), beforeHandshake) === null, "…and the classifier says so by staying out of it");
  check(
    sshAuth.cut(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }), handshook) === false,
    "a socket reset is not a DISCONNECT: its code is a string errno, not the RFC's reason"
  );

  const labelled = Object.assign(new Error("All configured authentication methods failed"), {
    level: "client-authentication",
  });
  check(sshAuth.why(labelled, handshook) === "auth", "ssh2's own 'all methods failed' is auth, read from its level");

  const unreadable = new Error("Cannot parse privateKey: Encrypted private OpenSSH key detected, but no passphrase given");
  check(
    sshAuth.why(unreadable, beforeHandshake) === "auth-passphrase",
    "a key this machine cannot read is auth-passphrase, so the prompt asks for one"
  );
  check(
    sshAuth.why(
      Object.assign(new Error("bad passphrase"), { level: "client-authentication" }),
      beforeHandshake
    ) === "auth-passphrase",
    "…even when ssh2 labels it (one code, one prompt)"
  );

  check(
    sshAuth.why(new Error("All configured authentication methods failed"), handshook) === null,
    "the bare sentence is NOT the classifier's business: ssh2 always labels that one, and prose is not a signal"
  );
  check(
    sshAuth.why(Object.assign(new Error("Timed out while waiting for handshake"), { level: "client-timeout" }), beforeHandshake) === null,
    "a handshake timeout stays the caller's (not a credential question)"
  );
})();

// ---- 5. end to end: the host that hung up mid-exchange -----------------------
//
// A fake ssh2 that behaves like the library: it reports the transport handshake,
// lets the authHandler pick the first method with no list from the far side yet,
// and then — the try budget spent — emits a DISCONNECT the way ssh2 builds it
// (lib/client.js :333-341): Error(desc) + numeric reason, no level. The pool of
// credentials is this machine's: a key file in the scratch HOME, an agent socket
// only when the case says so.

fs.mkdirSync(path.join(SCRATCH_HOME, ".ssh"), { recursive: true });
fs.writeFileSync(path.join(SCRATCH_HOME, ".ssh", "id_ed25519"), "-----BEGIN OPENSSH PRIVATE KEY-----\nfake\n-----END OPENSSH PRIVATE KEY-----\n");
delete process.env.SSH_AUTH_SOCK; // no agent unless the case asks for one

class FakeClient extends EventEmitter {
  constructor() {
    super();
    FakeClient.last = this;
  }
  connect(opts) {
    this.opts = opts;
    FakeClient.lastOpts = opts;
    if (FakeClient.behavior === "disconnect-only") {
      // the far side hangs up before the transport handshake ever completed
      process.nextTick(() => this.emit("error", FakeClient.disconnect()));
      return;
    }
    if (FakeClient.behavior !== "maxauthtries") return;
    process.nextTick(() => {
      this.emit("handshake", {});
      // ssh2 asks the handler for the first method with curAuthsLeft = null
      // (:1069-1073) and sends what it RETURNS; what that was is this case's
      // whole question.
      FakeClient.offers.push(opts.authHandler(null, null, () => {}));
      process.nextTick(() => this.emit("error", FakeClient.disconnect()));
    });
  }
  exec(cmd, cb) {
    process.nextTick(() => cb(new Error("mock exec unavailable")));
  }
  end() {}
}

// sshd's answer to a spent try budget: packet_disconnect("Too many authentication
// failures"), i.e. SSH_DISCONNECT_NO_MORE_AUTH_METHODS_AVAILABLE = 2
FakeClient.disconnect = () =>
  Object.assign(new Error("Too many authentication failures"), { code: 2 });
FakeClient.offers = [];
FakeClient.behavior = "maxauthtries";
FakeClient.lastOpts = null;

const ssh2Path = require.resolve("ssh2", { paths: [path.join(__dirname, "..", "ui")] });
const fakeMod = new Module(ssh2Path);
fakeMod.filename = ssh2Path;
fakeMod.loaded = true;
fakeMod.exports = { Client: FakeClient };
require.cache[ssh2Path] = fakeMod;

const { connectTunnel, stopTunnel } = require("../ui/ssh-tunnel");
const { saveSshSecret, getSshSecret } = require("../ui/settings-mirror");

(async () => {
  // 5a. no secret held (a key is, the agent is not): the queue never reaches a
  //     password, sshd spends its budget on the key, and the verdict has to (a)
  //     be auth-class, so the page asks for one, and (b) say what the next
  //     attempt does differently.
  FakeClient.offers.length = 0;
  const noSecret = await connectTunnel({ host: "pw.example", user: "alice", port: 22 });
  check(noSecret.ok === false, "a host that hangs up mid-exchange still fails the connect");
  check(
    FakeClient.offers[0] === "publickey",
    "with no secret the first method offered is the key, not a password (" + FakeClient.offers[0] + ")"
  );
  check(noSecret.code === "auth", "…and the verdict's CODE is auth, which is what makes the page prompt (" + noSecret.code + ")");
  check(
    /ended the exchange after 1 attempt of ours \(publickey\)/.test(noSecret.error || ""),
    "the sentence counts the attempt's own offers: " + noSecret.error
  );
  check(
    /before it would take a secret at all/.test(noSecret.error || ""),
    "…and says the exchange never got as far as a secret"
  );
  check(
    /next attempt asks for a password/.test(noSecret.error || ""),
    "…and what the next attempt will do about it"
  );

  // 5b. WITH a cached secret the queue starts at the password — and a secret that
  //     was refused before the far side hung up is a stale secret: it has to go,
  //     or the next attempt re-offers it and earns the same disconnect.
  saveSshSecret("pw2.example", "alice", "22", "stale-pass");
  FakeClient.offers.length = 0;
  const withSecret = await connectTunnel({ host: "pw2.example", user: "alice", port: 22 });
  check(withSecret.ok === false, "the cached-secret case fails the same way");
  check(
    FakeClient.offers[0] === "password",
    "with a secret in hand the first method offered IS the password (" + FakeClient.offers[0] + ")"
  );
  check(FakeClient.lastOpts.tryKeyboard === true, "…and keyboard-interactive is switched on to answer with the same value");
  check(withSecret.code === "auth", "…the verdict is auth-class too");
  check(
    /the secret having already been refused/.test(withSecret.error || ""),
    "…and the sentence says the secret was tried and refused, not that we never got to one"
  );
  check(getSshSecret("pw2.example", "alice", "22") === "", "…and the refused cached secret is dropped");

  // 5c. the phase is per dial: a DISCONNECT on a wire with no handshake behind it
  //     is not a credential answer, so nothing is dropped and nothing is prompted.
  saveSshSecret("pw3.example", "alice", "22", "kept-pass");
  FakeClient.behavior = "disconnect-only";
  const noHandshake = await connectTunnel({ host: "pw3.example", user: "alice", port: 22 });
  check(noHandshake.ok === false && noHandshake.code !== "auth", "a DISCONNECT before the handshake is not auth-class (" + noHandshake.code + ")");
  check(getSshSecret("pw3.example", "alice", "22") === "kept-pass", "…so the cached secret is kept");

  await stopTunnel();
  summary("ssh-auth", "the credential queue is written down, pruned by the far side's own list, and a disconnect is read as one");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
