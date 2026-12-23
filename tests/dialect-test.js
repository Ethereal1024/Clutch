// The far side's shell DIALECT: POSIX sh stays byte-for-byte what it was, and a
// Windows host is spoken to in PowerShell instead of being refused at the door.
//
// There is no Windows box (or pwsh) on the dev host that wrote this, so what is
// pinned here is everything that is checkable without one:
//
//   1. the probe DECIDES the dialect — POSIX first, PowerShell only when the
//      POSIX answer is not a usable POSIX host (cmd.exe garbage, Git-Bash/MSYS,
//      no home), never after a POSIX timeout, and both-failing is "none" with
//      both answers kept for the log;
//   2. every Windows command is `powershell.exe … -EncodedCommand <UTF-16LE>`,
//      its decoded script starts with the UTF-8 console header, and no encoded
//      command approaches cmd.exe's 8191-character line (and upload chunks stay
//      under the 6000-byte exec ceiling);
//   3. the scripts carry the shape the Windows host needs: WMI start from a
//      start.cmd launcher, server.log, PYTHONPATH, Stop-Process patterns that
//      cannot match the encoded stop command itself, python snippets hidden in
//      base64, Get-CimInstance / Get-NetTCPConnection / netstat;
//   4. the interpreter gate and refusal speak Windows: a drive-absolute python
//      path is used, quotes/newlines fall back to "python", a Windows host with
//      no python gets a python-install answer, an old python is named without a
//      libc Windows does not have;
//   5. POSIX strings are untouched and the trailing `probe` on the stop helpers
//      is optional, so every existing caller and test stays as it was.
//
// What needs a REAL Windows host is listed at the bottom of the session report:
// WMI process survival after the sshd channel closes, /C:/… SFTP, PS 5.1
// .cmd ANSI encoding of a non-ASCII profile, Get-NetTCPConnection permissions.
//
// Run: node tests/dialect-test.js

"use strict";

const { check, summary } = require("./harness");
const rs = require("../ui/remote-shell");
const {
  PROBE_CMD,
  parseProbe,
  captureProbe,
  pyBin,
  startCommand,
  startWaitCmd,
  stopServerCmd,
  stopSupervisorCmd,
  pylibsInstallCmd,
  remoteRunningCmd,
  remoteRunsCmd,
  installServer,
  noStrategyError,
} = require("../ui/tunnel-bootstrap");

const PS_PREFIX = "powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ";
const PS_HEAD = "[Console]::OutputEncoding=[Text.Encoding]::UTF8";

function decodeCmd(cmd) {
  if (typeof cmd !== "string" || !cmd.startsWith(PS_PREFIX)) return null;
  return Buffer.from(cmd.slice(PS_PREFIX.length), "base64").toString("utf16le");
}

function innerPy(script) {
  const out = [];
  const re = /base64\.b64decode\('([A-Za-z0-9+/=]+)'\)/g;
  let m;
  while ((m = re.exec(script))) out.push(Buffer.from(m[1], "base64").toString("utf8"));
  return out;
}

// Every Windows command a real connect can send, built from a realistic home
// and python path (spaces included: `C:\Program Files\Python312\python.exe`).
const HOME = "C:/Users/Alice Smith";
const DIR = HOME + "/.clutch-server";
const PY = "C:/Program Files/Python312/python.exe";
const WIN_PROBE = {
  dialect: "powershell",
  os: "Windows",
  arch: "x86_64",
  libc: "win32",
  home: HOME,
  python: "3.12",
  pythonPath: PY,
};
const SERVER_PATTERNS = [
  "[a]gent-supervisor",
  "[a]gent-server",
  "[a]gent\\.supervisor",
  "[a]gent\\.server",
];
const SUPERVISOR_PATTERNS = ["[a]gent-supervisor", "[a]gent\\.supervisor"];

const WIN_CMDS = {
  probeSystem: rs.winProbeSystemCmd(),
  probePython: rs.winProbePythonCmd(),
  probeAux: rs.winProbeAuxCmd(WIN_PROBE),
  mkdir: rs.mkdirCmd(DIR),
  running: rs.runningCmd(WIN_PROBE),
  health: rs.healthCmd(WIN_PROBE),
  startBundle: rs.startCommand("bundle", HOME, WIN_PROBE),
  startPylibs: rs.startCommand("pylibs", HOME, WIN_PROBE),
  startWait: rs.startWaitCmd(WIN_PROBE),
  stopServer: rs.stopCmd(SERVER_PATTERNS),
  stopSupervisor: rs.stopCmd(SUPERVISOR_PATTERNS),
  runs: rs.runsCmd(WIN_PROBE),
  pylibsInstall: rs.pylibsInstallCmd(DIR, WIN_PROBE),
  bundleRename: rs.bundleRenameCmd(DIR),
  writeMarker: rs.writeMarkerCmd(DIR, "0.2.32", "pylibs"),
  facts: rs.factsCmd(DIR),
  startDiag: rs.startDiagCmd(HOME),
  uploadDiag: rs.uploadDiagCmd(DIR),
  processDiag: rs.processDiagCmd(),
  collectDiagnostics: rs.collectDiagnosticsCmd(HOME),
  uploadChunkFirst: rs.uploadChunkCmd(DIR + "/agent-server.new", "A".repeat(rs.WIN_EXEC_B64_CHUNK), true),
  uploadChunkAppend: rs.uploadChunkCmd(DIR + "/agent-server.new", "A".repeat(rs.WIN_EXEC_B64_CHUNK), false),
};

