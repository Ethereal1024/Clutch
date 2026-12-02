// The page's one door onto ~/.clutch/settings.json.
//
// Three readers in this page answered a question about that FILE out of a
// localStorage copy: the status bar's model (status-bar.ts), the components
// panel's "reads are sent under X" (components-panel.ts), and the save itself
// (settings.ts). The copy is this window's memory of the last save IT made, and it
// is wrong in three ways the page cannot see from where it stands — another window
// (or a text editor) wrote the file since, the save was refused and the copy was
// written anyway, and on a phone HOME is the app's filesDir, where the copy and the
// file are not even about the same settings. The file is what the next session, the
// loop and the LLM proxy actually read; it is the thing to ask.
//
// So there is exactly one ask (`clutchSettings.read`, host side describeSettings)
// and its answer is cached here. Everything else reads this cache and repaints when
// it is replaced; nothing else asks the file, and nothing else may claim to know
// what it holds before it has answered.
//
// What is deliberately NOT here: a second source of truth for the knobs. The cache
// is the last answer and nothing writes it except an answer from the host — a save
// updates it from the FILE's own reply (noteHostSettings, called only after the host
// said it wrote), never from the values the page typed.

export type HostSettings = {
  base_url: string;
  model: string;
  reasoning_effort: string;
  api_protocol: string;
  source_mirror: string;
  // net-fetch's mirrorPrefix() answers the environment FIRST: when this is set it is
  // the mirror every read goes through, whatever the file says
  source_mirror_env: string;
  api_key_set: boolean;
  // false = this machine has never been configured. Different from a file that
  // cannot be read, which does not come back as an answer at all (see `failure`)
  exists: boolean;
};

let answer: HostSettings | null = null; // the last answer from the file, or null
let failure = ""; // why the file could not be read, "" when it could
let asked: Promise<HostSettings | null> | null = null; // the ask in flight, shared
const listeners: ((s: HostSettings | null) => void)[] = [];

// The file's last answer, or null before the first one (and after a read that
// failed). A caller that gets null has to say "I do not know yet" — it may not
// substitute the copy and call it the answer.
export function hostSettings(): HostSettings | null {
  return answer;
}

// Why the last read failed (an unreadable settings.json, a bridge that cannot be
// asked), "" when the file answered. Same information a rejected fetch carries,
// kept where a synchronous painter can reach it.
export function hostSettingsFailure(): string {
  return failure;
}

function notify() {
  for (const cb of listeners.slice()) {
    try {
      cb(answer);
    } catch (e) {
      /* a repaint may not break the door */
    }
  }
}

// Repaint when the file's answer changes. Returns the unsubscribe, in the shape
// the rest of this page's subscriptions use.
export function onHostSettings(cb: (s: HostSettings | null) => void) {
  listeners.push(cb);
  return () => {
    const i = listeners.indexOf(cb);
    if (i >= 0) listeners.splice(i, 1);
  };
}

// Ask the file. `force` asks again after an answer is already here (a save, a heal,
// a pane the user just opened); without it a known answer is reused and a second
// caller joins the flight already in the air instead of adding a third.
export function readHostSettings(opts?: { force?: boolean }): Promise<HostSettings | null> {
  const force = !!(opts && opts.force);
  if (!force) {
    if (answer || failure) return Promise.resolve(answer);
    if (asked) return asked;
  }
  const door = window.clutchSettings;
  if (!door || typeof door.read !== "function") {
    // a bridge with no read verb (an older shell, or the socket not carrying the
    // verb yet). Said, not papered over: the copy is not the file, and a page that
    // reported the copy as the file's answer would be exactly the guessing this
    // door exists to end.
    failure = "this shell cannot be asked what its settings file holds";
    notify();
    return Promise.resolve(null);
  }
  asked = Promise.resolve()
    .then(() => door.read())
    .then(
      (reply: any) => {
        asked = null;
        if (!reply || reply.ok === false) {
          failure = (reply && reply.error) || "the host did not answer";
          answer = null;
        } else {
          answer = reply.settings || null;
          failure = "";
        }
        notify();
        return answer;
      },
      (e: any) => {
        // the bridge rejects where IPC resolves: an unreachable socket and an
        // unreadable file both land here, and both are "nobody answered"
        asked = null;
        failure = (e && e.message) || String(e);
        answer = null;
        notify();
        return null;
      }
    );
  return asked;
}

// A save the HOST has answered {ok:true} for: the file it wrote is the new answer,
// so the cache and every repaint move with it — instead of with the copy the page
// typed. Only the keys that save actually writes belong here; the rest of the file
// (the ssh secret cache, a mirror nobody touched) is not in this save's power to
// change, and merging says so.
export function noteHostSettings(settings: Partial<HostSettings>) {
  answer = Object.assign({}, answer || ({} as HostSettings), settings || {});
  failure = "";
  notify();
}
