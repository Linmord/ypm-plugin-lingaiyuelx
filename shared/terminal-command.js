// 生成可直接粘贴到系统终端的日志查看命令，不依赖 Node，也不启动本机程序。
// 命令运行由用户手动在终端完成，插件只负责写入刷新脚本并复制命令。

function hostApi() {
  return typeof host !== 'undefined' ? host : null;
}

export function normalizeHostPlatform(value) {
  const key = String(value || '').toLowerCase();
  if (key === 'windows' || key === 'win32') return 'win32';
  if (key === 'darwin' || key === 'macos' || key === 'mac') return 'darwin';
  if (key === 'linux') return 'linux';
  return key;
}

function currentPlatform() {
  const api = hostApi();
  const fallback = typeof process !== 'undefined' && process ? process.platform : '';
  return normalizeHostPlatform(api?.platform || fallback);
}

function trimEnd(value) {
  return String(value || '').replace(/[\\/]+$/, '');
}

function joinPath(base, ...parts) {
  const sep = currentPlatform() === 'win32' ? '\\' : '/';
  const root = trimEnd(base).replace(/[\\/]+/g, sep);
  const tail = parts
    .map((part) => String(part).replace(/^[\\/]+|[\\/]+$/g, '').replace(/[\\/]+/g, sep))
    .filter(Boolean);
  return [root, ...tail].join(sep);
}