// ---- 1. how the probe decides the dialect ----

const POSIX_OUT = [
  "__OS__",
  "Linux",
  "__ARCH__",
  "x86_64",
  "__HOME__",
  "/home/u",
  "__PY__",
  "3.11",
  "/usr/bin/python3",
  "__LIBC__",
  "glibc",
  "__PATH__",
  "/usr/bin:/bin",
  "__VER__",
  "NONE",
  "__STRATEGY__",
  "NONE",
  "__ART__",
  "__TMP__",
  "YES",
].join("\n");

const WIN_SYS_OUT = [
  "__OS__",
  "Windows",
  "__ARCH__",
  "x86_64",
  "__HOME__",
  "C:/Users/Alice Smith",
  "__OSREL__",
  "Microsoft Windows 11 Pro",
  "__LIBC__",
  "win32",
  "__PATH__",
  "C:\\Windows\\System32;C:\\Program Files\\Python312",
  "__DIALECT__",
  "powershell",
  "__VER__",
  "NONE",
  "__STRATEGY__",
  "NONE",
  "__TMP__",
  "YES",
  "__ART__",
].join("\n");
const WIN_PY_OUT = ["__PY__", "3.12", "C:\\Program Files\\Python312\\python.exe"].join("\n");
const WIN_AUX_OUT = ["__TREE__", "OK", "__NET__", "OK"].join("\n");

function parseChecks() {
  const posix = parseProbe(POSIX_OUT);
  check(posix.dialect === "posix", "a POSIX probe (no __DIALECT__) is read as the posix dialect");
  check(!PROBE_CMD.includes("__DIALECT__"), "the POSIX probe never emits __DIALECT__");

  const win = parseProbe(WIN_SYS_OUT);
  check(
    win.dialect === "powershell" && win.os === "Windows" && win.home === "C:/Users/Alice Smith" && win.libc === "win32",
    "the Windows probe says __DIALECT__=powershell, os=Windows, forward-slashed home, libc=win32"
  );
  const py = parseProbe(WIN_PY_OUT);
  check(
    py.python === "3.12" && py.pythonPath === "C:\\Program Files\\Python312\\python.exe",
    "a drive-absolute python path is read by parseProbe (spaces and backslashes included)"
  );
  const chatty = parseProbe("__PY__\nWelcome!\n3.12\nC:/Program Files/Python312/python.exe\n");
  check(
    chatty.python === "3.12" && chatty.pythonPath === "C:/Program Files/Python312/python.exe",
    "a profile banner still does not hide a Windows interpreter"
  );
  check(parseProbe("__PY__\nNONE\n").python === "" && parseProbe("__PY__\nNONE\n").pythonPath === "", "NONE stays no interpreter on Windows too");
  check(rs.dialectOf(null) === "posix" && rs.dialectOf({}) === "posix", "dialectOf defaults legacy/empty probes to posix");
  check(rs.dialectOf({ dialect: "powershell" }) === "powershell", "dialectOf recognises powershell");
}

function posixUsableChecks() {
  check(rs.posixProbeUsable({ os: "Linux", home: "/root" }), "Linux + /home is a usable POSIX probe");
  check(rs.posixProbeUsable({ os: "Darwin", home: "/Users/a" }), "Darwin is a usable POSIX probe");
  check(!rs.posixProbeUsable({ os: "", home: "" }), "empty output (cmd.exe echo/fail) is not usable");
  check(!rs.posixProbeUsable({ os: "MINGW64_NT-10.0-19045", home: "/c/Users/a" }), "Git-Bash/MSYS MINGW is not a POSIX host");
  check(
    !rs.posixProbeUsable({ os: "MSYS_NT-10.0", home: "/c/Users/a" }) &&
      !rs.posixProbeUsable({ os: "CYGWIN_NT-10.0", home: "/c/Users/a" }),
    "MSYS and CYGWIN are not POSIX hosts either"
  );
  check(!rs.posixProbeUsable({ os: "Linux", home: "C:/Users/a" }), "a non-/ home disqualifies the POSIX answer");
  check(!rs.posixProbeUsable({ os: "GNU/Linux x", home: "/root" }), "an os with whitespace is garbage, not a host name");
}

