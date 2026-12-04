// The two languages this tree cannot compile on a dev machine -- the phone's
// Kotlin shell and its JNI C++ -- are built only on CI, once per tag, where a
// failure costs a release. So the two things a compiler would say FIRST, and the
// two that a prose edit can break without touching a line of code, are checked
// here, on the source text:
//
//   * a block comment that never closes. Kotlin NESTS them, so a `/*` inside a
//     KDoc -- a path written as $HOME/*.state, say -- opens a SECOND comment and
//     swallows every line after it, and the compiler then reports "missing '}'"
//     and "unclosed comment" at the very end of the file. That is exactly how
//     0.2.7's first APK failed to build: one doc line describing two markers.
//   * a `}`/`)`/`]` that closes nothing, or one left open at the end.
//
// What it is NOT: a parser. It checks the shape of comments and delimiters, so
// it stays true to both languages' rules (nested vs not) and false-positives on
// nothing else. Strings and Kotlin's triple-quoted raw strings are skipped, which
// is enough for this codebase: none of it builds a brace out of a string.
// Run: node tests/kotlin-syntax-test.js
const fs = require("fs");
const path = require("path");
const { check, summary } = require("./harness.js");

const ROOT = path.join(__dirname, "..");
const KOTLIN_DIR = path.join(ROOT, "android/app/src/main/java");
const JNI = path.join(ROOT, "android/app/src/main/cpp/native-lib.cpp");

// Every Kotlin file under the app's source set (the shell is small and flat, but
// a new package directory must join this check, not slip past it).
function kotlinFiles(dir) {
  const out = [];
  for (const name of fs.readdirSync(dir).sort()) {
    const p = path.join(dir, name);
    if (fs.statSync(p).isDirectory()) out.push(...kotlinFiles(p));
    else if (name.endsWith(".kt")) out.push(p);
  }
  return out;
}

// One pass over the source; returns the problems found, each with a line number.
// `nested` is the language's rule for block comments (Kotlin: yes, C++: no).
function scan(src, nested) {
  const problems = [];
  const open = []; // brackets: { ch, line }
  const comments = []; // block-comment openings, for the nested rule
  let i = 0;
  let line = 1;
  const at = (n) => {
    for (let k = 0; k < n; k++) if (src[i + k] === "\n") line++;
  };
  const fail = (msg, ln) => problems.push({ line: ln, msg });

  const delims = { "}": "{", ")": "(", "]": "[" };

  while (i < src.length) {
    const c = src[i];
    // ---- line comment ----
    if (c === "/" && src[i + 1] === "/") {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    // ---- block comment (the whole reason this file exists) ----
    if (c === "/" && src[i + 1] === "*") {
      const startedAt = line;
      let depth = 1; // the opener itself; nested ones add to it
      i += 2;
      while (i < src.length) {
        if (src[i] === "/" && src[i + 1] === "*") {
          if (nested) depth++;
          i += 2;
          continue;
        }
        if (src[i] === "*" && src[i + 1] === "/") {
          depth--;
          i += 2;
          if (depth === 0) break;
          continue;
        }
        if (src[i] === "\n") line++;
        i++;
      }
      if (depth !== 0) {
        fail(
          nested
            ? "a block comment never closes (Kotlin nests /* ... */, so a /* written inside a comment opens another one)"
            : "a block comment never closes",
          startedAt
        );
        break;
      }
      continue;
    }
    // ---- a closer with nothing open ----
    if (c === "*" && src[i + 1] === "/") {
      fail("a */ closes a comment that was never opened", line);
      i += 2;
      continue;
    }
    // ---- strings (skipped: no code inside them is counted) ----
    if (c === '"') {
      if (src[i + 1] === '"' && src[i + 2] === '"') {
        line += (src.slice(i, src.indexOf('"""', i + 3) + 3).match(/\n/g) || []).length;
        i = src.indexOf('"""', i + 3) + 3;
        if (i < 3) {
          fail("a raw string never closes", line);
          break;
        }
        continue;
      }
      i++;
      while (i < src.length && src[i] !== '"') {
        if (src[i] === "\\") i++;
        else if (src[i] === "\n") line++;
        i++;
      }
      i++; // the closing quote
      continue;
    }
    if (c === "'") {
      i++;
      while (i < src.length && src[i] !== "'") {
        if (src[i] === "\\") i++;
        else if (src[i] === "\n") line++;
        i++;
      }
      i++;
      continue;
    }
    // ---- brackets ----
    if (c === "{" || c === "(" || c === "[") {
      open.push({ ch: c, line });
      i++;
      continue;
    }
    if (delims[c]) {
      const top = open.pop();
      if (!top) fail(`'${c}' closes nothing`, line);
      else if (top.ch !== delims[c]) {
        fail(`'${c}' closes the '${top.ch}' opened at line ${top.line}`, line);
      }
      i++;
      continue;
    }
    if (c === "\n") line++;
    i++;
  }
  for (const o of open) fail(`'${o.ch}' is never closed`, o.line);
  return problems;
}

function report(file, problems) {
  for (const p of problems) console.log(`     ${path.basename(file)}:${p.line}: ${p.msg}`);
}

function main() {
  const kotlin = kotlinFiles(KOTLIN_DIR);
  check(kotlin.length > 0, `the phone shell's Kotlin is where this check expects it (${kotlin.length} files)`);
  // C++ block comments do NOT nest: the JNI file may write a path or a glob
  // inside one without opening another comment.
  check(fs.existsSync(JNI), "and the JNI source is there too");

  const all = [
    ...kotlin.map((f) => [f, true]),
    [JNI, false],
  ].filter(([f]) => fs.existsSync(f));

  for (const [file, nested] of all) {
    const problems = scan(fs.readFileSync(file, "utf8"), nested);
    check(problems.length === 0, `${path.relative(ROOT, file)} lexes clean`);
    report(file, problems);
  }

  // The lexer is the thing under test here, so it is checked against the two
  // shapes that made it necessary: the doc line that cost 0.2.7 its build, and
  // the bracket it makes the compiler complain about somewhere else.
  const swallow = scan("/**\n * $HOME/*.state markers\n */\nobject A { val b = 1 }\n", true);
  check(
    swallow.length === 1 && /never closes/.test(swallow[0].msg) && swallow[0].line === 1,
    "a /* inside a Kotlin doc comment is reported as the unclosed comment it is (line 1)"
  );
  check(
    scan("/**\n * $HOME/*.state markers\n */\nobject A { val b = 1 }\n", false).length === 0,
    "…while the same text in C++, where they do not nest, is a comment like any other"
  );
  const mismatched = scan("fun f() { g( }\n", true);
  check(
    mismatched.some((p) => /closes the '\(' opened at line 1/.test(p.msg)),
    "a closer that meets the wrong opener is reported, naming the one it should have closed"
  );
  check(scan("fun f() {\n", true).length === 1, "and a block left open at the end");
  check(scan('val s = "}" // not a brace\n', true).length === 0, "a brace inside a string is not a brace");

  summary("kotlin-syntax: comments close, delimiters balance, in the two languages only CI compiles");
}

main();
