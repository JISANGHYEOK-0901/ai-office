// 터미널 AI 열기: 프로그램 폴더에서 공식 claude·codex CLI를 OS 기본 터미널로 연다(IntelliJ 없이 쓰기).
// 실행 파일은 레포의 launch/<엔진>.command(macOS)·launch/<엔진>.cmd(Windows)이고,
// 대시보드 "터미널 AI" 버튼과 바탕화면 아이콘(npm run shortcut)이 같은 파일을 연다.
// 로그인·토큰은 다루지 않는다. 각 CLI가 사용자 계정에 저장한 로그인을 그대로 쓴다.
import { spawn, spawnSync } from 'node:child_process';
import { lstatSync, readlinkSync, symlinkSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { programRoot } from './paths.mjs';

export const TERMINAL_ENGINES = ['claude', 'codex'];
const ENGINE_LABEL = { claude: 'Claude', codex: 'Codex' };

export function isTerminalPlatform(platform = process.platform) {
  return platform === 'darwin' || platform === 'win32';
}

// 엔진별 실행 파일 경로. 지원하지 않는 OS면 null
export function launcherPath(engine, { program = programRoot(), platform = process.platform } = {}) {
  if (!TERMINAL_ENGINES.includes(engine) || !isTerminalPlatform(platform)) return null;
  return join(program, 'launch', `${engine}.${platform === 'win32' ? 'cmd' : 'command'}`);
}

// Windows 터미널(wt)에서 AI Office 세션을 모으는 창 이름. 여러 세션이 이 창 하나에 탭으로 열린다
export const WINDOWS_TERMINAL_WINDOW = 'ai-office';

export function tabTitle(engine) {
  return `AI Office ${ENGINE_LABEL[engine] ?? engine}`;
}

// Windows 터미널 새 탭 인자: 이름 붙인 창(없으면 새로 만듦)에 탭을 더하고 실행 파일을 cmd로 실행한다
export function windowsTabArgs(file, engine) {
  return ['-w', WINDOWS_TERMINAL_WINDOW, 'new-tab', '--title', tabTitle(engine), 'cmd.exe', '/c', file];
}

// 바로 가기(.lnk) Arguments 칸용 한 줄. Windows 경로에는 큰따옴표가 올 수 없으므로 공백이 있으면 감싸기만 한다
export function windowsArgLine(args) {
  return args.map((arg) => (/\s/.test(arg) ? `"${arg}"` : arg)).join(' ');
}

// 실행 파일 열기 명령(인자 배열, 셸 없음): macOS는 open(.command → 터미널 새 창),
// Windows는 tabs면 wt(AI Office 창의 새 탭), 아니면 explorer(.cmd → 새 콘솔 창)
export function openTerminalCommand(file, platform = process.platform, { engine = 'claude', tabs = false } = {}) {
  if (platform === 'darwin') return { command: 'open', args: [file] };
  if (platform === 'win32') return tabs ? { command: 'wt.exe', args: windowsTabArgs(file, engine) } : { command: 'explorer', args: [file] };
  return null;
}

function launchDetached({ command, args }, { hide = true, onError = () => {} } = {}) {
  const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: hide });
  child.on('error', onError);
  child.unref();
}

export function defaultOpenTerminal(file, { engine = 'claude' } = {}) {
  const cmd = openTerminalCommand(file);
  if (!cmd) throw new Error('이 운영체제에서는 터미널 AI 열기를 지원하지 않습니다(macOS·Windows만).');
  if (process.platform !== 'win32') return launchDetached(cmd);
  // Windows 터미널이 있으면 AI Office 창에 탭으로, 없으면(Windows 10 기본 등 wt 실행 실패) 새 콘솔 창으로 연다.
  // wt는 창을 띄우는 프로그램이라 windowsHide를 주지 않는다(숨김 시작 방지).
  launchDetached(openTerminalCommand(file, 'win32', { engine, tabs: true }), { hide: false, onError: () => launchDetached(cmd) });
}

// ---- 바탕화면 아이콘 ----

// 아이콘 이름은 탭 제목과 같은 ASCII로 둔다. Windows 바로 가기(WScript)는 시스템 코드 페이지 밖 문자(영문 Windows의 한글 등)가
// 들어간 파일 이름을 저장하지 못한다(CI에서 "Unable to save shortcut ... ???" 확인).
export function shortcutName(engine) {
  return tabTitle(engine);
}

