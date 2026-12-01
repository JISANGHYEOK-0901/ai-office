// 터미널 AI 열기(IntelliJ 없이): launch/ 실행 파일, 바탕화면 아이콘, POST /api/terminal/open
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, lstatSync, unlinkSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hostname } from 'node:os';
import {
  TERMINAL_ENGINES, WINDOWS_SHORTCUT_SCRIPT, WINDOWS_TERMINAL_WINDOW, launcherPath, macShortcut, openTerminalCommand, shortcutName,
  windowsArgLine, windowsShortcut, windowsTabArgs,
} from '../lib/terminal.mjs';
import { startServer } from '../dashboard/server.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');

function tmp(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

// ---- 실행 파일 ----

test('launcherPath·openTerminalCommand: macOS .command는 open, Windows .cmd는 explorer, 그 밖은 지원 안 함', () => {
  assert.equal(launcherPath('claude', { program: '/p', platform: 'darwin' }), join('/p', 'launch', 'claude.command'));
  assert.equal(launcherPath('codex', { program: '/p', platform: 'win32' }), join('/p', 'launch', 'codex.cmd'));
  assert.equal(launcherPath('claude', { program: '/p', platform: 'linux' }), null);
  assert.equal(launcherPath('aside', { program: '/p', platform: 'darwin' }), null);
  assert.deepEqual(openTerminalCommand('/p/launch/claude.command', 'darwin'), { command: 'open', args: ['/p/launch/claude.command'] });
  assert.deepEqual(openTerminalCommand('C:\\p\\launch\\claude.cmd', 'win32'), { command: 'explorer', args: ['C:\\p\\launch\\claude.cmd'] });
  assert.equal(openTerminalCommand('/p/x', 'linux'), null);
});

test('Windows 탭: 이름 붙인 AI Office 창에 새 탭을 더하고, 바로 가기용 한 줄은 공백 있는 값만 감싼다', () => {
  const file = 'C:\\Users\\홍 길동\\ai-office\\launch\\codex.cmd';
  const args = windowsTabArgs(file, 'codex');
  assert.deepEqual(args, ['-w', WINDOWS_TERMINAL_WINDOW, 'new-tab', '--title', 'AI Office Codex', 'cmd.exe', '/c', file]);
  assert.deepEqual(openTerminalCommand(file, 'win32', { engine: 'codex', tabs: true }), { command: 'wt.exe', args });
  assert.equal(windowsArgLine(args), `-w ai-office new-tab --title "AI Office Codex" cmd.exe /c "${file}"`);
});

test('launch/: 엔진마다 실행 파일이 있고, .cmd는 ASCII만 쓰며 프로그램 폴더로 이동해 엔진을 call로 실행한다', () => {
  for (const engine of TERMINAL_ENGINES) {
    const mac = readFileSync(join(REPO, 'launch', `${engine}.command`), 'utf8');
    assert.match(mac, /^#!\/bin\/zsh\n/);
    assert.ok(mac.includes('cd "${0:A:h}/.."'), '링크로 열어도 원래 위치 기준');
    assert.ok(mac.includes(`command -v ${engine}`));
    if (process.platform !== 'win32') assert.ok(statSync(join(REPO, 'launch', `${engine}.command`)).mode & 0o111, '.command는 실행 권한이 있어야 열린다');
    const cmd = readFileSync(join(REPO, 'launch', `${engine}.cmd`), 'utf8');
    assert.ok(/^[\x00-\x7f]*$/.test(cmd), 'cmd는 콘솔 코드 페이지로 읽으므로 ASCII만');
    assert.ok(cmd.includes('cd /d "%~dp0.."'));
    assert.ok(cmd.includes(`call ${engine}`), 'npm 설치본(.cmd)도 끝난 뒤 창이 남도록 call');
  }
});

test('macOS 실행 파일: 프로그램 폴더에서 엔진을 실행하고, 바탕화면 링크로 열어도 같다', { skip: process.platform !== 'darwin' }, (t) => {
  const home = tmp(t, 'office-term-home-');
  const bin = tmp(t, 'office-term-bin-');
  writeFileSync(join(bin, 'claude'), '#!/bin/sh\necho "FAKE-CLAUDE $PWD"\n');
  chmodSync(join(bin, 'claude'), 0o755);
  const link = join(tmp(t, 'office-term-desk-'), `${shortcutName('claude')}.command`);
  symlinkSync(join(REPO, 'launch', 'claude.command'), link);
  const env = { HOME: home, PATH: `${bin}:/usr/bin:/bin`, SHELL: '/usr/bin/true' };
  for (const file of [join(REPO, 'launch', 'claude.command'), link]) {
    const res = spawnSync('/bin/zsh', [file], { env, encoding: 'utf8', timeout: 20000 });
    assert.equal(res.status, 0, res.stderr);
    assert.ok(res.stdout.includes(`FAKE-CLAUDE ${realpathSync(REPO)}`), res.stdout);
  }
  const missing = spawnSync('/bin/zsh', [join(REPO, 'launch', 'codex.command')], { env, encoding: 'utf8', timeout: 20000 });
  assert.ok(missing.stdout.includes('codex를 찾지 못했습니다'), missing.stdout);
});

test('macOS 실행 파일: 터미널에 현재 폴더(OSC 7)를 알려 ⌘T 새 탭도 프로그램 폴더에서 시작한다(한글·공백 경로)', { skip: process.platform !== 'darwin' }, (t) => {
  const program = join(tmp(t, 'office-term-osc-'), '한글 프로그램');
  mkdirSync(join(program, 'launch'), { recursive: true });
  copyFileSync(join(REPO, 'launch', 'claude.command'), join(program, 'launch', 'claude.command'));
  const bin = tmp(t, 'office-term-bin-');
  writeFileSync(join(bin, 'claude'), '#!/bin/sh\necho FAKE-CLAUDE\n');
  chmodSync(join(bin, 'claude'), 0o755);
  const res = spawnSync('/bin/zsh', [join(program, 'launch', 'claude.command')], {
    env: { HOME: tmp(t, 'office-term-home-'), PATH: `${bin}:/usr/bin:/bin`, SHELL: '/usr/bin/true', LANG: 'ko_KR.UTF-8' }, encoding: 'utf8', timeout: 20000,
  });
  assert.equal(res.status, 0, res.stderr);
  const encoded = [...Buffer.from(realpathSync(program), 'utf8')]
    .map((b) => (/[/._~A-Za-z0-9-]/.test(String.fromCharCode(b)) && b < 0x80 ? String.fromCharCode(b) : `%${b.toString(16).toUpperCase().padStart(2, '0')}`)).join('');
  assert.ok(res.stdout.includes(`\x1b]7;file://${hostname()}${encoded}\x07`), JSON.stringify(res.stdout));
  assert.ok(res.stdout.indexOf('\x1b]7;') < res.stdout.indexOf('FAKE-CLAUDE'), '엔진 실행 전에 알린다');
});

test('Windows 실행 파일: 프로그램 폴더에서 엔진을 실행하고 창(cmd /k)을 남긴다', { skip: process.platform !== 'win32' }, (t) => {
  const bin = tmp(t, 'office-term-bin-');
  writeFileSync(join(bin, 'claude.cmd'), '@echo FAKE-CLAUDE %CD%\r\n');
  const system32 = join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  const env = { ...process.env, PATH: [bin, system32].join(delimiter) };
  const res = spawnSync('cmd.exe', ['/d', '/c', join(REPO, 'launch', 'claude.cmd')], { env, input: 'echo AFTER-CLAUDE\r\nexit\r\n', encoding: 'utf8', timeout: 20000 });
  assert.equal(res.error, undefined);
  assert.ok(res.stdout.toLowerCase().includes(`fake-claude ${REPO}`.toLowerCase()), res.stdout);
  assert.ok(res.stdout.includes('AFTER-CLAUDE'), `call로 돌아와 cmd /k가 남아야 한다: ${res.stdout}`);
  const missing = spawnSync('cmd.exe', ['/d', '/c', join(REPO, 'launch', 'codex.cmd')], { env, input: 'exit\r\n', encoding: 'utf8', timeout: 20000 });
  assert.ok(missing.stdout.includes('codex not found'), missing.stdout);
});

// ---- 바탕화면 아이콘 ----

test('macShortcut: 링크를 만들고, 같은 링크는 그대로, 다른 파일은 두고, --force면 바꾼다', { skip: process.platform === 'win32' }, (t) => {
  const program = tmp(t, 'office-term-prog-');
  mkdirSync(join(program, 'launch'));
  writeFileSync(join(program, 'launch', 'claude.command'), '#!/bin/zsh\n');
  const desktop = tmp(t, 'office-term-desk-');
  const target = join(program, 'launch', 'claude.command');
  const path = join(desktop, `${shortcutName('claude')}.command`);

  assert.equal(macShortcut({ engine: 'claude', desktop, program }).status, 'created');
  assert.equal(readlinkSync(path), target);
  assert.equal(macShortcut({ engine: 'claude', desktop, program }).status, 'exists');

  unlinkSync(path);
  writeFileSync(path, '사용자가 둔 다른 파일');
  assert.equal(macShortcut({ engine: 'claude', desktop, program }).status, 'conflict');
  assert.equal(readFileSync(path, 'utf8'), '사용자가 둔 다른 파일', '다른 파일은 덮어쓰지 않는다');
  assert.equal(macShortcut({ engine: 'claude', desktop, program, force: true }).status, 'replaced');
  assert.ok(lstatSync(path).isSymbolicLink());
});

test('windowsShortcut: 경로·이름은 환경변수로만 넘기고, 바로 가기를 만든 뒤 같은 대상이면 그대로 둔다', (t) => {
  for (const engine of TERMINAL_ENGINES) assert.ok(/^[\x20-\x7e]+$/.test(shortcutName(engine)), 'WScript는 코드 페이지 밖 문자가 든 이름을 저장하지 못한다');
  assert.ok(WINDOWS_SHORTCUT_SCRIPT.includes('$env:AIO_TARGET') && WINDOWS_SHORTCUT_SCRIPT.includes('$env:AIO_NAME'));
  assert.ok(!WINDOWS_SHORTCUT_SCRIPT.includes('AI Office'), '값을 스크립트에 끼워 넣지 않는다');
  assert.ok(WINDOWS_SHORTCUT_SCRIPT.includes('$env:AIO_TAB_ARGS'), 'Windows 터미널이 있으면 탭으로 여는 인자를 쓴다');
  if (process.platform !== 'win32') return;
  // 실제 Windows에서 .lnk 생성·재사용·충돌을 확인한다(Windows 터미널 없는 경로로 고정해 결과를 일정하게 한다)
  const desktop = tmp(t, 'office-term-desk-');
  const opts = { engine: 'claude', desktop, noWindowsTerminal: true };
  assert.deepEqual(windowsShortcut({ ...opts, program: REPO }).status, 'created');
  assert.ok(existsSync(join(desktop, `${shortcutName('claude')}.lnk`)));
  assert.equal(windowsShortcut({ ...opts, program: REPO }).status, 'exists');
  const other = tmp(t, 'office-term-prog-');
  assert.equal(windowsShortcut({ ...opts, program: other }).status, 'conflict');
  assert.equal(windowsShortcut({ ...opts, program: other, force: true }).status, 'replaced');
});

// ---- 서버 ----

function request(base, method, path, { body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(`${base}${path}`, { method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* JSON 아님 */ }
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(JSON.stringify(body));
    req.end();
  });
}

async function withServer(t, opts, fn) {
  const root = tmp(t, 'office-term-root-');
  const publicDir = join(tmp(t, 'office-term-public-'), 'public');
  mkdirSync(publicDir);
  writeFileSync(join(publicDir, 'index.html'), '<!doctype html><meta name="office-token" content="__OFFICE_TOKEN__"><title>t</title>');
  const fake = join(root, 'fake-cli.js');
  writeFileSync(fake, 'process.exit(0)\n');
  const env = { ...process.env, CLAUDE_BIN: fake, CODEX_BIN: join(root, 'no-such-codex.js') };
  const handle = await startServer({ root, port: 0, publicDir, quiet: true, env, ...opts });
  t.after(() => handle.close());
  const base = `http://127.0.0.1:${handle.port}`;
  await fn({ base, authed: { 'X-Office-Token': handle.token, Origin: base, 'Content-Type': 'application/json' } });
}

test('POST /api/terminal/open: 설치된 엔진의 실행 파일을 열고, 미설치·잘못된 엔진·미지원 OS·토큰 없음은 거부한다', async (t) => {
  for (const platform of ['darwin', 'win32']) {
    const opened = [];
    await withServer(t, { platform, openTerminal: (file, { engine }) => opened.push([file, engine]) }, async ({ base, authed }) => {
      const ok = await request(base, 'POST', '/api/terminal/open', { body: { engine: 'claude' }, headers: authed });
      assert.equal(ok.status, 200, ok.text);
      assert.deepEqual(ok.json, { ok: true, engine: 'claude' });
      assert.deepEqual(opened, [[launcherPath('claude', { program: REPO, platform }), 'claude']]);

      const missing = await request(base, 'POST', '/api/terminal/open', { body: { engine: 'codex' }, headers: authed });
      assert.equal(missing.status, 409);
      assert.match(missing.json.error, /codex가 설치되어 있지 않습니다/);
      const bad = await request(base, 'POST', '/api/terminal/open', { body: { engine: 'aside' }, headers: authed });
      assert.equal(bad.status, 400);
      const noToken = await request(base, 'POST', '/api/terminal/open', { body: { engine: 'claude' }, headers: { Origin: base, 'Content-Type': 'application/json' } });
      assert.equal(noToken.status, 403);
      assert.equal(opened.length, 1, '거부된 요청은 터미널을 열지 않는다');
    });
  }
  await withServer(t, { platform: 'linux', openTerminal: () => assert.fail('열면 안 된다') }, async ({ base, authed }) => {
    const res = await request(base, 'POST', '/api/terminal/open', { body: { engine: 'claude' }, headers: authed });
    assert.equal(res.status, 501);
  });
});
