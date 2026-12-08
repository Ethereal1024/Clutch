// GENERATED FILE — do not edit; edit src/host/ssh-auth.ts and run `npm run build:host`.
// source sha256: 09a78863a9420a341f3e12da2f8b2b1a3cf98c5146a9e5fed25e3f18e7733674

"use strict";
// the credential question: what we offer, what the far side will take, and how it
// ended
//
// Three facts, one author each — which is why this is a module and not three
// inline tests inside the connect:
//
//   1. WHAT WE CAN OFFER is ours: a secret the user typed (or the settings mirror
//      cached), one key file beside ~/.ssh, an agent socket in the environment.
//      `plan` turns those into the queue, in order. ssh2 used to assemble that
//      queue itself — none → password? → publickey → agent → keyboard-interactive
//      (node_modules/ssh2/lib/client.js :836-846) — and walk it to the end: a
//      policy nobody wrote down, nobody could see, and the user only ever met as
//      the far side hanging up.
//
//   2. WHAT THE FAR SIDE WILL ACCEPT is the far side's, and it says so out loud:
//      every USERAUTH_FAILURE carries the list of methods that can continue
//      (RFC 4252 §5.1) and ssh2 hands that very list to `authHandler`
//      (lib/client.js :426-427). `next` prunes our plan with it, so a method the
//      far side has already refused is never asked for twice — being refused is
//      how it tells us, and a second refusal costs one of its tries to learn
//      nothing.
//
//   3. HOW IT ENDED is ssh2's to report, and it reports it in two shapes:
//      `err.level` on the failures it labels, and — for the ones it does not — a
//      DISCONNECT, which it turns into an Error carrying the RFC's numeric reason
//      and no level at all (lib/client.js :333-341). The second shape is the bug
//      this module was written for: sshd answers a spent try budget with
//      packet_disconnect("Too many authentication failures"), i.e. reason 2, so a
//      machine whose ssh-agent offered more keys than the far side would take got
//      an unlabelled Error, the connect called it `unknown`, and the page never
//      asked for the password that would have got in — every retry re-spent the
//      same budget and produced the same non-answer.
//
// A DISCONNECT is not a sentence to be read. It is the far side ENDING THE
// EXCHANGE, and which exchange is a fact the dial already holds: it watched the
// transport handshake complete and authentication not. `phase` carries that, and
// `cut` answers from it, so "Too many authentication failures" is a sentence the
// log and the user may read — never one this code has to parse. The one message
// test left is ssh2's own wording for a key it cannot READ, which it throws out of
// connect() before the far side is ever asked anything.
Object.defineProperty(exports, "__esModule", { value: true });
// A key this machine cannot read: ssh2 refuses to parse it and throws with no
// level (the one failure it does not label), so the wording is the only thing that
// identifies it. It is still a credential question like any other — a passphrase
// is what a user can answer with — which is why it shares the auth code family.
const UNREADABLE_KEY = /Cannot parse privateKey|bad passphrase|Encrypted (private )?OpenSSH key/i;
// What this machine holds, as booleans: the values themselves are the connect's
// (it is the one that reads the mirror, ~/.ssh and the environment) and are only
// ever passed to ssh2. Counting them here is what keeps "we have no password to
// offer" a fact read once instead of a guess re-derived from a failure.
function plan(held) {
    const offers = [];
    if (held && held.secret)
        offers.push("password");
    if (held && held.key)
        offers.push("publickey");
    if (held && held.agent)
        offers.push("agent");
    // "none" answers nothing and can only fail, but it still spends one of the far
    // side's tries — so it is offered only when there is nothing else to offer, and
    // then its one use is RFC 4252's: ask what this account takes. With a credential
    // in hand the first real refusal carries the same method list, for free.
    if (!offers.length)
        offers.push("none");
    // keyboard-interactive is a password by another name (ssh2 answers it with the
    // same secret, tunnel-connect's listener). With no secret there is no answer to
    // give, and answering nothing is not an attempt — it is a try spent on a lie.
    if (held && held.secret)
        offers.push("keyboard-interactive");
    return offers;
}
// The next method to offer, or null when there is nothing left that the far side
// would take. `methodsLeft` is null only for the first call, before the far side
// has said anything.
function next(offers, offered, methodsLeft) {
    for (const method of offers) {
        if (offered.indexOf(method) !== -1)
            continue; // asked once, answered once
        if (methodsLeft && methodsLeft.indexOf(method) === -1)
            continue; // it said no to this one
        return method;
    }
    return null;
}
// ssh2's authHandler, over the plan: return the method to offer now, or false when
// the plan (pruned by the far side's own list) is spent. ssh2 turns that false
// into its "All configured authentication methods failed" — WITH
// `level = "client-authentication"` (lib/client.js :855-861) — which is why the
// classifier below needs no wording for it.
//
// `phase.offered` is the attempt's own record of what it asked, in order: it is
// what the verdict counts ("ended after N attempts") and what the log prints. It
// is the dial's, so the dial resets it per ask.
function handler(offers, phase, say) {
    return (methodsLeft, _partialSuccess, _next) => {
        const method = next(offers, phase.offered, methodsLeft);
        if (!method) {
            if (say)
                say(`nothing left to offer (the far side accepts ${accepted(methodsLeft)})`);
            return false;
        }
        phase.offered.push(method);
        if (say) {
            say(`offering ${method} (${phase.offered.length} of this ask)` +
                (methodsLeft ? `; the far side accepts ${accepted(methodsLeft)}` : ""));
        }
        return method;
    };
}
function accepted(methodsLeft) {
    return methodsLeft && methodsLeft.length ? methodsLeft.join(",") : "nothing it would name";
}
// A DISCONNECT: ssh2 keeps the RFC's reason as the error's `code` and sets no
// `level` (a socket error's `code` is a string errno, so the two cannot be
// confused). ssh2 emits nothing at all for BY_APPLICATION, so every error of this
// shape is the far side ending the connection for its own reasons.
function disconnected(e) {
    return Boolean(e && typeof e.code === "number" && !e.level);
}
// …and it ended the CREDENTIAL exchange when the transport handshake had
// completed and authentication had not. That is the whole test: no wording, no
// method counting, no reading of sshd's prose. Before the handshake a DISCONNECT
// is a fact about the path (a protocol version mismatch, MaxStartups); after
// authentication succeeded it is runtime, and the caller's own wire rules own it.
function cut(e, phase) {
    return disconnected(e) && Boolean(phase && phase.handshook && !phase.authed);
}
// The credential question's own verdict, or null when this failure is not one —
// the caller keeps owning resets, timeouts, the path, and everything after the
// hop is up.
function why(e, phase) {
    const message = String((e && e.message) || e);
    const level = String((e && e.level) || "");
    if (level === "client-authentication")
        return UNREADABLE_KEY.test(message) ? "auth-passphrase" : "auth";
    if (UNREADABLE_KEY.test(message))
        return "auth-passphrase";
    if (cut(e, phase))
        return "auth";
    return null;
}
module.exports = { plan, next, handler, why, cut };
