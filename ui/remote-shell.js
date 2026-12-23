// GENERATED FILE — do not edit; edit src/host/remote-shell.ts and run `npm run build:host`.
// source sha256: 642ebdf96466a0c2db47ecb1cac81f7f3b6c41ebef8859ed43e18a60b122fc83

"use strict";
// the far side's shell DIALECT — POSIX sh, and PowerShell for a Windows host
//
// The bootstrap talks to a remote host through sshd's exec channel: one string
// handed to the login shell. Every command this client ever built assumed that
// shell was POSIX (`uname`, `sh -c`, `nohup setsid`, `pkill`, `/proc`), so a
// Windows host — whose OpenSSH server hands the string to cmd.exe or PowerShell
// — was refused at the door with "This client installs the server through a
// POSIX shell". The machine itself was never the problem: agent/ is pure Python
// (stdlib only, pyproject.toml), and every steady-state call is the same HTTP
// API on 127.0.0.1:8890. Only the bootstrap phase speaks to the shell.
//
// This module is that second dialect and nothing else. A probe carries
// `dialect: "powershell"` (the Windows probe sets `__DIALECT__`), and every
// bootstrap command that has a Windows spelling delegates here. POSIX command
// strings live where they always did (tunnel-bootstrap.ts) and are returned
// byte-for-byte unchanged, so every existing far side and every test that runs
// the real POSIX strings is untouched.
//
// Two Windows-specific decisions worth knowing:
//
//   * Every script rides in `powershell.exe -EncodedCommand <base64 UTF-16LE>`.
//     cmd.exe (the default Win32-OpenSSH shell) would mangle quotes, `%`, `!`
//     and newlines in a plain `-Command` string, and — the second reason — the
//     encoded command line never contains the script text, so a stop command
//     that matches `agent-supervisor` in Win32_Process.CommandLine cannot match
//     the PowerShell process running it (base64 cannot carry `-` or `.`, and
//     the patterns carry one of the two).
//   * The supervisor is started through WMI (`Win32_Process.Create`) from a
//     `.cmd` launcher in `~/.clutch-server/start.cmd`. Win32-OpenSSH puts each
//     session's processes in a job object, so a plain Start-Process child is
//     torn down the moment the exec channel closes; a process WmiPrvSE creates
//     is outside that job and keeps serving the forwarded port. The launcher
//     carries the redirection (`>> server.log 2>&1`) and environment
//     (PYTHONPATH) because Win32_Process.Create does not inherit them.
//
// Scripts are split so no single encoded command approaches cmd.exe's 8191
// character command line: the probe is three short execs (system, interpreter,
// tree+network) instead of one long one; POSIX keeps its one-exec probe.
Object.defineProperty(exports, "__esModule", { value: true });
const { REMOTE_API_PORT } = require("./tunnel-core");
const DIALECT_POSIX = "posix";
const DIALECT_POWERSHELL = "powershell";
const WIN_POWERSHELL = "powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ";
// A .cmd launcher's encoding: PowerShell 5.1's Default is the system ANSI code
// page (GBK on a Chinese Windows), which is what cmd.exe reads a .cmd in — a
// UTF-8 file would garble a non-ASCII user profile path.
const WIN_LAUNCHER_NAME = "start.cmd";
const WIN_LOG_NAME = "server.log";
function dialectOf(probe) {
    return probe && probe.dialect === DIALECT_POWERSHELL ? DIALECT_POWERSHELL : DIALECT_POSIX;
}
// The probe's home is normalized to forward slashes (URL- and JSON-friendly);
// Windows-native commands want backslashes.
function winPath(p) {
    return String(p == null ? "" : p).replace(/\//g, "\\");
}
// PowerShell single-quoted string: literal text, with ' doubled.
function psQuote(s) {
    return "'" + String(s == null ? "" : s).replace(/'/g, "''") + "'";
}
// A literal for a quoted `cmd.exe` context (the launcher line): `%` is the one
// character cmd expands inside quotes.
function cmdEscape(s) {
    return String(s == null ? "" : s).replace(/%/g, "%%");
}
function psEncodedCommand(script) {
    const b64 = Buffer.from(String(script), "utf16le").toString("base64");
    return WIN_POWERSHELL + b64;
}
// The heading every script starts with: a Chinese Windows console is GBK, and
// Write-Output of a non-ASCII path would otherwise be undecodable on this side.
function psHead() {
    return "[Console]::OutputEncoding=[Text.Encoding]::UTF8; $ProgressPreference='SilentlyContinue'";
}
// The probe's python is a Windows absolute path, possibly with spaces
// (`C:\Program Files\Python312\python.exe`). Every place that interpolates it
// quotes it, so the gate is about shape and quoting hazards, not spaces.
function windowsPython(probe) {
    const p = String((probe && probe.pythonPath) || "");
    if (!/^[A-Za-z]:[\\/]/.test(p))
        return "python";
    if (/["\r\n]/.test(p))
        return "python";
    if (!/(^|[\\/])python[0-9.]*(\.exe)?$/i.test(p))
        return "python";
    return p;
}
// Run a python snippet without ever putting its text on the command line: the
// snippet is base64 in a one-line `-c` argument, so quotes, newlines and `$`
// cannot cross PowerShell's native-argument builder.
function psRunPy(pyExpr, code, extraArgs = "") {
    const b64 = Buffer.from(String(code), "utf8").toString("base64");
    const arg = '"import base64;exec(base64.b64decode(\'' + b64 + '\'))"';
    return "& " + pyExpr + " -c " + arg + (extraArgs ? " " + extraArgs : "");
}
// ---- probe ----
// A POSIX probe answer is usable only if it really came from a POSIX host. The
// failure shapes are real: a cmd.exe login shell echoes the `echo` lines and
// fails `uname`, and a Git-Bash/MSYS login shell reports MINGW64_NT-… with
// `/c/Users/…` as home — both have to fall through to the Windows probe, not be
// read as an unknown Unix.
function posixProbeUsable(probe) {
    const os = String((probe && probe.os) || "").trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(os))
        return false;
    if (/^(MINGW|MSYS|CYGWIN)/i.test(os))
        return false;
    if (!String((probe && probe.home) || "").startsWith("/"))
        return false;
    return true;
}
function winProbeSystemScript() {
    return [
        psHead(),
        "$ErrorActionPreference='SilentlyContinue'",
        "$up = $env:USERPROFILE; if (-not $up) { $up = $env:HOMEDRIVE + $env:HOMEPATH }",
        "$up = $up.TrimEnd('\\')",
        "$hp = $up -replace '\\\\','/'",
        "$d = Join-Path $up '.clutch-server'",
        "Write-Output '__OS__'; Write-Output 'Windows'",
        "Write-Output '__ARCH__'",
        "$a = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }",
        "if ($a -match 'ARM64') { $a = 'arm64' } elseif ($a -match 'AMD64') { $a = 'x86_64' } elseif ($a -match 'x86') { $a = 'x86' } else { $a = 'unknown' }",
        "Write-Output $a.ToLower()",
        "Write-Output '__HOME__'; Write-Output $hp",
        "Write-Output '__OSREL__'; Write-Output ((Get-CimInstance Win32_OperatingSystem).Caption)",
        "Write-Output '__LIBC__'; Write-Output 'win32'",
        "Write-Output '__PATH__'; Write-Output $env:PATH",
        "Write-Output '__DIALECT__'; Write-Output 'powershell'",
        "$v = 'NONE'; $vf = Join-Path $d 'VERSION'; if (Test-Path -LiteralPath $vf) { $v = [IO.File]::ReadAllText($vf).Trim() }",
        "Write-Output '__VER__'; Write-Output $v",
        "$s = 'NONE'; $sf = Join-Path $d 'STRATEGY'; if (Test-Path -LiteralPath $sf) { $s = [IO.File]::ReadAllText($sf).Trim() }",
        "Write-Output '__STRATEGY__'; Write-Output $s",
        "Write-Output '__TMP__'",
        "if ($env:TEMP -and (Test-Path -LiteralPath $env:TEMP)) { Write-Output 'YES' } else { Write-Output 'NO' }",
        "Write-Output '__ART__'",
        "if ((Test-Path -LiteralPath (Join-Path $d 'agent-server.exe')) -and (Test-Path -LiteralPath (Join-Path $d 'agent-supervisor.exe'))) { Write-Output 'bundle' }",
        "if (Test-Path -LiteralPath (Join-Path $d 'venv/Scripts/python.exe')) { Write-Output 'pip' }",
        "if (Test-Path -LiteralPath (Join-Path $d 'site-packages') -PathType Container) { Write-Output 'pylibs' }",
    ].join("\n");
}
function winProbePythonScript() {
    return [
        psHead(),
        "$ErrorActionPreference='SilentlyContinue'",
        "$up = $env:USERPROFILE; if (-not $up) { $up = $env:HOMEDRIVE + $env:HOMEPATH }",
        "$up = $up.TrimEnd('\\')",
        "Write-Output '__PY__'",
        "$c = @()",
        "foreach ($x in @(Get-Command python3.exe,python.exe -ErrorAction SilentlyContinue)) { $c += $x.Source }",
        "$pl = Get-Command py.exe -ErrorAction SilentlyContinue",
        "if ($pl) { $e = & $pl.Source -3 -c \"import sys;print(sys.executable)\" 2>$null | Select-Object -First 1; if ($e) { $c += $e.Trim() } }",
        "$g = @(\"$env:LOCALAPPDATA/Programs/Python/Python3*/python.exe\", \"$up/miniconda3/python.exe\", \"$up/anaconda3/python.exe\", \"$up/miniforge3/python.exe\", \"$up/mambaforge/python.exe\", \"$up/.venv/Scripts/python.exe\", \"$up/venv/Scripts/python.exe\", 'C:/ProgramData/miniconda3/python.exe', 'C:/ProgramData/anaconda3/python.exe')",
        "if ($env:ProgramFiles) { $g += \"$env:ProgramFiles/Python3*/python.exe\" }",
        "foreach ($p in $g) { foreach ($f in @(Get-ChildItem -Path $p -ErrorAction SilentlyContinue)) { $c += $f.FullName } }",
        "$found = $false",
        "foreach ($p in @($c | Select-Object -Unique)) {",
        "  if (-not $p -or $found) { continue }",
        "  $v = & $p -c \"import sys;print('%d.%d' % sys.version_info[:2])\" 2>$null | Select-Object -First 1",
        "  if ($v -and ($v.Trim() -match '^3\\.\\d+$')) { Write-Output $v.Trim(); Write-Output $p.Trim(); $found = $true }",
        "}",
        "if (-not $found) { Write-Output 'NONE' }",
    ].join("\n");
}
const WIN_TREE_PY = [
    "import os, sys",
    'd = os.path.join(os.environ.get("USERPROFILE", ""), ".clutch-server")',
    'sp = os.path.join(d, "site-packages")',
    'if not (os.path.isdir(sp) and os.path.isdir(os.path.join(d, "agent"))):',
    '    print("NONE")',
    "    raise SystemExit(0)",
    'names = [x[:-10].rsplit("-", 1)[0] for x in os.listdir(sp) if x.endswith(".dist-info")]',
    "dups = sorted(set(n for n in names if names.count(n) > 1))",
    "if dups:",
    '    print("DUP:" + ",".join(dups[:4]))',
    "    raise SystemExit(0)",
    "sys.path.insert(0, d)",
    "try:",
    "    import agent.server",
    "except SyntaxError:",
    '    print("IMPORT:SyntaxError")',
    "except ImportError:",
    '    print("IMPORT:ImportError")',
    "except Exception:",
    '    print("IMPORT:Other")',
    "else:",
    '    print("OK")',
].join("\n");
const WIN_NET_PY = [
    "import urllib.request",
    "urllib.request.urlopen('https://pypi.org', timeout=3)",
    "print('OK')",
].join("\n");
function winProbeAuxScript(probe) {
    const py = windowsPython(probe);
    const pyLit = probe && probe.python ? psQuote(winPath(py)) : "''";
    return [
        psHead(),
        "$ErrorActionPreference='SilentlyContinue'",
        "$up = $env:USERPROFILE; if (-not $up) { $up = $env:HOMEDRIVE + $env:HOMEPATH }",
        "$up = $up.TrimEnd('\\')",
        "$d = Join-Path $up '.clutch-server'",
        "$py = " + pyLit,
        "Write-Output '__TREE__'",
        "if ($py -and (Test-Path -LiteralPath $py)) {",
        "  $env:PYTHONPATH = Join-Path $d 'site-packages'",
        "  $o = " + psRunPy("$py", WIN_TREE_PY) + " 2>$null",
        "  if ($LASTEXITCODE -ne 0) { Write-Output 'NOPY' } elseif ($o) { Write-Output (@($o)[0]) } else { Write-Output '' }",
        "} else { Write-Output 'NOPY' }",
        "Write-Output '__NET__'",
        "if ($py -and (Test-Path -LiteralPath $py)) {",
        "  $o = " + psRunPy("$py", WIN_NET_PY) + " 2>$null",
        "  if ($o -and (($o | Out-String) -match 'OK')) { Write-Output 'OK' } else { Write-Output 'NO' }",
        "} else {",
        "  $ok = $false",
        "  try { $cl = New-Object Net.Sockets.TcpClient; $ar = $cl.BeginConnect('pypi.org', 443, $null, $null); if ($ar.AsyncWaitHandle.WaitOne(3000)) { $cl.EndConnect($ar); $ok = $true }; $cl.Close() } catch {}",
        "  if ($ok) { Write-Output 'OK' } else { Write-Output 'NO' }",
        "}",
    ].join("\n");
}
function winProbeSystemCmd() {
    return psEncodedCommand(winProbeSystemScript());
}
function winProbePythonCmd() {
    return psEncodedCommand(winProbePythonScript());
}
function winProbeAuxCmd(probe) {
    return psEncodedCommand(winProbeAuxScript(probe));
}
// Ask the far side which shell dialect it speaks. POSIX first — every host this
// client has ever reached except Windows answers it in one exec — and, only
// when that answer is NOT a usable POSIX host, PowerShell. A POSIX probe that
// timed out is not retried in another dialect: that would double the wait for
// the same dead wire.
async function probeRemote(exec, { posixCmd, parse }) {
    const posix = await exec(posixCmd);
    const pp = parse(posix.stdout || "");
    const posixNote = `POSIX probe: os=${JSON.stringify(pp.os || "")} home=${JSON.stringify(pp.home || "")}`;
    if (posixProbeUsable(pp)) {
        return { probe: pp, code: posix.code, stdout: posix.stdout || "", dialect: DIALECT_POSIX, note: "" };
    }
    if (posix.code === -1) {
        return {
            probe: pp,
            code: -1,
            stdout: posix.stdout || "",
            dialect: DIALECT_POSIX,
            note: posixNote + " (timed out; the PowerShell dialect was not tried)",
        };
    }
    const sys = await exec(winProbeSystemCmd());
    const sp = parse(sys.stdout || "");
    if (!sp.os || !sp.home) {
        return {
            probe: sp,
            code: sys.code === -1 ? -1 : sys.code,
            stdout: ((posix.stdout || "") + "\n--- powershell ---\n" + (sys.stdout || "")).trim(),
            dialect: "none",
            note: posixNote +
                `; PowerShell probe: os=${JSON.stringify(sp.os || "")} home=${JSON.stringify(sp.home || "")} (exit ${sys.code})`,
        };
    }
    const py = await exec(winProbePythonCmd());
    const pyProbe = parse(py.stdout || "");
    const probe = {
        ...sp,
        dialect: DIALECT_POWERSHELL,
        python: pyProbe.python,
        pythonPath: pyProbe.pythonPath,
    };
    if (probe.python) {
        const aux = await exec(winProbeAuxCmd(probe));
        const ap = parse(aux.stdout || "");
        probe.pylibsTree = ap.pylibsTree;
        probe.internet = ap.internet;
    }
    return {
        probe,
        code: 0,
        stdout: ((sys.stdout || "") + "\n" + (py.stdout || "")).trim(),
        dialect: DIALECT_POWERSHELL,
        note: posixNote + " (not usable as POSIX; spoke PowerShell)",
    };
}
// ---- shared PowerShell helpers (embedded in each script they are needed in) ----
function psPortFunc() {
    return [
        "function ClutchPort {",
        "  try { $c = New-Object Net.Sockets.TcpClient } catch { return 'UNKNOWN' }",
        "  $up = $false",
        "  try { $ar = $c.BeginConnect('127.0.0.1', " + REMOTE_API_PORT + ", $null, $null); if ($ar.AsyncWaitHandle.WaitOne(1000)) { $c.EndConnect($ar); $up = $true } } catch {}",
        "  try { $c.Close() } catch {}",
        "  if ($up) { return 'UP' }",
        "  return 'DOWN'",
        "}",
    ].join("\n");
}
function psHealthFunc() {
    return [
        "function ClutchHealth {",
        "  try {",
        `    $r = [Net.HttpWebRequest]::Create('http://127.0.0.1:${REMOTE_API_PORT}/api/health')`,
        "    $r.Proxy = $null",
        "    $r.Timeout = 3000",
        "    $resp = $r.GetResponse()",
        "    $s = [int]$resp.StatusCode",
        "    $resp.Close()",
        "    if ($s -eq 200) { return '200' }",
        "    return 'DOWN'",
        "  } catch { return 'DOWN' }",
        "}",
    ].join("\n");
}
// ---- individual commands ----
function mkdirScript(dir) {
    return [
        psHead(),
        "try { New-Item -ItemType Directory -Path " + psQuote(winPath(dir)) + " -Force -ErrorAction Stop | Out-Null } catch { Write-Output $_.Exception.Message; exit 1 }",
    ].join("\n");
}
function mkdirCmd(dir) {
    return psEncodedCommand(mkdirScript(dir));
}
function runningScript() {
    return [psHead(), psPortFunc(), "Write-Output (ClutchPort)"].join("\n");
}
function runningCmd(probe) {
    void probe;
    return psEncodedCommand(runningScript());
}
function healthScript() {
    return [psHead(), psHealthFunc(), "Write-Output (ClutchHealth)"].join("\n");
}
function healthCmd(probe) {
    void probe;
    return psEncodedCommand(healthScript());
}
function startScript(strategy, home, probe) {
    const dirWin = winPath(`${home}/.clutch-server`);
    const wd = cmdEscape(dirWin);
    const log = cmdEscape(`${dirWin}\\${WIN_LOG_NAME}`);
    let lines;
    if (strategy === "bundle") {
        const sup = winPath(`${home}/.clutch-server/agent-supervisor.exe`);
        const srv = winPath(`${home}/.clutch-server/agent-server.exe`);
        lines = [
            "@echo off",
            `cd /d "${wd}"`,
            `"${cmdEscape(sup)}" --port ${REMOTE_API_PORT} --idle-timeout 25 --agent-cmd "${cmdEscape(srv)}" >> "${log}" 2>&1`,
        ];
    }
    else {
        const py = winPath(windowsPython(probe || {}));
        lines = [
            "@echo off",
            `cd /d "${wd}"`,
            `set "PYTHONPATH=${wd}\\site-packages"`,
            `"${cmdEscape(py)}" -m agent.supervisor --port ${REMOTE_API_PORT} --idle-timeout 25 >> "${log}" 2>&1`,
        ];
    }
    const launcher = lines.join("\r\n") + "\r\n";
    return [
        psHead(),
        "$dir = " + psQuote(dirWin),
        `$launcher = Join-Path $dir ${psQuote(WIN_LAUNCHER_NAME)}`,
        `[IO.File]::WriteAllText($launcher, ${psQuote(launcher)}, [Text.Encoding]::Default)`,
        "$cmdline = 'cmd.exe /d /c \"\"' + $launcher + '\"\"'",
        "$r = $null",
        "try { $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmdline; CurrentDirectory = $dir } -ErrorAction Stop } catch { $r = $null }",
        "if (-not $r -or $r.ReturnValue -ne 0) {",
        "  try { Start-Process -FilePath 'cmd.exe' -ArgumentList @('/d','/c',('\"\"' + $launcher + '\"\"')) -WorkingDirectory $dir -WindowStyle Hidden -ErrorAction Stop } catch { Write-Output ('launch failed: ' + $_.Exception.Message); exit 1 }",
        "}",
    ].join("\n");
}
// START_WAIT_S in tunnel-bootstrap is 20 s at 500 ms ticks; this dialect waits
// the same 40 ticks inside PowerShell (the wait loop is a script of its own
// here, because the launcher returned through WMI before the server was born).
const WIN_START_TICKS = 40;
function startWaitScript() {
    return [
        psHead(),
        "$ErrorActionPreference='SilentlyContinue'",
        psPortFunc(),
        psHealthFunc(),
        "$seen = 'DOWN'",
        `for ($i = 0; $i -lt ${WIN_START_TICKS}; $i++) {`,
        "  $o = ClutchPort",
        "  if ($o -eq 'UNKNOWN') { Write-Output '__CLUTCH_START__ UNMEASURABLE'; exit 0 }",
        "  if ($o -eq 'UP') {",
        "    $h = ClutchHealth",
        "    if ($h -eq '200') { Write-Output '__CLUTCH_START__ SERVING'; exit 0 }",
        "    $seen = 'WEDGED'",
        "  }",
        "  Start-Sleep -Milliseconds 500",
        "}",
        "Write-Output ('__CLUTCH_START__ ' + $seen)",
    ].join("\n");
}
function startWaitCmd(probe) {
    void probe;
    return psEncodedCommand(startWaitScript());
}
function startCommand(strategy, home, probe) {
    return psEncodedCommand(startScript(strategy, home, probe || {}));
}
function stopScript(patterns) {
    const pats = (Array.isArray(patterns) ? patterns : []).map((p) => psQuote(p)).join(",");
    return [
        psHead(),
        "$ErrorActionPreference='SilentlyContinue'",
        "$pat = @(" + pats + ")",
        "$me = $PID",
        "foreach ($p in @(Get-CimInstance Win32_Process)) {",
        "  $cl = $p.CommandLine",
        "  if (-not $cl -or $p.ProcessId -eq $me) { continue }",
        "  foreach ($re in $pat) {",
        "    if ($cl -match $re) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue; break }",
        "  }",
        "}",
        "exit 0",
    ].join("\n");
}
function stopCmd(patterns, signal = "") {
    void signal; // Windows has no SIGTERM/SIGKILL split: Stop-Process terminates
    return psEncodedCommand(stopScript(patterns));
}
// A child's listening ports and whether it reports a run in flight, asked the
// Windows way: Win32_Process for argv, Get-NetTCPConnection (netstat fallback)
// for the ports — a session child listens on an ephemeral port (`--port 0`) —
// and one python call to ask every port in parallel, as the POSIX probe does.
const WIN_RUNS_PY = [
    "import json, sys, urllib.request",
    "from concurrent.futures import ThreadPoolExecutor",
    "def live(port):",
    "    try:",
    "        op = urllib.request.build_opener(urllib.request.ProxyHandler({}))",
    "        with op.open('http://127.0.0.1:%d/api/health' % port, timeout=2) as r:",
    "            b = json.loads(r.read().decode('utf-8', 'replace'))",
    "    except Exception:",
    "        return None",
    "    if isinstance(b, dict) and 'in_flight' in b:",
    "        return bool(b['in_flight'])",
    "    return None",
    "ports = [int(x) for x in sys.argv[1].split(',') if x.isdigit()]",
    "runs = 0",
    "doubt = 0",
    "with ThreadPoolExecutor(max_workers=min(32, len(ports))) as ex:",
    "    answers = list(ex.map(live, ports))",
    "for v in answers:",
    "    if v is None:",
    "        doubt += 1",
    "    elif v:",
    "        runs += 1",
    "print('%d %d' % (runs, doubt))",
].join("\n");
function runsScript(probe) {
    const py = psQuote(winPath(windowsPython(probe)));
    return [
        psHead(),
        "$ErrorActionPreference='SilentlyContinue'",
        "$pat1 = '(^|[\\s\"\\\\/])agent-server(\\.exe)?(\\s|$|\")'",
        "$pat2 = '(^|\\s)-m\\s+agent\\.server(\\s|$)'",
        "$ports = @()",
        "$doubt = 0",
        "foreach ($p in @(Get-CimInstance Win32_Process)) {",
        "  $cl = $p.CommandLine",
        "  if (-not $cl -or $p.ProcessId -eq $PID) { continue }",
        "  if (-not (($cl -match $pat1) -or ($cl -match $pat2))) { continue }",
        "  $lp = @(Get-NetTCPConnection -OwningProcess $p.ProcessId -State Listen -ErrorAction SilentlyContinue | ForEach-Object { $_.LocalPort })",
        "  if (-not $lp) { $lp = @(netstat -ano | Select-String -Pattern ('LISTENING\\s+' + $p.ProcessId + '$') | ForEach-Object { (($_.Line.Trim() -split '\\s+')[1]) -replace '.*:','' }) }",
        "  $lp = @($lp | Where-Object { \"$_\" -match '^\\d+$' } | Select-Object -Unique)",
        "  if (-not $lp) { $doubt++; continue }",
        "  foreach ($x in $lp) { $ports += $x }",
        "}",
        "if (-not $ports) { Write-Output ('__CLUTCH_RUNS__ 0 ' + $doubt); exit 0 }",
        "$csv = ($ports | Select-Object -Unique) -join ','",
        "$py = " + py,
        "$o = " + psRunPy("$py", WIN_RUNS_PY, "$csv") + " 2>$null",
        "if ($LASTEXITCODE -ne 0 -or -not $o) { Write-Output '__CLUTCH_RUNS__ ?'; exit 0 }",
        "$k = (@($o)[0].Trim() -split '\\s+')",
        "Write-Output ('__CLUTCH_RUNS__ ' + $k[0] + ' ' + ([int]$k[1] + $doubt))",
    ].join("\n");
}
function runsCmd(probe) {
    return psEncodedCommand(runsScript(probe));
}
const WIN_UNPACK_PY = [
    "import os, sys, tarfile",
    "tarfile.open(os.path.join(sys.argv[1], 'pylibs.tar.gz')).extractall(sys.argv[2])",
].join("\n");
function pylibsInstallScript(dir, probe) {
    const py = psQuote(winPath(windowsPython(probe)));
    return [
        psHead(),
        "$ErrorActionPreference='SilentlyContinue'",
        "$dir = " + psQuote(winPath(dir)),
        "$stage = Join-Path $dir 'pylibs.stage'",
        "$py = " + py,
        "if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue }",
        "New-Item -ItemType Directory -Path $stage -Force | Out-Null",
        psRunPy("$py", WIN_UNPACK_PY, '"$dir" "$stage"'),
        "if ($LASTEXITCODE -ne 0) { Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue; Write-Output 'unpack failed'; exit 1 }",
        "if (-not ((Test-Path -LiteralPath (Join-Path $stage 'site-packages') -PathType Container) -and (Test-Path -LiteralPath (Join-Path $stage 'agent') -PathType Container))) { Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue; Write-Output 'incomplete tree'; exit 1 }",
        "foreach ($n in @('site-packages','agent')) {",
        "  $old = Join-Path $dir ($n + '.old'); $new = Join-Path $dir $n; $src = Join-Path $stage $n",
        "  if (Test-Path -LiteralPath $old) { Remove-Item -LiteralPath $old -Recurse -Force -ErrorAction SilentlyContinue }",
        "  if (Test-Path -LiteralPath $new) { try { [IO.Directory]::Move($new, $old) } catch {} }",
        "  try { [IO.Directory]::Move($src, $new) } catch { Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue; Write-Output ('swap failed: ' + $_.Exception.Message); exit 1 }",
        "  if (Test-Path -LiteralPath $old) { Remove-Item -LiteralPath $old -Recurse -Force -ErrorAction SilentlyContinue }",
        "}",
        "Remove-Item -LiteralPath (Join-Path $dir 'pylibs.tar.gz') -Force -ErrorAction SilentlyContinue",
        "Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue",
        "exit 0",
    ].join("\n");
}
function pylibsInstallCmd(dir, probe) {
    return psEncodedCommand(pylibsInstallScript(dir, probe));
}
function bundleRenameScript(dir) {
    return [
        psHead(),
        "$dir = " + psQuote(winPath(dir)),
        "try {",
        "  Move-Item -LiteralPath (Join-Path $dir 'agent-server.new') -Destination (Join-Path $dir 'agent-server.exe') -Force -ErrorAction Stop",
        "  Move-Item -LiteralPath (Join-Path $dir 'agent-supervisor.new') -Destination (Join-Path $dir 'agent-supervisor.exe') -Force -ErrorAction Stop",
        "} catch { Write-Output $_.Exception.Message; exit 1 }",
    ].join("\n");
}
function bundleRenameCmd(dir) {
    return psEncodedCommand(bundleRenameScript(dir));
}
function writeMarkerScript(dir, version, strategy) {
    const d = psQuote(winPath(dir));
    return [
        psHead(),
        "try {",
        `  [IO.File]::WriteAllText((Join-Path ${d} 'VERSION'), ${psQuote(String(version))}, [Text.Encoding]::ASCII)`,
        `  [IO.File]::WriteAllText((Join-Path ${d} 'STRATEGY'), ${psQuote(String(strategy))}, [Text.Encoding]::ASCII)`,
        "} catch { Write-Output $_.Exception.Message; exit 1 }",
    ].join("\n");
}
function writeMarkerCmd(dir, version, strategy) {
    return psEncodedCommand(writeMarkerScript(dir, version, strategy));
}
function factsScript(dir) {
    return [
        psHead(),
        "$ErrorActionPreference='SilentlyContinue'",
        "$d = " + psQuote(winPath(dir)),
        "$root = [IO.Path]::GetPathRoot($d).TrimEnd('\\').TrimEnd(':')",
        "$dr = Get-PSDrive -Name $root",
        "if ($dr) { Write-Output ('drive ' + $dr.Name + ': used=' + [math]::Round($dr.Used/1GB,1) + 'GB free=' + [math]::Round($dr.Free/1GB,1) + 'GB') }",
        "$os = Get-CimInstance Win32_OperatingSystem",
        "if ($os) { Write-Output ('mem free=' + [math]::Round($os.FreePhysicalMemory/1024,1) + 'MB of ' + [math]::Round($os.TotalVisibleMemorySize/1024,1) + 'MB') }",
        "$cpu = (Get-CimInstance Win32_Processor | Measure-Object -Property LoadPercentage -Average).Average",
        "if ($cpu) { Write-Output ('cpu load=' + $cpu + '%') }",
    ].join("\n");
}
function factsCmd(dir) {
    return psEncodedCommand(factsScript(dir));
}
function startDiagScript(home) {
    const dir = winPath(`${home}/.clutch-server`);
    const log = winPath(`${home}/.clutch-server/${WIN_LOG_NAME}`);
    return [
        psHead(),
        "$ErrorActionPreference='SilentlyContinue'",
        "if (Test-Path -LiteralPath " + psQuote(log) + ") { Get-Content -LiteralPath " + psQuote(log) + " -Tail 40 }",
        "Get-ChildItem -LiteralPath " + psQuote(dir) + " | Select-Object Name,Length | Format-Table -AutoSize | Out-String",
        "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match '(^|[\\s\"\\\\/])agent-(server|supervisor)|-m\\s+agent\\.(server|supervisor)' } | Select-Object -First 5 | ForEach-Object { ($_.ProcessId.ToString() + ' ' + $_.CommandLine) }",
    ].join("\n");
}
function startDiagCmd(home) {
    return psEncodedCommand(startDiagScript(home || ""));
}
function uploadDiagScript(dir) {
    return [
        psHead(),
        "$ErrorActionPreference='SilentlyContinue'",
        "Get-ChildItem -LiteralPath " + psQuote(winPath(dir)) + " | Select-Object Name,Length | Format-Table -AutoSize | Out-String",
        "$root = [IO.Path]::GetPathRoot(" + psQuote(winPath(dir)) + ").TrimEnd('\\').TrimEnd(':')",
        "$dr = Get-PSDrive -Name $root",
        "if ($dr) { Write-Output ('free=' + [math]::Round($dr.Free/1GB,2) + 'GB') }",
    ].join("\n");
}
function uploadDiagCmd(dir) {
    return psEncodedCommand(uploadDiagScript(dir));
}
function processDiagScript() {
    return [
        psHead(),
        "$ErrorActionPreference='SilentlyContinue'",
        "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match '(^|[\\s\"\\\\/])agent-(server|supervisor)|-m\\s+agent\\.(server|supervisor)' } | Select-Object -First 5 | ForEach-Object { ($_.ProcessId.ToString() + ' ' + $_.CommandLine) }",
        "Get-NetTCPConnection -State Listen -LocalPort " + REMOTE_API_PORT + " -ErrorAction SilentlyContinue | Select-Object -First 3 | ForEach-Object { (@($_.LocalAddress, $_.LocalPort, $_.OwningProcess) -join ' ') }",
    ].join("\n");
}
function processDiagCmd() {
    return psEncodedCommand(processDiagScript());
}
function collectDiagnosticsScript(home) {
    const log = winPath(`${(home || "").replace(/\/$/, "")}/.clutch-server/${WIN_LOG_NAME}`);
    return [
        psHead(),
        "$ErrorActionPreference='SilentlyContinue'",
        "Write-Output '--- server log ---'",
        "if (Test-Path -LiteralPath " + psQuote(log) + ") { Get-Content -LiteralPath " + psQuote(log) + " -Tail 30 }",
        "Write-Output '--- ps ---'",
        "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'agent' } | Select-Object -First 5 | ForEach-Object { ($_.ProcessId.ToString() + ' ' + $_.CommandLine) }",
    ].join("\n");
}
function collectDiagnosticsCmd(home) {
    return psEncodedCommand(collectDiagnosticsScript(home || ""));
}
// One chunk of the SSH exec upload fallback (no SFTP subsystem on the host):
// base64 in, bytes appended through .NET. The encoded command carries the
// chunk as UTF-16 base64, so the client caps the chunk at 1500 base64 chars to
// stay under the smallest exec command ceiling (transport_defaults 6000 bytes).
function uploadChunkScript(remotePath, b64, first) {
    const p = psQuote(winPath(remotePath));
    if (first) {
        return [
            psHead(),
            "try { $b = [Convert]::FromBase64String(" + psQuote(b64) + "); [IO.File]::WriteAllBytes(" + p + ", $b) } catch { Write-Output $_.Exception.Message; exit 1 }",
        ].join("\n");
    }
    return [
        psHead(),
        "try { $b = [Convert]::FromBase64String(" + psQuote(b64) + "); $f = [IO.File]::Open(" + p + ", 'Append'); $f.Write($b, 0, $b.Length); $f.Close() } catch { Write-Output $_.Exception.Message; exit 1 }",
    ].join("\n");
}
function uploadChunkCmd(remotePath, b64, first) {
    return psEncodedCommand(uploadChunkScript(remotePath, b64, first));
}
const WIN_EXEC_B64_CHUNK = 1500;
// Win32-OpenSSH's SFTP subsystem addresses a drive path as `/C:/Users/…` (the
// server strips the leading slash to resolve the drive); the exec side wants
// the plain `C:/Users/…` form. Only used for the probe's forward-slash home.
function sftpPathFor(remotePath) {
    const p = String(remotePath == null ? "" : remotePath);
    if (/^[A-Za-z]:[\\/]/.test(p))
        return "/" + p.replace(/\\/g, "/");
    return p;
}
module.exports = {
    DIALECT_POSIX,
    DIALECT_POWERSHELL,
    WIN_EXEC_B64_CHUNK,
    dialectOf,
    winPath,
    psQuote,
    psEncodedCommand,
    windowsPython,
    posixProbeUsable,
    probeRemote,
    // raw scripts (tests decode the encoded command and read these)
    winProbeSystemScript,
    winProbePythonScript,
    winProbeAuxScript,
    mkdirScript,
    runningScript,
    healthScript,
    startScript,
    startWaitScript,
    stopScript,
    runsScript,
    pylibsInstallScript,
    bundleRenameScript,
    writeMarkerScript,
    factsScript,
    startDiagScript,
    uploadDiagScript,
    processDiagScript,
    collectDiagnosticsScript,
    uploadChunkScript,
    // encoded command builders
    winProbeSystemCmd,
    winProbePythonCmd,
    winProbeAuxCmd,
    mkdirCmd,
    runningCmd,
    healthCmd,
    startCommand,
    startWaitCmd,
    stopCmd,
    runsCmd,
    pylibsInstallCmd,
    bundleRenameCmd,
    writeMarkerCmd,
    factsCmd,
    startDiagCmd,
    uploadDiagCmd,
    processDiagCmd,
    collectDiagnosticsCmd,
    uploadChunkCmd,
    sftpPathFor,
};
