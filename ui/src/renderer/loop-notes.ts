// The loop's own notes to the model, as the page sees them.
//
// An empty reply and a truncated one are told to the model as USER turns — that
// is the seat it reads them from — so they are durable `user_message` lines. But
// they are not tasks the user typed: painting one as a task row is the reported
// "a paragraph I never wrote shows up in my task list", and counting one as a
// run's opening message moves everything the run left behind.
//
// The line NAMES its own fact (`note`, agent/events.py), written by the loop that
// wrote it (ui/src/host/run.ts). So this module is the page's one answer to "is
// this user_message a task, or the loop talking to itself — and about what", and
// it answers by that field, never by the text.
//
// The two sentences below are matched ONLY for a line that carries no name: a
// .clc written by a build older than the field, which this build cannot relabel.
// Nothing this build writes is classified by its prose.

// The page's words for each kind the loop can write. A kind with no words here
// still gets a quiet row: a note is never a task, whatever it is about.
export const NOTE_PROSE = {
  empty_response: "the model returned no visible text — asking again",
  max_tokens: "the response hit max_tokens — asking again, more concisely",
};

// What the two notes said before they had a name (ui/prompts/*.md, unchanged so
// that older lines still read as retries rather than as things the user wrote).
// The tuple type is the point: without it a `[regex, kind]` pair infers as
// `(string | RegExp)[]`, and every reader of the pair is then a branch on which
// half it got — `re.test` on a string, `NOTE_PROSE[kind]` with a RegExp.
const LEGACY_NOTE_PROSE: [RegExp, string][] = [
  [/^Your previous reply contained no visible text/, "empty_response"],
  [/^ERROR: The previous response hit the max_tokens limit/, "max_tokens"],
];

// "" = this user_message is a task (or at least not a note), else the note's kind.
export function loopNoteKind(ev, said = "") {
  if (ev && ev.note) return String(ev.note);
  const text = String(said == null ? "" : said);
  for (const [re, kind] of LEGACY_NOTE_PROSE) if (re.test(text)) return kind;
  return "";
}