function fileUrlToPath(url) {
  const text = String(url || '');
  if (!/^file:\/\//i.test(text)) return '';
  let rest = text.slice(7);
  try { rest = decodeURIComponent(rest); } catch (_) { /* 保留原样 */ }
  if (/^\/[A-Za-z]:\//.test(rest)) rest = rest.slice(1);
  return currentPlatform() === 'win32' ? rest.replace(/\//g, '\\') : rest;
}

function psQuote(value) {
  return "'" + String(value).replace(/'/g, "''") + "'";
}

function shQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

function logPaths(api) {
  const dataDir = trimEnd(api?.dataDir);
  const diag = dataDir ? joinPath(dataDir, 'files', 'logs', 'diagnostics.log') : '';
  return { diag };
}

export function buildWindowsLogScript(paths) {
  const diag = psQuote(paths.diag);
  return [
    "$Host.UI.RawUI.WindowTitle = '小林的音源扩展 · 终端日志'",
    '$diag = ' + diag,
    "Write-Host '小林的音源扩展 · 终端日志（新增日志自动追加，Ctrl+C 退出）' -ForegroundColor Cyan",
    "Write-Host ('文件：' + $diag) -ForegroundColor DarkGray",
    'while (-not (Test-Path -LiteralPath $diag)) { Start-Sleep -Milliseconds 500 }',
    '$first = $true',
    '$anchor = @()',
    "$lastStamp = ''",
    'while ($true) {',
    '  Start-Sleep -Milliseconds 300',
    '  $info = Get-Item -LiteralPath $diag -ErrorAction SilentlyContinue',
    '  if (-not $info) { continue }',
    "  $stamp = [string]$info.Length + '|' + [string]$info.LastWriteTimeUtc.Ticks",
    '  if ($stamp -eq $lastStamp) { continue }',
    '  try { $lines = [System.IO.File]::ReadAllLines($diag, [System.Text.Encoding]::UTF8) } catch { continue }',
    '  $lastStamp = $stamp',
    '  $nonEmpty = @($lines | Where-Object { $_.Trim().Length -gt 0 })',
    '  if ($nonEmpty.Count -eq 0) { continue }',
    '  if ($first) {',
    '    $start = [Math]::Max(0, $nonEmpty.Count - 200)',
    '    for ($i = $start; $i -lt $nonEmpty.Count; $i++) { Write-Host $nonEmpty[$i] }',
    '    $first = $false',
    '  } else {',
    '    $found = -1',
    '    for ($i = $nonEmpty.Count - $anchor.Count; $i -ge 0; $i--) {',
    '      $ok = $true',
    '      for ($j = 0; $j -lt $anchor.Count; $j++) {',
    '        if ($nonEmpty[$i + $j] -ne $anchor[$j]) { $ok = $false; break }',
    '      }',
    '      if ($ok) { $found = $i; break }',
    '    }',
    '    if ($found -ge 0) {',
    '      for ($i = $found + $anchor.Count; $i -lt $nonEmpty.Count; $i++) { Write-Host $nonEmpty[$i] }',
    '    } else {',
    '      $start = [Math]::Max(0, $nonEmpty.Count - 20)',
    '      for ($i = $start; $i -lt $nonEmpty.Count; $i++) { Write-Host $nonEmpty[$i] }',
    '    }',
    '  }',
    '  $take = [Math]::Min(3, $nonEmpty.Count)',
    '  $anchor = @($nonEmpty[($nonEmpty.Count - $take)..($nonEmpty.Count - 1)])',
    '}',
    '',
  ].join('\r\n');
}

export function buildUnixLogScript(paths) {
  const diag = shQuote(paths.diag);
  return [
    '#!/bin/sh',
    "printf '\\033]0;%s\\007' '小林的音源扩展 · 终端日志'",
    "printf '%s\\n' '小林的音源扩展 · 终端日志（新增日志自动追加，Ctrl+C 退出）'",
    'printf \'%s\\n\' ' + shQuote('文件：' + paths.diag),
    'anchor_file="$(mktemp)"',
    'rm -f "$anchor_file"',
    'first=1',
    'while true; do',
    '  if [ -f ' + diag + ' ]; then',
    '    awk -v anchor_file="$anchor_file" -v first="$first" \'',
    '      { line[++n] = $0 }',
    '      END {',
    '        ac = 0',
    '        if (!first) {',
    '          while ((getline a < anchor_file) > 0) anchor[++ac] = a',
    '          close(anchor_file)',
    '        }',
    '        if (first) {',
    '          start = n - 199; if (start < 1) start = 1',
    '          for (i = start; i <= n; i++) if (line[i] != "") print line[i]',
    '        } else {',
    '          found = 0',
    '          if (ac > 0) {',
    '            for (i = 1; i + ac - 1 <= n; i++) {',
    '              ok = 1',
    '              for (j = 1; j <= ac; j++) if (line[i + j - 1] != anchor[j]) { ok = 0; break }',
    '              if (ok) { found = i; break }',
    '            }',
    '          }',
    '          if (found > 0) {',
    '            for (i = found + ac; i <= n; i++) if (line[i] != "") print line[i]',
    '          } else {',
    '            start = n - 19; if (start < 1) start = 1',
    '            for (i = start; i <= n; i++) if (line[i] != "") print line[i]',
    '          }',
    '        }',
    '        c = 0',
    '        for (i = n; i >= 1 && c < 3; i--) if (line[i] != "") last[++c] = line[i]',
    '        printf "" > anchor_file',
    '        for (i = c; i >= 1; i--) print last[i] > anchor_file',
    '        close(anchor_file)',
    '      }\' ' + diag,
    '    first=0',
    '  fi',
    '  sleep 0.4',
    'done',
    '',
  ].join('\n');
}

export function buildTerminalLogCommand() {
  const api = hostApi();
  if (!api) return { ok: false, error: '宿主环境不可用' };
  const platform = currentPlatform();
  if (!['win32', 'darwin', 'linux'].includes(platform)) return { ok: false, error: '暂不支持当前系统' };
  if (!api.files || typeof api.files.write !== 'function') return { ok: false, error: '当前宿主不支持文件写入' };
  const paths = logPaths(api);
  if (!paths.diag) return { ok: false, error: '无法确定日志目录' };
  const isWindows = platform === 'win32';
  const scriptName = isWindows ? 'logs/open-terminal-logs.ps1' : 'logs/open-terminal-logs.sh';
  const content = isWindows ? buildWindowsLogScript(paths) : buildUnixLogScript(paths);
  let savedUrl = '';
  try {
    savedUrl = api.files.write(scriptName, isWindows ? '\uFEFF' + content : content) || '';
  } catch (e) {
    return { ok: false, error: '写入终端脚本失败：' + (e?.message || e) };
  }
  let scriptPath = '';
  if (api.dataDir) scriptPath = joinPath(api.dataDir, 'files', scriptName);
  if (!scriptPath) scriptPath = fileUrlToPath(savedUrl);
  if (!scriptPath) return { ok: false, error: '无法确定终端脚本路径' };
  const command = isWindows
    ? 'powershell.exe -NoLogo -NoExit -ExecutionPolicy Bypass -File "' + scriptPath.replace(/"/g, '\\"') + '"'
    : 'sh ' + shQuote(scriptPath);
  return { ok: true, command, scriptPath };
}