async function probeRemoteChecks() {
  // a) a real POSIX host: one exec, PowerShell never tried
  {
    const calls = [];
    const out = await rs.probeRemote(
      async (cmd) => {
        calls.push(cmd);
        return { code: 0, stdout: POSIX_OUT };
      },
      { posixCmd: "POSIX_PROBE", parse: parseProbe }
    );
    check(calls.length === 1 && calls[0] === "POSIX_PROBE", "POSIX host: the POSIX probe is the only exec");
    check(out.dialect === "posix" && out.probe.os === "Linux" && out.note === "", "POSIX host: dialect posix, no note");
  }

  // b) POSIX probe timed out: no second dialect on the same dead wire
  {
    const calls = [];
    const out = await rs.probeRemote(
      async (cmd) => {
        calls.push(cmd);
        return { code: -1, stdout: "" };
      },
      { posixCmd: "POSIX_PROBE", parse: parseProbe }
    );
    check(calls.length === 1, "a POSIX timeout does not retry in PowerShell (would double the wait)");
    check(out.code === -1 && out.dialect === "posix" && /timed out/.test(out.note), "a POSIX timeout is reported as one");
  }

  // c) cmd.exe garbage on the POSIX probe -> PowerShell system/python/aux
  {
    const calls = [];
    const out = await rs.probeRemote(
      async (cmd) => {
        calls.push(cmd);
        if (cmd === "POSIX_PROBE") return { code: 0, stdout: "__OS__\n\n__HOME__\n\n" };
        const s = decodeCmd(cmd);
        if (s && s.includes("__DIALECT__")) return { code: 0, stdout: WIN_SYS_OUT };
        if (s && s.includes("__PY__")) return { code: 0, stdout: WIN_PY_OUT };
        if (s && s.includes("__TREE__")) return { code: 0, stdout: WIN_AUX_OUT };
        return { code: 1, stdout: "" };
      },
      { posixCmd: "POSIX_PROBE", parse: parseProbe }
    );
    check(calls.length === 4, "Windows host: POSIX probe + 3 short PowerShell execs (system, python, aux)");
    check(
      calls.slice(1).every((c) => decodeCmd(c) !== null),
      "every Windows probe command is an -EncodedCommand invocation"
    );
    check(
      out.dialect === "powershell" &&
        out.code === 0 &&
        out.probe.os === "Windows" &&
        out.probe.home === "C:/Users/Alice Smith" &&
        out.probe.python === "3.12" &&
        out.probe.pythonPath === "C:\\Program Files\\Python312\\python.exe" &&
        out.probe.pylibsTree === "OK" &&
        out.probe.internet === true,
      "the PowerShell probe's answers are merged into one powershell probe"
    );
    check(/not usable as POSIX/.test(out.note) && /spoke PowerShell/.test(out.note), "the probe note explains the dialect switch");
  }

  // d) Git-Bash (MINGW) POSIX-looking answer still falls through to PowerShell
  {
    const calls = [];
    const out = await rs.probeRemote(
      async (cmd) => {
        calls.push(cmd);
        if (cmd === "POSIX_PROBE") return { code: 0, stdout: "__OS__\nMINGW64_NT-10.0\n__HOME__\n/c/Users/Alice\n" };
        const s = decodeCmd(cmd);
        if (s && s.includes("__DIALECT__")) return { code: 0, stdout: WIN_SYS_OUT };
        if (s && s.includes("__PY__")) return { code: 0, stdout: "__PY__\nNONE\n" };
        return { code: 1, stdout: "" };
      },
      { posixCmd: "POSIX_PROBE", parse: parseProbe }
    );
    check(out.dialect === "powershell" && calls.length === 3, "a MINGW64 answer is not POSIX: PowerShell is asked instead");
    check(out.probe.python === "" && out.probe.pythonPath === "", "Windows without a python is still a powershell probe (no aux exec)");
    check(calls.length === 3, "…and the aux (tree+net) exec is skipped when there is no python to run it");
  }

  // e) neither dialect answers: "none" with both answers kept
  {
    const calls = [];
    const out = await rs.probeRemote(
      async (cmd) => {
        calls.push(cmd);
        if (cmd === "POSIX_PROBE") return { code: 0, stdout: "__OS__\n?\n__HOME__\n" };
        return { code: 1, stdout: "PowerShell is not recognized" };
      },
      { posixCmd: "POSIX_PROBE", parse: parseProbe }
    );
    check(calls.length === 2, "both dialects fail: exactly the POSIX probe + the PowerShell system probe");
    check(out.dialect === "none" && out.code === 1, "both failing is dialect none, not a guess");
    check(
      /POSIX probe/.test(out.note) && /PowerShell probe/.test(out.note) && /--- powershell ---/.test(out.stdout),
      "the both-failed answer keeps both outputs and names both probes"
    );
  }

  // f) captureProbe is the bootstrap's adapter over the same function
  check(typeof captureProbe === "function", "captureProbe is exported from tunnel-bootstrap");
  const captured = await captureProbe(async () => ({ code: 0, stdout: POSIX_OUT }));
  check(captured.dialect === "posix" && captured.probe.os === "Linux", "captureProbe returns the dialect probe shape");
}

