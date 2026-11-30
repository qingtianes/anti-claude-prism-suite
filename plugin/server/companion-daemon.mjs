/**
 * Companion Core Daemon Auto-Starter for Anti-Claude Prism Suite.
 *
 * Ensures the bundled Anti-Claude CDP & CUA Broker daemon (`runtime/core/daemon.mjs`)
 * accompanies Antigravity startup even when Windows boot auto-start (`.vbs` / `HKCU\Run`)
 * was blocked by file-association changes, Windows 11 24H2+ VBScript deprecation,
 * security software startup filters, Task Manager startup toggles, or mid-session crashes.
 *
 * Design guarantees:
 * - Zero external dependencies, zero VBScript requirement, AV-clean detached process creation.
 * - Strictly non-blocking async execution so MCP `initialize` latency remains 0ms.
 * - Respects user uninstall, `install-state.json` (`desktop: false`), `user/config.json` (`enabled: false`),
 *   and active `.install.lock` transactions (never resurrects an intentionally disabled or uninstalling kernel).
 * - Detects pre-reboot stale `daemon.pid` immediately via system boot timestamp (`Date.now() - os.uptime() * 1000`)
 *   and verifies live process command line to prevent post-reboot Windows PID reuse false positives.
 * - Uses atomic `.companion-wake.lock` to prevent duplicate daemon spawns when multiple windows open at once.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import {
  detectIsWsl,
  resolveSafeExecCwd,
  resolveWslInteropEnv
} from './account-vault.mjs';

export const DAEMON_CMD_PATTERN = /(?:^|[\\/ "'])daemon\.mjs(?:\s|$|["'])|anti-claude[\\/]+core[\\/]+daemon\.mjs/i;
const WAKE_LOCK_TTL_MS = 12000;
const BOOT_SKEW_TOLERANCE_MS = 15000;

const CLEAN_ENV_DROP_KEYS = [
  'ANTIGRAVITY_LS_ADDRESS',
  'ANTIGRAVITY_CSRF_TOKEN',
  'ANTIGRAVITY_AGENTAPI_EXE',
  'PRISM_FILES_BRAIN_DIR'
];

export function buildCleanDaemonEnv(baseEnv = process.env, { useElectronAsNode = false } = {}) {
  const env = {};
  for (const [k, v] of Object.entries(baseEnv || {})) {
    if (v === undefined) continue;
    if (CLEAN_ENV_DROP_KEYS.includes(k)) continue;
    if (/^ANTIGRAVITY_SIDECAR_/i.test(k)) continue;
    env[k] = v;
  }
  if (useElectronAsNode) {
    env.ELECTRON_RUN_AS_NODE = '1';
  } else {
    delete env.ELECTRON_RUN_AS_NODE;
  }
  return env;
}

function isSymbolicLinkOrMissingDir(targetPath, lstatSyncFn = fs.lstatSync) {
  try {
    const st = lstatSyncFn(targetPath, { throwIfNoEntry: false });
    if (!st) return { exists: false, symlink: false, isDir: false, isFile: false, mtimeMs: 0 };
    return {
      exists: true,
      symlink: Boolean(st.isSymbolicLink()),
      isDir: Boolean(st.isDirectory()),
      isFile: Boolean(st.isFile()),
      mtimeMs: Number(st.mtimeMs) || 0
    };
  } catch {
    return { exists: false, symlink: true, isDir: false, isFile: false, mtimeMs: 0 };
  }
}

function readJsonFileSafe(filePath, readFileSyncFn = fs.readFileSync) {
  try {
    return JSON.parse(readFileSyncFn(filePath, 'utf8'));
  } catch {
    return null;
  }
}

export function resolveDaemonNodeRuntime({
  platform = process.platform,
  execPath = process.execPath,
  nodeVersion = process.versions?.node || '0.0.0',
  isElectron = Boolean(process.versions?.electron),
  env = process.env,
  existsSyncFn = fs.existsSync
} = {}) {
  const major = parseInt(String(nodeVersion || '0').split('.')[0], 10) || 0;
  const execIsElectronLike =
    isElectron ||
    env?.ELECTRON_RUN_AS_NODE === '1' ||
    /(?:^|[\\/])(?:antigravity|electron)(?:\.exe)?$/i.test(String(execPath || '').trim());

  if (major >= 22 && execPath && existsSyncFn(execPath)) {
    return { bin: execPath, useElectronAsNode: execIsElectronLike };
  }

  if (platform === 'win32') {
    const pf = env?.ProgramFiles || 'C:\\Program Files';
    const pf86 = env?.['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const localApp = env?.LOCALAPPDATA || '';
    const profile = env?.USERPROFILE || os.homedir();
    const normExec = execPath ? path.win32.resolve(execPath).toLowerCase() : '';

    // When current process.execPath is Node < 22, Antigravity.exe (ELECTRON_RUN_AS_NODE=1) guarantees Node >= 22
    const agyCandidates = [
      localApp ? path.win32.join(localApp, 'Programs', 'Antigravity', 'Antigravity.exe') : '',
      localApp ? path.win32.join(localApp, 'Programs', 'antigravity', 'Antigravity.exe') : '',
      path.win32.join(pf, 'Antigravity', 'Antigravity.exe'),
      'D:\\Program Files\\Antigravity\\Antigravity.exe',
      path.win32.join(pf86, 'Antigravity', 'Antigravity.exe')
    ].filter(Boolean);
    for (const agy of agyCandidates) {
      if (existsSyncFn(agy)) {
        return { bin: agy, useElectronAsNode: true };
      }
    }

    const nodeCandidates = [
      path.win32.join(pf, 'nodejs', 'node.exe'),
      localApp ? path.win32.join(localApp, 'Programs', 'nodejs', 'node.exe') : '',
      profile ? path.win32.join(profile, '.volta', 'bin', 'node.exe') : '',
      path.win32.join(pf86, 'nodejs', 'node.exe')
    ].filter(Boolean);
    for (const cand of nodeCandidates) {
      if (path.win32.resolve(cand).toLowerCase() === normExec) continue;
      if (existsSyncFn(cand)) {
        return { bin: cand, useElectronAsNode: false };
      }
    }
  }

  if (execPath && existsSyncFn(execPath)) {
    return { bin: execPath, useElectronAsNode: execIsElectronLike };
  }
  return null;
}

function tryAcquireWakeLock(stateDir, { nowMs = Date.now(), fsMod = fs, pid = process.pid } = {}) {
  const lockPath = path.join(stateDir, '.companion-wake.lock');
  const payload = `${JSON.stringify({ pid, ts: nowMs })}\n`;
  const writeExclusive = () => {
    const fd = fsMod.openSync(lockPath, 'wx', 0o600);
    try {
      fsMod.writeFileSync(fd, payload, 'utf8');
    } finally {
      fsMod.closeSync(fd);
    }
  };

  try {
    writeExclusive();
    return { acquired: true, lockPath };
  } catch (err) {
    if (!err || err.code !== 'EEXIST') {
      return { acquired: false, reason: 'lock_error' };
    }
    try {
      const st = fsMod.lstatSync(lockPath, { throwIfNoEntry: false });
      if (st && st.isSymbolicLink()) {
        return { acquired: false, reason: 'lock_symlink' };
      }
      const parsed = readJsonFileSafe(lockPath, fsMod.readFileSync);
      const lockPid = Number(parsed?.pid) || 0;
      const lockTs = Number(parsed?.ts) || Number(st?.mtimeMs) || 0;
      let ownerAlive = false;
      if (lockPid > 0 && lockPid !== pid) {
        try {
          process.kill(lockPid, 0);
          ownerAlive = true;
        } catch (kErr) {
          if (kErr && kErr.code === 'EPERM') ownerAlive = true;
        }
      }
      if (lockTs > 0 && nowMs - lockTs < WAKE_LOCK_TTL_MS && (lockPid <= 0 || lockPid === pid || ownerAlive)) {
        return { acquired: false, reason: 'wake_in_progress' };
      }
      fsMod.rmSync(lockPath, { force: true });
      writeExclusive();
      return { acquired: true, lockPath };
    } catch {
      return { acquired: false, reason: 'wake_in_progress' };
    }
  }
}

export function defaultProbeProcessCmdLineAsync(pid, { platform = process.platform, env = process.env, execFileFn = execFile } = {}) {
  const numPid = Number(pid);
  if (!Number.isInteger(numPid) || numPid <= 0) {
    return Promise.resolve({ reachable: true, cmdLine: '' });
  }
  if (platform === 'linux') {
    try {
      const raw = fs.readFileSync(`/proc/${numPid}/cmdline`, 'utf8');
      return Promise.resolve({ reachable: true, cmdLine: raw.replace(/\0+/g, ' ').trim() });
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return Promise.resolve({ reachable: true, cmdLine: '' });
      }
      return Promise.resolve({ reachable: false, cmdLine: '' });
    }
  }
  if (platform === 'win32') {
    const sysRoot = String(env?.SystemRoot || env?.WINDIR || 'C:\\Windows').trim() || 'C:\\Windows';
    const psExe = path.win32.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const bin = fs.existsSync(psExe) ? psExe : 'powershell.exe';
    return new Promise((resolve) => {
      execFileFn(
        bin,
        ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${numPid}").CommandLine`],
        { encoding: 'utf8', timeout: 3500, windowsHide: true },
        (err, stdout) => {
          if (err) {
            resolve({ reachable: false, cmdLine: '' });
            return;
          }
          resolve({ reachable: true, cmdLine: String(stdout || '').trim() });
        }
      );
    });
  }
  return new Promise((resolve) => {
    execFileFn(
      'ps',
      ['-ww', '-p', String(numPid), '-o', 'command='],
      { encoding: 'utf8', timeout: 2000 },
      (err, stdout) => {
        if (err) {
          // On macOS/POSIX, `ps -p <dead>` exits 1 when PID no longer exists
          if (typeof err.code === 'number' && err.code === 1) {
            resolve({ reachable: true, cmdLine: '' });
            return;
          }
          resolve({ reachable: false, cmdLine: '' });
          return;
        }
        resolve({ reachable: true, cmdLine: String(stdout || '').trim() });
      }
    );
  });
}

const WIN32_CLEAN_SPAWN_PS_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$req = [Console]::In.ReadToEnd() | ConvertFrom-Json
$bin = [string]$req.bin
$daemonScript = [string]$req.daemonScript
$userDir = [string]$req.userDir
$workDir = [string]$req.cwd
$useElectron = [bool]$req.useElectronAsNode
function Quote-WinArg([string]$s) {
  if ($null -eq $s -or $s.Length -eq 0) { return '""' }
  if ($s -notmatch '[\s"]') { return $s }
  $escaped = [regex]::Replace($s, '(\\*)"', '$1$1\"')
  $escaped = [regex]::Replace($escaped, '(\\+)$', '$1$1')
  return '"' + $escaped + '"'
}
Remove-Item Env:ANTIGRAVITY_LS_ADDRESS,Env:ANTIGRAVITY_CSRF_TOKEN,Env:ANTIGRAVITY_AGENTAPI_EXE,Env:PRISM_FILES_BRAIN_DIR,Env:WSLENV -ErrorAction SilentlyContinue
Get-ChildItem Env:ANTIGRAVITY_SIDECAR_* -ErrorAction SilentlyContinue | ForEach-Object { Remove-Item ('Env:' + $_.Name) -ErrorAction SilentlyContinue }
$argStr = (Quote-WinArg $daemonScript) + ' --user-dir ' + (Quote-WinArg $userDir)
if (-not $useElectron) {
  try {
    $sw = [Activator]::CreateInstance([Type]::GetTypeFromCLSID([Guid]'9BA05972-F6A8-11CF-A442-00A0C90A8F39'))
    $hwnd = 0
    $disp = $sw.FindWindowSW(0, 0, 8, [ref]$hwnd, 1)
    if ($disp -and $disp.Document -and $disp.Document.Application) {
      $disp.Document.Application.ShellExecute($bin, $argStr, $workDir, 'open', 0)
      Write-Output '{"ok":true,"pid":0,"via":"explorer"}'
      exit 0
    }
  } catch {}
}
$psi = New-Object System.Diagnostics.ProcessStartInfo($bin, $argStr)
$psi.WorkingDirectory = $workDir
$psi.UseShellExecute = $false
$psi.RedirectStandardInput = $false
$psi.RedirectStandardOutput = $false
$psi.RedirectStandardError = $false
$psi.CreateNoWindow = $true
if ($useElectron) {
  $psi.EnvironmentVariables['ELECTRON_RUN_AS_NODE'] = '1'
} else {
  [void]$psi.EnvironmentVariables.Remove('ELECTRON_RUN_AS_NODE')
}
$started = [System.Diagnostics.Process]::Start($psi)
$outPid = if ($started) { [int]$started.Id } else { 0 }
Write-Output (ConvertTo-Json -Compress @{ ok = $true; pid = $outPid; via = 'process_start' })
`;

const WIN32_CLEAN_SPAWN_ENCODED = Buffer.from(WIN32_CLEAN_SPAWN_PS_SCRIPT, 'utf16le').toString('base64');

function spawnWin32DaemonZeroHandleLeakAsync({ bin, daemonScript, userDir, env, useElectronAsNode, execFileFn = execFile }) {
  const sysRoot = String(env?.SystemRoot || env?.WINDIR || 'C:\\Windows').trim() || 'C:\\Windows';
  const psCandidate = path.win32.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const psBin = fs.existsSync(psCandidate) ? psCandidate : 'powershell.exe';
  const childEnv = buildCleanDaemonEnv(env, { useElectronAsNode });
  const payload = JSON.stringify({
    bin,
    daemonScript,
    userDir,
    cwd: path.dirname(daemonScript),
    useElectronAsNode: Boolean(useElectronAsNode)
  });

  return new Promise((resolve) => {
    const child = execFileFn(
      psBin,
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', WIN32_CLEAN_SPAWN_ENCODED],
      { encoding: 'utf8', timeout: 6500, windowsHide: true, env: childEnv },
      (err, stdout) => {
        if (err) {
          resolve(0);
          return;
        }
        const lastLine = String(stdout || '').trim().split(/\r?\n/).filter(Boolean).pop() || '';
        try {
          const parsed = JSON.parse(lastLine);
          resolve(Number(parsed?.pid) || 0);
        } catch {
          resolve(0);
        }
      }
    );
    try {
      child?.stdin?.end(payload, 'utf8');
    } catch {}
  });
}

function defaultSpawnDetachedDaemon({ bin, daemonScript, userDir, stateDir, env, useElectronAsNode, platform = process.platform, fsMod = fs, spawnFn = spawn, execFileFn = execFile }) {
  // On Windows, libuv uv_spawn passes bInheritHandles=TRUE even when stdio='ignore', leaking MCP/shell pipes into daemon.mjs.
  // Spawn via Explorer ShellWindows / .NET ProcessStartInfo(RedirectStandard*=false -> bInheritHandles=FALSE) instead.
  if (platform === 'win32' && spawnFn === spawn) {
    return spawnWin32DaemonZeroHandleLeakAsync({
      bin,
      daemonScript,
      userDir,
      env,
      useElectronAsNode,
      execFileFn
    });
  }

  let logFd = null;
  let stdio = 'ignore';
  if (platform !== 'win32') {
    const logFile = path.join(stateDir, 'daemon.log');
    try {
      const logSt = fsMod.lstatSync(logFile, { throwIfNoEntry: false });
      if (!logSt || (!logSt.isSymbolicLink() && !logSt.isDirectory())) {
        logFd = fsMod.openSync(logFile, 'a', 0o600);
        stdio = ['ignore', logFd, logFd];
      }
    } catch {}
  }

  try {
    const childEnv = buildCleanDaemonEnv(env, { useElectronAsNode });
    const child = spawnFn(bin, [daemonScript, '--user-dir', userDir], {
      cwd: path.dirname(daemonScript),
      detached: true,
      windowsHide: true,
      env: childEnv,
      stdio
    });
    if (child && typeof child.unref === 'function') {
      child.unref();
    }
    return Number(child?.pid) || 0;
  } finally {
    if (logFd !== null) {
      try { fsMod.closeSync(logFd); } catch {}
    }
  }
}

const WSL_HOST_COMPANION_PS_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$profileDir = $env:USERPROFILE
if (-not $profileDir) {
  Write-Output '{"ok":true,"skipped":"no_userprofile"}'
  exit 0
}
$stateDir = Join-Path $profileDir '.gemini\antigravity\anti-claude'
$runtimeDir = Join-Path $stateDir 'runtime'
$coreDir = Join-Path $runtimeDir 'core'
$daemonScript = Join-Path $coreDir 'daemon.mjs'
$userDir = Join-Path $stateDir 'user'
if (-not (Test-Path -LiteralPath $daemonScript -PathType Leaf)) {
  Write-Output '{"ok":true,"skipped":"kernel_not_installed"}'
  exit 0
}
foreach ($p in @($stateDir, $runtimeDir, $coreDir, $daemonScript, $userDir)) {
  if (Test-Path -LiteralPath $p) {
    $it = Get-Item -LiteralPath $p -Force
    if (($it.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
      Write-Output '{"ok":false,"skipped":"unsafe_reparse_point"}'
      exit 0
    }
  }
}
$managedMarker = Join-Path $runtimeDir '.prism-managed'
$installStatePath = Join-Path $stateDir 'install-state.json'
if (-not (Test-Path -LiteralPath $managedMarker -PathType Leaf) -and -not (Test-Path -LiteralPath $installStatePath -PathType Leaf)) {
  Write-Output '{"ok":true,"skipped":"unmanaged_runtime"}'
  exit 0
}
$installLockPath = Join-Path $stateDir '.install.lock'
if (Test-Path -LiteralPath $installLockPath -PathType Leaf) {
  $lockAgeSec = ((Get-Date) - (Get-Item -LiteralPath $installLockPath -Force).LastWriteTime).TotalSeconds
  if ($lockAgeSec -lt 60) {
    Write-Output '{"ok":true,"skipped":"install_in_progress"}'
    exit 0
  }
}
if (Test-Path -LiteralPath $installStatePath -PathType Leaf) {
  try {
    $stObj = Get-Content -LiteralPath $installStatePath -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($null -ne $stObj.options -and $stObj.options.desktop -eq $false) {
      Write-Output '{"ok":true,"skipped":"cli_only_mode"}'
      exit 0
    }
  } catch {}
}
$cfgPath = Join-Path $userDir 'config.json'
if (Test-Path -LiteralPath $cfgPath -PathType Leaf) {
  try {
    $cfgObj = Get-Content -LiteralPath $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($cfgObj.enabled -eq $false) {
      Write-Output '{"ok":true,"skipped":"disabled_in_user_config"}'
      exit 0
    }
  } catch {}
}
$pidPath = Join-Path $stateDir 'daemon.pid'
$bootTimeUtc = $null
try {
  $osInfo = Get-CimInstance Win32_OperatingSystem -ErrorAction SilentlyContinue
  if ($osInfo -and $osInfo.LastBootUpTime) { $bootTimeUtc = $osInfo.LastBootUpTime.ToUniversalTime() }
} catch {}
function Test-LiveDaemonPidFile([string]$pFile, $bootUtc) {
  if (-not (Test-Path -LiteralPath $pFile -PathType Leaf)) { return 0 }
  try {
    $pidItem = Get-Item -LiteralPath $pFile -Force
    if ($null -ne $bootUtc -and $pidItem.LastWriteTimeUtc -lt $bootUtc.AddSeconds(-15)) { return 0 }
    $rawPid = (Get-Content -LiteralPath $pFile -Raw -Encoding UTF8).Trim()
    $parsedPid = 0
    if ([int]::TryParse($rawPid, [ref]$parsedPid) -and $parsedPid -gt 0) {
      $proc = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $parsedPid) -ErrorAction SilentlyContinue
      if ($proc -and [string]$proc.CommandLine -match '(?:^|[\\/\s"])daemon\.mjs(?:\s|"|$)') {
        return $parsedPid
      }
    }
  } catch {}
  return 0
}
$runningPid = Test-LiveDaemonPidFile $pidPath $bootTimeUtc
if ($runningPid -gt 0) {
  Write-Output (ConvertTo-Json -Compress @{ ok = $true; action = 'already_running'; pid = $runningPid })
  exit 0
}
$wakeLock = Join-Path $stateDir '.companion-wake.lock'
$nowEpoch = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
$lockAcquired = $false
try {
  if (Test-Path -LiteralPath $wakeLock) {
    $lkItem = Get-Item -LiteralPath $wakeLock -Force
    if (($lkItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
      Write-Output '{"ok":false,"skipped":"unsafe_reparse_point"}'
      exit 0
    }
    $ageMs = ((Get-Date) - $lkItem.LastWriteTime).TotalMilliseconds
    if ($ageMs -ge 12000) {
      Remove-Item -LiteralPath $wakeLock -Force -ErrorAction SilentlyContinue
    }
  }
  $fs = [System.IO.File]::Open($wakeLock, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
  try {
    $bytes = [System.Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -Compress @{ pid = $PID; ts = $nowEpoch }))
    $fs.Write($bytes, 0, $bytes.Length)
  } finally {
    $fs.Dispose()
  }
  $lockAcquired = $true
} catch {
  Write-Output '{"ok":true,"action":"wake_in_progress"}'
  exit 0
}
if (-not $lockAcquired) {
  Write-Output '{"ok":true,"action":"wake_in_progress"}'
  exit 0
}
$postLockPid = Test-LiveDaemonPidFile $pidPath $bootTimeUtc
if ($postLockPid -gt 0) {
  Remove-Item -LiteralPath $wakeLock -Force -ErrorAction SilentlyContinue
  Write-Output (ConvertTo-Json -Compress @{ ok = $true; action = 'already_running'; pid = $postLockPid })
  exit 0
}
function Test-Node22Exe([string]$p) {
  if (-not $p -or -not (Test-Path -LiteralPath $p -PathType Leaf)) { return $false }
  try {
    return ([System.Diagnostics.FileVersionInfo]::GetVersionInfo($p).FileMajorPart -ge 22)
  } catch {
    return $false
  }
}
$nodeExe = ''
$useElectron = $false
$pf86Dir = [Environment]::GetEnvironmentVariable('ProgramFiles(x86)')
$nodeCands = @(
  (Join-Path $env:ProgramFiles 'nodejs\node.exe'),
  (Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe'),
  (Join-Path $profileDir '.volta\bin\node.exe'),
  $(if ($pf86Dir) { Join-Path $pf86Dir 'nodejs\node.exe' } else { '' })
)
foreach ($c in $nodeCands) {
  if (Test-Node22Exe $c) { $nodeExe = $c; break }
}
if (-not $nodeExe) {
  $cmdNode = Get-Command node.exe -ErrorAction SilentlyContinue
  if ($cmdNode -and $cmdNode.Source -and (Test-Node22Exe $cmdNode.Source)) {
    $nodeExe = $cmdNode.Source
  }
}
if (-not $nodeExe) {
  $agyCands = @(
    (Join-Path $env:LOCALAPPDATA 'Programs\Antigravity\Antigravity.exe'),
    (Join-Path $env:LOCALAPPDATA 'Programs\antigravity\Antigravity.exe'),
    (Join-Path $env:ProgramFiles 'Antigravity\Antigravity.exe'),
    'D:\Program Files\Antigravity\Antigravity.exe',
    $(if ($pf86Dir) { Join-Path $pf86Dir 'Antigravity\Antigravity.exe' } else { '' })
  )
  foreach ($a in $agyCands) {
    if ($a -and (Test-Path -LiteralPath $a -PathType Leaf)) {
      $nodeExe = $a
      $useElectron = $true
      break
    }
  }
}
if (-not $nodeExe) {
  Write-Output '{"ok":false,"skipped":"no_node_runtime"}'
  exit 0
}
function Quote-WinArg([string]$s) {
  if ($null -eq $s -or $s.Length -eq 0) { return '""' }
  if ($s -notmatch '[\s"]') { return $s }
  $escaped = [regex]::Replace($s, '(\\*)"', '$1$1\"')
  $escaped = [regex]::Replace($escaped, '(\\+)$', '$1$1')
  return '"' + $escaped + '"'
}
Remove-Item Env:ANTIGRAVITY_LS_ADDRESS,Env:ANTIGRAVITY_CSRF_TOKEN,Env:ANTIGRAVITY_AGENTAPI_EXE,Env:PRISM_FILES_BRAIN_DIR,Env:WSLENV -ErrorAction SilentlyContinue
Get-ChildItem Env:ANTIGRAVITY_SIDECAR_* -ErrorAction SilentlyContinue | ForEach-Object { Remove-Item ('Env:' + $_.Name) -ErrorAction SilentlyContinue }
$argStr = (Quote-WinArg $daemonScript) + ' --user-dir ' + (Quote-WinArg $userDir)
$launchedVia = ''
if (-not $useElectron) {
  try {
    $sw = [Activator]::CreateInstance([Type]::GetTypeFromCLSID([Guid]'9BA05972-F6A8-11CF-A442-00A0C90A8F39'))
    $hwnd = 0
    $disp = $sw.FindWindowSW(0, 0, 8, [ref]$hwnd, 1)
    if ($disp -and $disp.Document -and $disp.Document.Application) {
      $disp.Document.Application.ShellExecute($nodeExe, $argStr, $coreDir, 'open', 0)
      $launchedVia = 'explorer'
    }
  } catch {}
}
if (-not $launchedVia) {
  $psi = New-Object System.Diagnostics.ProcessStartInfo($nodeExe, $argStr)
  $psi.WorkingDirectory = $coreDir
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  if ($useElectron) {
    $psi.EnvironmentVariables['ELECTRON_RUN_AS_NODE'] = '1'
  } else {
    [void]$psi.EnvironmentVariables.Remove('ELECTRON_RUN_AS_NODE')
  }
  $started = [System.Diagnostics.Process]::Start($psi)
  $launchedVia = if ($started) { 'process_start:' + $started.Id } else { 'process_start' }
}
Write-Output (ConvertTo-Json -Compress @{ ok = $true; action = 'spawned'; method = $launchedVia; useElectron = $useElectron })
`;

const WSL_HOST_COMPANION_ENCODED = Buffer.from(WSL_HOST_COMPANION_PS_SCRIPT, 'utf16le').toString('base64');

async function ensureWindowsHostDaemonFromWsl({
  env = process.env,
  homeDir = os.homedir(),
  fsMod = fs,
  execFileFn = execFile
} = {}) {
  const wslPs = '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe';
  if (!fsMod.existsSync(wslPs)) {
    return { ok: true, skipped: 'wsl_interop_unavailable' };
  }
  const safeCwd = resolveSafeExecCwd({ isWsl: true, platform: 'linux', existsSync: fsMod.existsSync, homeDir });
  const execEnv = resolveWslInteropEnv(env, true, {
    existsSync: fsMod.existsSync,
    readdirSync: fsMod.readdirSync,
    statSync: fsMod.statSync
  });

  return new Promise((resolve) => {
    execFileFn(
      wslPs,
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', WSL_HOST_COMPANION_ENCODED],
      { encoding: 'utf8', timeout: 8000, windowsHide: true, cwd: safeCwd, env: execEnv },
      (err, stdout) => {
        if (err) {
          resolve({ ok: false, skipped: 'wsl_ps_failed', error: String(err?.message || err).slice(0, 200) });
          return;
        }
        const lastLine = String(stdout || '').trim().split(/\r?\n/).filter(Boolean).pop() || '';
        try {
          resolve(JSON.parse(lastLine));
        } catch {
          resolve({ ok: false, skipped: 'wsl_ps_bad_json' });
        }
      }
    );
  });
}

export async function ensureCompanionCoreDaemon({
  platform = process.platform,
  isWsl = detectIsWsl({ platform }),
  homeDir = os.homedir(),
  env = process.env,
  execPath = process.execPath,
  nodeVersion = process.versions?.node || '0.0.0',
  isElectron = Boolean(process.versions?.electron),
  nowFn = () => Date.now(),
  uptimeFn = () => os.uptime(),
  fsMod = fs,
  killProbe = process.kill,
  probeCmdLineAsync = defaultProbeProcessCmdLineAsync,
  spawnDaemonFn = defaultSpawnDetachedDaemon,
  execFileFn = execFile
} = {}) {
  if (
    env?.PRISM_DISABLE_COMPANION_DAEMON === '1' ||
    env?.ANTI_CLAUDE_NO_LAUNCHD === '1' ||
    env?.CLAUDE_UX_NO_LAUNCHD === '1'
  ) {
    return { ok: true, skipped: 'disabled_by_env' };
  }

  if (platform === 'linux' && isWsl && !env?.ANTI_CLAUDE_STATE_DIR && !env?.ANTI_CLAUDE_USER_DIR) {
    return ensureWindowsHostDaemonFromWsl({ env, homeDir, fsMod, execFileFn });
  }

  const stateDir = env?.ANTI_CLAUDE_STATE_DIR
    ? path.resolve(env.ANTI_CLAUDE_STATE_DIR)
    : path.join(homeDir, '.gemini', 'antigravity', 'anti-claude');
  const userDir = env?.ANTI_CLAUDE_USER_DIR
    ? path.resolve(env.ANTI_CLAUDE_USER_DIR)
    : path.join(stateDir, 'user');
  const runtimeDir = path.join(stateDir, 'runtime');
  const coreDir = path.join(runtimeDir, 'core');
  const daemonScript = path.join(coreDir, 'daemon.mjs');

  const checkEligibilitySync = (curNowMs) => {
    for (const checkPath of [stateDir, runtimeDir, coreDir, daemonScript, userDir]) {
      const info = isSymbolicLinkOrMissingDir(checkPath, fsMod.lstatSync);
      if (info.symlink) {
        return { eligible: false, result: { ok: false, skipped: 'unsafe_symlink' } };
      }
    }

    const scriptInfo = isSymbolicLinkOrMissingDir(daemonScript, fsMod.lstatSync);
    if (!scriptInfo.exists || !scriptInfo.isFile) {
      return { eligible: false, result: { ok: true, skipped: 'kernel_not_installed' } };
    }

    const hasManagedMarker = fsMod.existsSync(path.join(runtimeDir, '.prism-managed'));
    const installStatePath = path.join(stateDir, 'install-state.json');
    const hasInstallState = fsMod.existsSync(installStatePath);
    if (!hasManagedMarker && !hasInstallState) {
      return { eligible: false, result: { ok: true, skipped: 'unmanaged_runtime' } };
    }

    const installLockPath = path.join(stateDir, '.install.lock');
    const installLockInfo = isSymbolicLinkOrMissingDir(installLockPath, fsMod.lstatSync);
    if (installLockInfo.exists) {
      const lockParsed = readJsonFileSafe(installLockPath, fsMod.readFileSync);
      const lockOwnerPid = Number(lockParsed?.pid) || 0;
      let lockOwnerAlive = false;
      if (lockOwnerPid > 0 && lockOwnerPid !== process.pid) {
        try {
          killProbe(lockOwnerPid, 0);
          lockOwnerAlive = true;
        } catch (err) {
          if (err && err.code === 'EPERM') lockOwnerAlive = true;
        }
      }
      if (lockOwnerAlive || curNowMs - installLockInfo.mtimeMs < 60000) {
        return { eligible: false, result: { ok: true, skipped: 'install_in_progress' } };
      }
    }

    if (hasInstallState) {
      const st = readJsonFileSafe(installStatePath, fsMod.readFileSync);
      if (st && st.options && st.options.desktop === false) {
        return { eligible: false, result: { ok: true, skipped: 'cli_only_mode' } };
      }
    }

    const userConfigPath = path.join(userDir, 'config.json');
    if (fsMod.existsSync(userConfigPath)) {
      const cfg = readJsonFileSafe(userConfigPath, fsMod.readFileSync);
      if (cfg && cfg.enabled === false) {
        return { eligible: false, result: { ok: true, skipped: 'disabled_in_user_config' } };
      }
    }

    return { eligible: true };
  };

  const nowMs = nowFn();
  const initialCheck = checkEligibilitySync(nowMs);
  if (!initialCheck.eligible) {
    return initialCheck.result;
  }

  const pidFile = path.join(stateDir, 'daemon.pid');
  const pidStat = isSymbolicLinkOrMissingDir(pidFile, fsMod.lstatSync);
  const bootTimeMs = nowMs - Math.max(0, Number(uptimeFn()) || 0) * 1000;
  let spawnReason = 'missing_pid';

  if (pidStat.exists && pidStat.isFile && !pidStat.symlink) {
    let parsedPid = 0;
    try {
      parsedPid = parseInt(String(fsMod.readFileSync(pidFile, 'utf8') || '').trim(), 10) || 0;
    } catch {
      parsedPid = 0;
    }

    if (parsedPid > 0) {
      if (pidStat.mtimeMs > 0 && pidStat.mtimeMs < bootTimeMs - BOOT_SKEW_TOLERANCE_MS) {
        spawnReason = 'stale_before_boot';
      } else {
        let aliveSignalOk = false;
        let signalErrCode = '';
        try {
          killProbe(parsedPid, 0);
          aliveSignalOk = true;
        } catch (err) {
          signalErrCode = String(err?.code || '');
        }

        if (!aliveSignalOk && signalErrCode === 'ESRCH') {
          spawnReason = 'pid_dead';
        } else if (!aliveSignalOk && signalErrCode === 'EPERM') {
          // Elevated or foreign-user process reused the PID; cannot be our own user-level daemon
          spawnReason = 'pid_eperm_foreign';
        } else if (aliveSignalOk) {
          const probe = await probeCmdLineAsync(parsedPid, { platform, env, execFileFn });
          if (probe.reachable) {
            if (probe.cmdLine && DAEMON_CMD_PATTERN.test(probe.cmdLine)) {
              return { ok: true, action: 'already_running', pid: parsedPid };
            }
            spawnReason = 'pid_reused_or_exited';
          } else {
            // Process exists in current boot session and command-line probe is restricted; avoid duplicate spawn
            return { ok: true, action: 'already_running_unverified', pid: parsedPid };
          }
        }
      }
    }
  }

  const lockRes = tryAcquireWakeLock(stateDir, { nowMs: nowFn(), fsMod });
  if (!lockRes.acquired) {
    return { ok: true, action: lockRes.reason || 'wake_in_progress' };
  }

  // Re-verify after async probe & lock acquisition so concurrent uninstall/disable or sibling winner never double-spawns
  const postLockNowMs = nowFn();
  const postLockCheck = checkEligibilitySync(postLockNowMs);
  if (!postLockCheck.eligible) {
    try { fsMod.rmSync(lockRes.lockPath, { force: true }); } catch {}
    return postLockCheck.result;
  }

  const postLockPidStat = isSymbolicLinkOrMissingDir(pidFile, fsMod.lstatSync);
  const postLockBootMs = postLockNowMs - Math.max(0, Number(uptimeFn()) || 0) * 1000;
  if (postLockPidStat.exists && postLockPidStat.isFile && !postLockPidStat.symlink) {
    let rePid = 0;
    try {
      rePid = parseInt(String(fsMod.readFileSync(pidFile, 'utf8') || '').trim(), 10) || 0;
    } catch {
      rePid = 0;
    }
    if (rePid > 0 && !(postLockPidStat.mtimeMs > 0 && postLockPidStat.mtimeMs < postLockBootMs - BOOT_SKEW_TOLERANCE_MS)) {
      let reAlive = false;
      try {
        killProbe(rePid, 0);
        reAlive = true;
      } catch {}
      if (reAlive) {
        const reProbe = await probeCmdLineAsync(rePid, { platform, env, execFileFn });
        if (!reProbe.reachable || (reProbe.cmdLine && DAEMON_CMD_PATTERN.test(reProbe.cmdLine))) {
          try { fsMod.rmSync(lockRes.lockPath, { force: true }); } catch {}
          return {
            ok: true,
            action: reProbe.reachable ? 'already_running' : 'already_running_unverified',
            pid: rePid
          };
        }
      }
    }
  }

  const rt = resolveDaemonNodeRuntime({
    platform,
    execPath,
    nodeVersion,
    isElectron,
    env,
    existsSyncFn: fsMod.existsSync
  });
  if (!rt || !rt.bin) {
    try { fsMod.rmSync(lockRes.lockPath, { force: true }); } catch {}
    return { ok: false, skipped: 'no_node_runtime' };
  }

  const spawnedPid = await Promise.resolve(
    spawnDaemonFn({
      bin: rt.bin,
      daemonScript,
      userDir,
      stateDir,
      env,
      useElectronAsNode: rt.useElectronAsNode,
      platform,
      fsMod,
      execFileFn
    })
  );

  return {
    ok: true,
    action: 'spawned',
    reason: spawnReason,
    pid: spawnedPid,
    useElectronAsNode: rt.useElectronAsNode
  };
}

export function createThrottledCompanionChecker({
  minIntervalMs = 30000,
  runner = ensureCompanionCoreDaemon,
  nowFn = () => Date.now()
} = {}) {
  const cooldownMs = Math.max(0, Number(minIntervalMs) || 0);
  let inFlightPromise = null;
  let lastCompletedAtMs = 0;

  return function triggerCompanionCheck({ force = false } = {}) {
    if (inFlightPromise) return inFlightPromise;
    const now = nowFn();
    if (!force && lastCompletedAtMs > 0 && now - lastCompletedAtMs < cooldownMs) {
      return Promise.resolve({ ok: true, throttled: true });
    }
    inFlightPromise = Promise.resolve()
      .then(() => runner())
      .catch(() => ({ ok: false, skipped: 'checker_error' }))
      .finally(() => {
        lastCompletedAtMs = nowFn();
        inFlightPromise = null;
      });
    return inFlightPromise;
  };
}
