// "Who holds this .clc?" as a lookup, not a guess. The lock record names a
// session (agent/core/project_lock.py OWNER_FIELDS `session`), this client knows
// which session each of its tabs is bound to (host-core's windowBackends), and
// claimOwner() is the join of the two. Everything a bystander would rather use —
// pid, start tick, hostname, port — is absent from the function by design, and
// the checks below prove it stays that way: the port case in particular LOOKS
// like identity and is not (the OS reuses ports, so a stale record and a fresh
// session can share one).
//
// Run: node tests/claim-owner.test.js
const fs = require("fs");
const path = require("path");
const { check, summary } = require("./harness.js");
const { claimOwner } = require("../ui/claim-owner.js");

// a record as agent/core/project_lock.py writes it: the holder's own identity
// (pid/host/start), when it took the file, and the session that took it
const record = (extra = {}) =>
  Object.assign(
    {
      v: 1,
      project: "/tmp/a.clc",
      lock_path: "/tmp/clutch-aaaa.lock",
      pid: 4242,
      host: "this-machine",
      since: 1796398040.5,
      starttime: "12345",
      port: 19400,
    },
    extra
  );
// what the caller projects out of windowBackends: one per live binding
const bound = (session, slot = "") => ({ session, slot });

const SHAPE = ["holder", "session", "slot"];