// macOS: 바탕화면에 실행 파일을 가리키는 링크(.command)를 만든다. 실행 파일이 링크를 따라 원래 폴더로 이동한다.
// 반환 status: created | exists(같은 링크가 이미 있음) | replaced(force) | conflict(다른 파일이 있어 두었음)
export function macShortcut({ engine, desktop, program = programRoot(), force = false }) {
  const target = launcherPath(engine, { program, platform: 'darwin' });
  const path = join(desktop, `${shortcutName(engine)}.command`);
  let existing = null;
  try { existing = lstatSync(path); } catch {}
  if (existing) {
    if (existing.isSymbolicLink() && resolve(desktop, readlinkSync(path)) === target) return { status: 'exists', path, target };
    if (!force) return { status: 'conflict', path, target };
    unlinkSync(path);
  }
  symlinkSync(target, path);
  return { status: existing ? 'replaced' : 'created', path, target };
}

// Windows: PowerShell로 바탕화면 바로 가기(.lnk)를 만든다. 경로·이름은 환경변수로만 넘겨 스크립트에 끼워 넣지 않는다.
// Windows 터미널(wt)이 있으면 대시보드 버튼처럼 AI Office 창의 새 탭으로 열고, 없으면 실행 파일(.cmd)을 바로 연다.
// 바탕화면 위치는 OneDrive 이동까지 반영하는 GetFolderPath('Desktop')를 쓴다(AIO_DESKTOP이 있으면 그 폴더, 테스트용).
export const WINDOWS_SHORTCUT_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$desktop = if ($env:AIO_DESKTOP) { $env:AIO_DESKTOP } else { [Environment]::GetFolderPath('Desktop') }",
  "$path = Join-Path $desktop ($env:AIO_NAME + '.lnk')",
  "$wt = if ($env:AIO_NO_WT -eq '1') { $null } else { (Get-Command wt.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source }",
  '$shell = New-Object -ComObject WScript.Shell',
  "$status = 'created'",
  'if (Test-Path -LiteralPath $path) {',
  '  $current = $shell.CreateShortcut($path)',
  "  if ($current.TargetPath -ieq $env:AIO_TARGET -or $current.Arguments -eq $env:AIO_TAB_ARGS) { 'exists'; exit 0 }",
  "  if ($env:AIO_FORCE -ne '1') { 'conflict'; exit 0 }",
  "  $status = 'replaced'",
  '}',
  '$link = $shell.CreateShortcut($path)',
  "if ($wt) { $link.TargetPath = $wt; $link.Arguments = $env:AIO_TAB_ARGS } else { $link.TargetPath = $env:AIO_TARGET; $link.Arguments = '' }",
  '$link.WorkingDirectory = $env:AIO_DIR',
  '$link.Save()',
  "$status + $(if ($wt) { ' tab' } else { '' })",
].join('\n');

// 반환 tab: 새로 만든 바로 가기가 Windows 터미널 탭으로 여는지(exists·conflict면 false)
export function windowsShortcut({ engine, program = programRoot(), force = false, env = process.env, desktop = null, noWindowsTerminal = false }) {
  const target = launcherPath(engine, { program, platform: 'win32' });
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', WINDOWS_SHORTCUT_SCRIPT], {
    env: {
      ...env, AIO_NAME: shortcutName(engine), AIO_TARGET: target, AIO_TAB_ARGS: windowsArgLine(windowsTabArgs(target, engine)), AIO_DIR: program,
      AIO_FORCE: force ? '1' : '0', AIO_NO_WT: noWindowsTerminal ? '1' : '0', ...(desktop ? { AIO_DESKTOP: desktop } : {}),
    },
    encoding: 'utf8', windowsHide: true, timeout: 30000,
  });
  const [status, mode] = String(result.stdout ?? '').trim().split(/\r?\n/).pop().split(' ');
  if (result.error || result.status !== 0 || !['created', 'exists', 'replaced', 'conflict'].includes(status)) {
    const detail = result.error?.message || String(result.stderr ?? '').trim().split(/\r?\n/)[0] || `종료 코드 ${result.status}`;
    throw new Error(`바로 가기를 만들지 못했습니다: ${detail}`);
  }
  return { status, path: `${shortcutName(engine)}.lnk`, target, tab: mode === 'tab' };
}