// ---- 2. encoded command shape and length ----

function commandShapeChecks() {
  for (const [name, cmd] of Object.entries(WIN_CMDS)) {
    const script = decodeCmd(cmd);
    check(script !== null, `${name}: is a powershell -EncodedCommand invocation`);
    check(script !== null && script.startsWith(PS_HEAD), `${name}: script starts with the UTF-8 console header`);
    check(
      cmd === PS_PREFIX + Buffer.from(script, "utf16le").toString("base64"),
      `${name}: the argument is base64 of UTF-16LE script (the PowerShell -EncodedCommand contract)`
    );
  }
  const over = Object.entries(WIN_CMDS).filter(([, c]) => c.length > 8191);
  check(over.length === 0, `every encoded command fits cmd.exe's 8191-char line (max ${Math.max(...Object.values(WIN_CMDS).map((c) => c.length))})`);
  const chunkCmds = [WIN_CMDS.uploadChunkFirst, WIN_CMDS.uploadChunkAppend];
  check(
    chunkCmds.every((c) => c.length < 6000 && c.length <= 6000),
    `upload chunks at WIN_EXEC_B64_CHUNK=${rs.WIN_EXEC_B64_CHUNK} stay under the 6000-byte exec ceiling (max ${Math.max(...chunkCmds.map((c) => c.length))})`
  );
  const stop = WIN_CMDS.stopServer;
  check(!stop.includes("agent-supervisor") && !stop.includes("agent-server"), "the stop command line carries no script text");
  check(/^[A-Za-z0-9+/=]+$/.test(stop.slice(PS_PREFIX.length)), "the encoded payload has no - or . (so stop patterns cannot self-match)");
  check(
    SERVER_PATTERNS.every((p) => !new RegExp(p, "i").test(stop)),
    "no stop pattern matches the encoded stop command itself"
  );
}

// ---- 3. the scripts themselves ----

