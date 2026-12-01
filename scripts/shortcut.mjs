#!/usr/bin/env node
// 바탕화면에 "AI Office Claude"·"AI Office Codex" 아이콘을 만든다. 누르면 프로그램 폴더에서 claude·codex가 열린다(IntelliJ 불필요).
// Windows 터미널이 있으면 대시보드 버튼처럼 AI Office 창 하나에 탭으로 모인다.
// 사용법: node scripts/shortcut.mjs [--engine claude|codex] [--force]
//   기본: 설치된 엔진마다 하나씩. 같은 이름의 다른 파일이 있으면 두고 알린다(--force로 바꾼다).
// 종료 코드: 실패 1, 잘못된 옵션 64
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { quickToolCheck } from '../lib/doctor.mjs';
import { TERMINAL_ENGINES, isTerminalPlatform, macShortcut, windowsShortcut } from '../lib/terminal.mjs';

const USAGE = '사용법: node scripts/shortcut.mjs [--engine claude|codex] [--force]';

function parseArgs(argv) {
  const opts = { engines: null, force: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--force') opts.force = true;
    else if (arg === '--engine' || arg.startsWith('--engine=')) {
      const value = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : argv[++i];
      if (!TERMINAL_ENGINES.includes(value)) throw new Error('--engine은 claude 또는 codex여야 합니다.');
      opts.engines = [value];
    } else if (arg === '--help' || arg === '-h') {
      console.log(USAGE);
      process.exit(0);
    } else {
      throw new Error(`알 수 없는 옵션입니다: ${arg}`);
    }
  }
  return opts;
}

let opts;
try {
  opts = parseArgs(process.argv.slice(2));
} catch (err) {
  console.error(`오류: ${err.message}\n${USAGE}`);
  process.exit(64);
}

if (!isTerminalPlatform()) {
  console.error('이 운영체제에서는 바탕화면 아이콘을 만들지 않습니다(macOS·Windows만). 터미널에서 프로그램 폴더로 이동해 claude 또는 codex를 실행하세요.');
  process.exit(1);
}

const tools = quickToolCheck();
const engines = opts.engines ?? TERMINAL_ENGINES.filter((engine) => tools[engine].installed);
if (!engines.length) {
  console.error('claude·codex가 모두 설치되어 있지 않습니다. GUIDE.html 3장대로 설치한 뒤 다시 실행하세요.');
  process.exit(1);
}

const MESSAGE = {
  created: '만들었습니다',
  replaced: '바꿨습니다',
  exists: '이미 있습니다',
  conflict: '같은 이름의 다른 파일이 있어 그대로 두었습니다(바꾸려면 --force)',
};
let failed = false;
for (const engine of engines) {
  try {
    if (!tools[engine].installed) console.log(`⚠ ${engine}가 설치되어 있지 않습니다. 아이콘은 만들지만 열면 설치 안내만 나옵니다.`);
    let result;
    if (process.platform === 'darwin') {
      const desktop = join(homedir(), 'Desktop');
      if (!existsSync(desktop)) throw new Error(`바탕화면 폴더가 없습니다: ${desktop}`);
      result = macShortcut({ engine, desktop, force: opts.force });
    } else {
      result = windowsShortcut({ engine, force: opts.force });
    }
    console.log(`${result.status === 'conflict' ? '⚠' : '✔'} ${result.path}: ${MESSAGE[result.status]}${result.tab ? ' (Windows 터미널의 AI Office 창에 탭으로 열림)' : ''}`);
    if (result.status === 'conflict') failed = true;
  } catch (err) {
    console.error(`✖ ${engine}: ${err.message}`);
    failed = true;
  }
}
process.exit(failed ? 1 : 0);