function main() {
  // ---- 1. the surface: one function, in and out ----
  {
    const surface = Object.keys(require("../ui/claim-owner.js")).sort();
    check(JSON.stringify(surface) === JSON.stringify(["claimOwner"]), "the module exports claimOwner and nothing else");
    check(typeof claimOwner === "function", "claimOwner is a function");

    const mine = claimOwner(record({ session: "s-1" }), [bound("s-1")]);
    check(JSON.stringify(Object.keys(mine).sort()) === JSON.stringify(SHAPE), "the answer is exactly {holder, session, slot}");
  }

  // ---- 2. two words, and neither of them is about strangers ----
  {
    const answers = [
      claimOwner(record({ session: "s-1" }), [bound("s-1")]),
      claimOwner(record({ session: "s-1" }), []),
      claimOwner(record(), [bound("s-1")]),
      claimOwner(null, [bound("s-1")]),
      claimOwner(undefined, undefined),
      claimOwner("nonsense", [bound("s-1")]),
    ];
    check(
      answers.every((a) => a.holder === "mine" || a.holder === "unknown"),
      "a holder is 'mine' or 'unknown' — never 'another', 'elsewhere', 'foreign'"
    );
    check(answers.filter((a) => a.holder === "mine").length === 1, "and exactly the matching record is mine");
  }

  // ---- 3. a session of mine, by name ----
  {
    const a = claimOwner(record({ session: "s-abc123" }), [bound("s-abc123", "tab-2")]);
    check(a.holder === "mine", "the record's session is a session this client is bound to → mine");
    check(a.session === "s-abc123", "and the name is the record's own word");
    check(a.slot === "tab-2", "and it names WHICH of my tabs, so the caller can say whose work it is");

    // where it runs is not part of who it is: a remote binding answers the same
    const remote = claimOwner(record({ session: "s-abc123", claim_host: "far" }), [
      Object.assign(bound("s-abc123", "tab-1"), { remote: true, executor: "box" }),
    ]);
    check(remote.holder === "mine", "a session of mine on another machine is still mine (the claim_host is not consulted)");

    // several tabs, one match
    const two = claimOwner(record({ session: "s-2" }), [bound("s-1", "tab-1"), bound("s-2", "tab-2"), bound("s-3", "tab-3")]);
    check(two.holder === "mine" && two.slot === "tab-2", "with several bindings the matching one wins, by name");
  }

  // ---- 4. doubt stays doubt, and says only what it was told ----
  {
    const stranger = claimOwner(record({ session: "s-zzz" }), [bound("s-1")]);
    check(stranger.holder === "unknown", "a session this client is not bound to is unknown — the client cannot say whose it is");
    check(stranger.session === "s-zzz", "the record's word is echoed (the caller may show it)");
    check(stranger.slot === null, "but no slot is invented for it");

    const nameless = claimOwner(record(), [bound("s-1")]);
    check(nameless.holder === "unknown", "a record that names no session (an older holder) is unknown");
    check(nameless.session === null, "and it echoes no name at all");

    for (const empty of ["", null, undefined, 0, 42, {}, []]) {
      const a = claimOwner(record({ session: empty }), [bound(0, "tab-1")]);
      check(a.holder === "unknown" && a.session === null, `a non-name (${JSON.stringify(empty)}) is not a name`);
    }

    const nothingKnown = claimOwner(record({ session: "s-1" }), null);
    check(nothingKnown.holder === "unknown", "no bindings at all (a client that has not claimed yet) is unknown, not 'mine'");
    check(claimOwner(record({ session: "s-1" }), "s-1").holder === "unknown", "a list of strings is not a list of bindings");
    check(
      claimOwner(record({ session: "s-1" }), [null, 7, { slot: "tab-1" }, "s-1", bound("s-1", "tab-9")]).slot === "tab-9",
      "junk entries are skipped, the real binding still answers"
    );
    check(claimOwner(record({ session: "s-1" }), [bound("s-1", 7)]).slot === "", "a non-string slot degrades to the default slot");
  }

  // ---- 5. THE TRAP: the port matches, and that means nothing ----
  {
    const samePort = claimOwner(record({ session: "s-other", port: 19400 }), [
      Object.assign(bound("s-mine", "tab-1"), { port: 19400 }),
    ]);
    check(samePort.holder === "unknown", "a shared port is not an identity: the OS hands the number to the next listener");
    check(samePort.session === "s-other", "and the record's name is still the name");

    const noRecordPort = claimOwner(record({ session: "s-mine" }), [bound("s-mine", "tab-1")]);
    check(noRecordPort.holder === "mine", "while the name alone is enough (no port, no pid, no host needed)");

    // a record with nothing BUT pid/host/port is a pre-session record
    const old = claimOwner({ pid: 4242, claim_pid: 4242, claim_host: "this-machine", port: 19400, starttime: "12345", host: "h" }, [
      Object.assign(bound("s-mine", "tab-1"), { port: 19400 }),
    ]);
    check(old.holder === "unknown", "pid + start tick + port with no session name is still unknown");
  }

  // ---- 6. pure: it reads no bytes, takes no clock, changes nothing ----
  {
    const source = fs.readFileSync(path.join(__dirname, "..", "ui", "src", "host", "claim-owner.ts"), "utf8");
    check(!/\brequire\s*\(\s*["'](fs|path|child_process|os|net|http)["']/.test(source), "it requires no fs / proc / network module");
    check(!/Date\.now|new Date|performance\.now/.test(source), "it reads no clock: the answer does not decay with time");
    // (the CALLS, not the words: the file's comments name pid/hostname/port to
    // explain why they are not consulted — a scan that forbade the words would
    // forbid the reason)
    check(
      !/os\.hostname\s*\(|procstat\.\w+\s*\(|readFileSync\s*\(|existsSync\s*\(|process\.pid/.test(source),
      "it asks no kernel and reads no file: the client's own record is the whole input"
    );

    const rec = record({ session: "s-1" });
    const known = [bound("s-1", "tab-1")];
    const before = JSON.stringify([rec, known]);
    claimOwner(rec, known);
    check(JSON.stringify([rec, known]) === before, "the inputs are not mutated");

    const frozen = claimOwner(Object.freeze(record({ session: "s-2" })), Object.freeze([Object.freeze(bound("s-2", "tab-1"))]));
    check(frozen.holder === "mine", "and it works on frozen inputs (no hidden second store)");
  }

  summary("claim-owner: whose lock is this, by lookup");
}

main();