function scriptChecks() {
  // bundle start: a .cmd launcher created through WMI, log append, env
  const sb = decodeCmd(WIN_CMDS.startBundle);
  check(/@echo off/.test(sb) && /cd \/d "C:\\Users\\Alice Smith\\\.clutch-server"/.test(sb), "bundle start writes a launcher and cd /d into the install dir");
  check(
    /agent-supervisor\.exe" --port 8890 --idle-timeout 25 --agent-cmd ".*agent-server\.exe" >> ".*server\.log" 2>&1/.test(sb),
    "bundle start launches agent-supervisor.exe with --agent-cmd agent-server.exe, appending to server.log"
  );
  check(
    /IO\.File\]::WriteAllText\(\$launcher/.test(sb) &&
      /\[Text\.Encoding\]::Default/.test(sb) &&
      /start\.cmd/.test(sb) &&
      /Win32_Process/.test(sb) &&
      /Invoke-CimMethod/.test(sb) &&
      /-MethodName Create/.test(sb),
    "the launcher is written in PS 5.1 Default (ANSI) encoding and the process created through WMI (survives channel close)"
  );
  check(
    /Start-Process/.test(sb) && /-WindowStyle Hidden/.test(sb),
    "WMI refusal falls back to a hidden Start-Process"
  );
  check(!/nohup|setsid|pkill/.test(sb), "no POSIX-only verbs in the Windows start");

  // pylibs start: PYTHONPATH + -m agent.supervisor + the found interpreter
  const sp = decodeCmd(WIN_CMDS.startPylibs);
  check(
    sp.includes('set "PYTHONPATH=C:\\Users\\Alice Smith\\.clutch-server\\site-packages"') &&
      /"C:\\Program Files\\Python312\\python\.exe" -m agent\.supervisor --port 8890 --idle-timeout 25/.test(sp),
    "pylibs start sets PYTHONPATH and runs the probe's python -m agent.supervisor"
  );
  check(/>> "C:\\Users\\Alice Smith\\\.clutch-server\\server\.log" 2>&1/.test(sp), "pylibs start appends to server.log");

  // start wait verdict
  const sw = decodeCmd(WIN_CMDS.startWait);
  check(
    sw.includes("__CLUTCH_START__") &&
      /-lt 40/.test(sw) &&
      /SERVING/.test(sw) &&
      /WEDGED/.test(sw) &&
      /UNMEASURABLE/.test(sw) &&
      /Start-Sleep -Milliseconds 500/.test(sw) &&
      sw.includes("127.0.0.1', 8890"),
    "the wait loop polls port 8890 + /api/health 40x500ms and emits __CLUTCH_START__ SERVING|WEDGED|UNMEASURABLE"
  );

  // stop: Win32_Process by CommandLine, Stop-Process -Force, skip self, single pass
  const st = decodeCmd(WIN_CMDS.stopServer);
  check(
    /Get-CimInstance Win32_Process/.test(st) &&
      /\$p\.CommandLine/.test(st) &&
      /Stop-Process -Id \$p\.ProcessId -Force/.test(st) &&
      /\$p\.ProcessId -eq \$me/.test(st) &&
      /\$me = \$PID/.test(st),
    "stop matches Win32_Process.CommandLine, skips its own PID, and Stop-Process -Force"
  );
  check(
    st.includes("'[a]gent-supervisor'") && st.includes("'[a]gent\\.supervisor'"),
    "stop passes the same patterns the POSIX pkill used"
  );
  const sts = decodeCmd(WIN_CMDS.stopSupervisor);
  check(
    sts.includes("'[a]gent-supervisor'") && sts.includes("'[a]gent\\.supervisor'") && !sts.includes("agent-server"),
    "stopSupervisor only names the supervisor patterns (session children stay)"
  );
  check(rs.stopCmd(SERVER_PATTERNS, "-9") === rs.stopCmd(SERVER_PATTERNS), "Windows stop ignores the POSIX signal (one pass, no TERM/KILL split)");

  // runs: Win32_Process + listening ports + python asking every port in parallel
  const rn = decodeCmd(WIN_CMDS.runs);
  check(
    /Get-CimInstance Win32_Process/.test(rn) &&
      /Get-NetTCPConnection -OwningProcess/.test(rn) &&
      /netstat -ano/.test(rn) &&
      rn.includes("__CLUTCH_RUNS__"),
    "remoteRunsCmd asks Win32_Process + Get-NetTCPConnection (netstat fallback) and answers __CLUTCH_RUNS__"
  );
  const rnPy = innerPy(rn);
  check(
    rnPy.length === 1 &&
      /in_flight/.test(rnPy[0]) &&
      /api\/health/.test(rnPy[0]) &&
      /ProxyHandler/.test(rnPy[0]) &&
      /ThreadPoolExecutor/.test(rnPy[0]),
    "the runs check's python is base64-hidden on the command line and asks /api/health in parallel (no proxy)"
  );

  // pylibs install: stage, unpack through python tarfile, verify both trees, swap, clean
  const pi = decodeCmd(WIN_CMDS.pylibsInstall);
  check(
    pi.includes("pylibs.stage") &&
      pi.includes("pylibs.tar.gz") &&
      /\[IO\.Directory\]::Move/.test(pi) &&
      /Test-Path -LiteralPath \(Join-Path \$stage 'site-packages'\)/.test(pi) &&
      /Test-Path -LiteralPath \(Join-Path \$stage 'agent'\)/.test(pi),
    "pylibs install stages in pylibs.stage, verifies both trees, and swaps with [IO.Directory]::Move"
  );
  const piPy = innerPy(pi);
  check(
    piPy.length === 1 && /tarfile\.open/.test(piPy[0]) && /extractall/.test(piPy[0]) && /sys\.argv\[1\], 'pylibs\.tar\.gz'/.test(piPy[0]),
    "the tar is unpacked by the found python (base64-hidden snippet), from $dir into $stage"
  );
  check(/extractall\(sys\.argv\[2\]\)/.test(piPy[0]) && /-c "import base64/.test(pi) && pi.includes('"$dir" "$stage"'), "unpack gets two arguments: $dir and $stage");
  check(
    /Remove-Item -LiteralPath \(Join-Path \$dir 'pylibs\.tar\.gz'\) -Force/.test(pi) &&
      /exit 0/.test(pi),
    "pylibs install removes the tar and exits 0 on success"
  );

  // helpers
  const br = decodeCmd(WIN_CMDS.bundleRename);
  check(
    /Move-Item -LiteralPath \(Join-Path \$dir 'agent-server\.new'\) -Destination \(Join-Path \$dir 'agent-server\.exe'\) -Force/.test(br) &&
      /agent-supervisor\.new/.test(br) &&
      /agent-supervisor\.exe/.test(br),
    "bundle rename moves agent-server.new/agent-supervisor.new to .exe"
  );
  const wm = decodeCmd(WIN_CMDS.writeMarker);
  check(
    /Join-Path 'C:\\Users\\Alice Smith\\\.clutch-server' 'VERSION'/.test(wm) &&
      /'0\.2\.32'/.test(wm) &&
      /'STRATEGY'/.test(wm) &&
      /'pylibs'/.test(wm) &&
      /\[Text\.Encoding\]::ASCII/.test(wm),
    "the marker write writes VERSION and STRATEGY as ASCII"
  );
  const fc = decodeCmd(WIN_CMDS.facts);
  check(
    /Get-PSDrive/.test(fc) && /Win32_OperatingSystem/.test(fc) && /Win32_Processor/.test(fc),
    "facts asks drive space, memory and CPU the Windows way"
  );
  check(
    /server\.log/.test(decodeCmd(WIN_CMDS.startDiag)) && /Win32_Process/.test(decodeCmd(WIN_CMDS.startDiag)),
    "the start-failure diagnostic reads server.log and lists agent processes"
  );
  check(
    /Get-ChildItem/.test(decodeCmd(WIN_CMDS.uploadDiag)) && /Get-PSDrive/.test(decodeCmd(WIN_CMDS.uploadDiag)),
    "the upload diagnostic lists the dir and free space"
  );
  check(
    /Win32_Process/.test(decodeCmd(WIN_CMDS.processDiag)) && /Get-NetTCPConnection/.test(decodeCmd(WIN_CMDS.processDiag)),
    "processDiag lists agent processes and the 8890 listener"
  );
  const cd = decodeCmd(WIN_CMDS.collectDiagnostics);
  check(
    /server\.log/.test(cd) && /Get-CimInstance Win32_Process/.test(cd) && /Tail 30/.test(cd),
    "collectRemoteDiagnostics on Windows reads the server.log tail and processes"
  );

  // probe scripts
  const ps = decodeCmd(WIN_CMDS.probeSystem);
  check(
    ps.includes("__DIALECT__") &&
      /USERPROFILE/.test(ps) &&
      /PROCESSOR_ARCHITECTURE/.test(ps) &&
      /Windows/.test(ps) &&
      /win32/.test(ps) &&
      /agent-server\.exe/.test(ps) &&
      /pylibs/.test(ps),
    "the system probe reports os/arch/home/osrel/libc/path/dialect/version/strategy/artifacts"
  );
  check(
    ps.includes("$env:PATH") || /$env:PATH/.test(ps),
    "the system probe reports PATH so the no-python refusal can quote it"
  );
}

function scriptChecks2() {
  const py = decodeCmd(WIN_CMDS.probePython);
  check(
    py.includes("__PY__") &&
      /Get-Command python3\.exe,python\.exe/.test(py) &&
      /Get-Command py\.exe/.test(py) &&
      /\.Source -3 -c/.test(py) &&
      /LOCALAPPDATA\/Programs\/Python/.test(py) &&
      /miniconda3/.test(py) &&
      /ProgramFiles/.test(py),
    "the python probe searches PATH, the py launcher, and the usual install dirs"
  );
  check(
    py.includes("^3\\.\\d+$") &&
      py.includes("$v.Trim() -match") &&
      py.includes("import sys;print('%d.%d' % sys.version_info[:2])"),
    "the python probe only accepts a 3.x answer (a WindowsApps stub is rejected by shape)"
  );
  check(/NONE/.test(py), "the python probe says NONE when nothing answered");

  const aux = decodeCmd(WIN_CMDS.probeAux);
  check(
    aux.includes("__TREE__") &&
      aux.includes("__NET__") &&
      aux.includes("PYTHONPATH") &&
      aux.includes("site-packages") &&
      /New-Object Net\.Sockets\.TcpClient/.test(aux),
    "the aux probe asks the tree through python with PYTHONPATH and checks the network (TcpClient fallback)"
  );
  const auxPy = innerPy(aux);
  check(
    auxPy.some((s) => /agent\.server/.test(s) && /dist-info/.test(s) && /DUP:/.test(s)) &&
      auxPy.some((s) => /urlopen\('https:\/\/pypi\.org'/.test(s)),
    "tree and network snippets are the same questions POSIX asks, hidden in base64"
  );
}

// ---- 4. interpreter gate and refusals ----

function interpreterChecks() {
  check(
    rs.windowsPython({ pythonPath: "C:\\Program Files\\Python312\\python.exe" }) === "C:\\Program Files\\Python312\\python.exe" &&
      rs.windowsPython({ pythonPath: "C:/Users/Alice/AppData/Local/Programs/Python/Python312/python.exe" }) ===
        "C:/Users/Alice/AppData/Local/Programs/Python/Python312/python.exe",
    "windowsPython accepts drive-absolute python paths, spaces and both slashes"
  );
  for (const bad of [
    "",
    "python",
    "C:\\x\\notpython\\foo.exe",
    'C:\\a"b\\python.exe',
    "C:\\a\npython.exe",
    "/usr/bin/python3",
    "C:\\x\\python3.py",
  ]) {
    check(rs.windowsPython({ pythonPath: bad }) === "python", `windowsPython rejects ${JSON.stringify(bad)} -> python`);
  }
  check(
    pyBin({ dialect: "powershell", pythonPath: "C:\\Program Files\\Python312\\python.exe" }) ===
      "C:\\Program Files\\Python312\\python.exe",
    "pyBin delegates to windowsPython for a powershell probe"
  );
  check(
    pyBin({ dialect: "powershell", pythonPath: "C:\\x\\bad.exe" }) === "python" &&
      pyBin({ pythonPath: "/usr/bin/python3" }) === "/usr/bin/python3" &&
      pyBin({ pythonPath: "C:\\x\\python.exe" }) === "python3",
    "pyBin's POSIX gate is unchanged and does not accept a drive path for a posix probe"
  );

  // Windows refusal: python missing, not POSIX shell
  const winRefusal = noStrategyError({ ...WIN_PROBE, python: "", pythonPath: "" }, "linux-x86_64");
  check(
    /Windows\/x86_64/.test(winRefusal) &&
      /python 3/.test(winRefusal) &&
      /winget install Python\.Python\.3\.12/.test(winRefusal) &&
      /https:\/\/www\.python\.org\/downloads\/windows\//.test(winRefusal) &&
      /python3\.exe\/python\.exe/.test(winRefusal) &&
      /py -3/.test(winRefusal) &&
      !/POSIX shell/.test(winRefusal) &&
      !/libc/.test(winRefusal),
    "a Windows host with no python is told where it looked and how to install python, with no bogus libc"
  );
  const posixRefusal = noStrategyError({ os: "Linux", arch: "x86_64", libc: "glibc" }, "linux-x86_64");
  check(
    /Linux\/x86_64 \(glibc libc\)/.test(posixRefusal) && /PATH=/.test(posixRefusal) && /miniconda3/.test(posixRefusal),
    "the POSIX refusal keeps its wording"
  );
}

async function installServerChecks() {
  // an old Windows python is named without libc (the POSIX sentence is unchanged)
  const winOld = await installServer(
    { ...WIN_PROBE, python: "3.7", installedVersion: "NONE", installedStrategy: "NONE" },
    { force: "pylibs" }
  );
  check(
    winOld.ok === false &&
      /target runs python 3\.7 at C:\/Program Files\/Python312\/python\.exe \(Windows\/x86_64\),/.test(winOld.error || "") &&
      /python 3\.8 or newer/.test(winOld.error || "") &&
      !/libc/.test(winOld.error || ""),
    "an old python on Windows is refused without printing a libc Windows does not have"
  );
  const posixOld = await installServer(
    { os: "Linux", arch: "x86_64", libc: "glibc", python: "3.7", home: "/home/u", installedVersion: "NONE" },
    { force: "pylibs" }
  );
  check(
    posixOld.ok === false && /\(Linux\/x86_64, glibc libc\)/.test(posixOld.error || ""),
    "an old python on Linux keeps the POSIX platform sentence"
  );
  const noPy = await installServer(
    { ...WIN_PROBE, python: "", pythonPath: "", installedVersion: "NONE" },
    {}
  );
  check(
    noPy.ok === false && /Windows\/x86_64/.test(noPy.error || "") && /winget install Python/.test(noPy.error || ""),
    "installServer on a Windows host with no python returns the Windows python refusal"
  );
}

// ---- 5. POSIX stays byte-identical; optional probe stays optional ----

function posixUntouchedChecks() {
  const expectStart =
    "cd /home/u/.clutch-server && ( nohup setsid env PYTHONPATH=site-packages python3 -m agent.supervisor " +
    "--port 8890 --idle-timeout 25 >>/tmp/clutch-server.log 2>&1 </dev/null & )";
  check(startCommand("pylibs", "/home/u") === expectStart, "POSIX startCommand is byte-for-byte what it always was");
  check(startWaitCmd(null).includes("sleep 0.5") && !startWaitCmd(null).includes("powershell"), "POSIX startWaitCmd is unchanged");
  check(remoteRunningCmd({}).includes("ss ") && remoteRunningCmd(null).includes("UNKNOWN"), "POSIX remoteRunningCmd is unchanged");
  check(remoteRunsCmd({}).includes("__CLUTCH_RUNS__") && !remoteRunsCmd({}).includes("powershell"), "POSIX remoteRunsCmd is unchanged");

  const install = pylibsInstallCmd("/home/u/.clutch-server");
  check(
    install.includes("python3 -c \"import tarfile;tarfile.open('/home/u/.clutch-server/pylibs.tar.gz').extractall(") &&
      install.includes("rm -f /home/u/.clutch-server/pylibs.tar.gz") &&
      install.endsWith("test $rc -eq 0"),
    "POSIX pylibsInstallCmd is unchanged"
  );
  check(
    pylibsInstallCmd(DIR, WIN_PROBE) === WIN_CMDS.pylibsInstall,
    "pylibsInstallCmd delegates to the PowerShell dialect for a powershell probe"
  );

  const stop = stopServerCmd("pylibs");
  check(
    stop.includes("pkill -f '[a]gent-supervisor'") && stop.includes("pkill -f '[a]gent\\.server'") && stop.endsWith("; true"),
    "POSIX stopServerCmd is unchanged when no probe is passed"
  );
  check(
    stopServerCmd("pylibs", "-9") === stopServerCmd("pylibs", "-9", null) &&
      stopServerCmd("pylibs", "-9").includes("pkill -9 -f '[a]gent-supervisor'"),
    "POSIX stopServerCmd keeps its signal handling and optional trailing probe"
  );
  check(
    stopSupervisorCmd("pylibs").includes("[a]gent-supervisor") &&
      !stopSupervisorCmd("pylibs").includes("[a]gent-server"),
    "POSIX stopSupervisorCmd still leaves session children alone"
  );
  const winStop = stopServerCmd("pylibs", "", WIN_PROBE);
  check(decodeCmd(winStop) !== null && /Stop-Process/.test(decodeCmd(winStop)), "stopServerCmd takes the Windows path only for a powershell probe");
  check(
    startCommand("bundle", HOME, WIN_PROBE) !== startCommand("bundle", "/home/u") &&
      decodeCmd(startCommand("bundle", HOME, WIN_PROBE)) !== null,
    "startCommand takes the Windows path only for a powershell probe"
  );
}

// ---- 6. SFTP path and exec-upload chunking ----

function uploadChecks() {
  check(
    rs.sftpPathFor("C:/Users/Alice/.clutch-server/pylibs.tar.gz") === "/C:/Users/Alice/.clutch-server/pylibs.tar.gz",
    "sftpPathFor addresses a drive path as /C:/… for Win32-OpenSSH's SFTP subsystem"
  );
  check(
    rs.sftpPathFor("C:\\Users\\Alice\\file") === "/C:/Users/Alice/file",
    "sftpPathFor normalizes backslashes to forward slashes"
  );
  check(
    rs.sftpPathFor("/home/u/.clutch-server/pylibs.tar.gz") === "/home/u/.clutch-server/pylibs.tar.gz" &&
      rs.sftpPathFor("relative/path") === "relative/path",
    "sftpPathFor leaves POSIX/relative paths alone"
  );

  // the exec-upload fallback: each chunk is base64 in the script; concatenating
  // their decoded bytes reconstructs the exact file (including the empty case)
  const bytes = Buffer.alloc(4000);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 7 + 3) & 0xff;
  const b64 = bytes.toString("base64");
  const parts = [];
  for (let off = 0; off < b64.length; off += rs.WIN_EXEC_B64_CHUNK) parts.push(b64.slice(off, off + rs.WIN_EXEC_B64_CHUNK));
  const bufOf = (script) => {
    const m = /FromBase64String\('([A-Za-z0-9+/=]*)'\)/.exec(script);
    return m ? Buffer.from(m[1], "base64") : null;
  };
  const re = Buffer.concat(
    parts.map((p, i) => bufOf(decodeCmd(rs.uploadChunkCmd(DIR + "/agent-server.new", p, i === 0))))
  );
  check(re.equals(bytes), "base64 chunks from uploadChunkCmd reconstruct the uploaded file byte-for-byte");
  const first = decodeCmd(rs.uploadChunkCmd("C:\\x\\f.bin", "QQ==", true));
  const next = decodeCmd(rs.uploadChunkCmd("C:\\x\\f.bin", "Qg==", false));
  check(
    /WriteAllBytes\('C:\\x\\f\.bin', \$b\)/.test(first) && /\[IO\.File\]::Open\('C:\\x\\f\.bin', 'Append'\)/.test(next),
    "the first chunk creates the file with WriteAllBytes, later chunks append through [IO.File]::Open(..., 'Append')"
  );
  const empty = decodeCmd(rs.uploadChunkCmd("C:\\x\\empty.bin", "", true));
  check(/FromBase64String\(''\)/.test(empty) && /WriteAllBytes/.test(empty), "an empty file is still created (first chunk with empty base64)");
}

async function main() {
  parseChecks();
  posixUsableChecks();
  await probeRemoteChecks();
  commandShapeChecks();
  scriptChecks();
  scriptChecks2();
  interpreterChecks();
  await installServerChecks();
  posixUntouchedChecks();
  uploadChecks();
  summary("dialect", "POSIX stays byte-identical; Windows speaks PowerShell through -EncodedCommand");
}

main().catch((e) => {
  console.error("FAIL:", e && (e.stack || e.message || e));
  process.exit(1);
});
