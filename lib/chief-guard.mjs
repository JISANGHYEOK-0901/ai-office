// 비서실장 직접 실무 금지 판정(순수 함수). hooks/chief-guard.mjs(PreToolUse)가 감싼다.
// 판정 대상: agent_type이 없는 메인 세션이 .office/sessions.json에 진행 중인 업무(tasks.json에 있고 done이 아님)가 연결된 상태에서
// 도구를 쓰려는 경우, 그리고 대시보드 비서실장 실행(OFFICE_CHIEF_RUN=1)이 업무 등록 전에 실무 도구를 쓰려는 경우.
import { realpathSync } from 'node:fs';
import { MAX_REVIEW_REJECTS, SECRET_MENTION, secretLocations } from './guardrails.mjs';
import os from 'node:os';
import path, { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

// 실무 결과를 만들지 않는 조회·조율 도구. Agent/Task(서브에이전트 호출)는 아래에서 직원 여부를 따로 본다
export const CHIEF_ALLOWED_TOOLS = [
  'Read', 'Glob', 'Grep', 'LS', 'StructuredOutput',
  'Skill', 'ToolSearch', 'AskUserQuestion', 'SendMessage',
  'TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskGet', 'TaskList', 'TaskOutput', 'TaskStop',
  'EnterPlanMode', 'ExitPlanMode',
];
// 서브에이전트 호출 도구. 예전 버전은 이름이 Task였다
export const AGENT_TOOLS = ['Agent', 'Task'];
// 비서실장이 outputs/<task>/ 바로 아래에 직접 쓸 수 있는 파일
export const CHIEF_WRITABLE_FILES = ['brief.md', 'meeting.md', 'report.md', 'review-notes.md', 'plan.json'];
const WRITE_TOOLS = ['Write', 'Edit', 'MultiEdit'];
const SHELL_TOOLS = ['Bash', 'PowerShell'];
const OFFICE_SCRIPTS = ['scripts/office.mjs', 'scripts/codex-review.mjs'];

export const CHIEF_DENY_MESSAGE = '비서실장은 직접 실무를 하지 않습니다. 담당 직원에게 Agent로 배정하세요.';
export const PRE_TASK_DENY_MESSAGE = '대시보드 업무는 먼저 `node scripts/office.mjs task start "<제목>"`로 등록해야 합니다. 등록 전에는 조회(Read/Glob/Grep)와 office.mjs 명령만 쓸 수 있습니다. 비서실장은 직접 실무를 하지 않습니다.';
// 비서실장 검토 반려 한도(같은 업무, 마지막 deliver·사용자 반려 이후)
// 반려 한도는 안전선 모듈에 둔다(기존 가져오기 경로 유지)
export { MAX_REVIEW_REJECTS };
export const REJECT_LIMIT_MESSAGE = `반려는 같은 업무에서 최대 ${MAX_REVIEW_REJECTS}회입니다. 남은 문제를 report.md의 "확인 필요"에 적고 업무를 blocked로 두세요. 필요한 대표 결정만 질문하세요.`;
export const BACKGROUND_DENY_MESSAGE = '대시보드 업무에서는 직원 작업이 끝날 때까지 기다려야 다음 단계로 넘길 수 있습니다. run_in_background 없이 호출하세요';

const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

// 근무중이고 Claude 서브에이전트로 부를 수 있는 직원(부서 운영 중, engine이 codex가 아님)
export function onDutyAgents(org) {
  const depts = new Map((org?.departments || []).filter((d) => d && d.active !== false).map((d) => [d.id, d]));
  const out = [];
  for (const a of org?.roster || []) {
    if (!a || typeof a.id !== 'string' || a.active === false) continue;
    const dept = depts.get(a.department);
    if (!dept || dept.engine === 'codex') continue;
    out.push({
      id: a.id,
      name: oneLine(a.name),
      rank: oneLine(a.rank || a.title || (a.lead ? '팀장' : '')),
      dept: dept.id,
      deptName: oneLine(dept.name || dept.id),
      specialty: oneLine(a.specialty || a.description || ''),
    });
  }
  return out;
}

// 사용 가능한 직원 요약. 거부 사유에 넣으므로 길이를 제한한다
export function summarizeAgents(agents, max = 1500) {
  if (!agents.length) return '근무중 직원이 없습니다. 대표에게 대시보드(조직 탭)에서 부서와 직원을 추가해 달라고 안내하세요.';
  const parts = [];
  let len = 0;
  for (let i = 0; i < agents.length; i++) {
    const a = agents[i];
    const label = [a.name && `${a.name}${a.rank ? ` ${a.rank}` : ''}`, a.deptName, a.specialty && clip(a.specialty, 40)].filter(Boolean).join(' · ');
    const item = `${a.id}(${label})`;
    if (len + item.length > max) {
      parts.push(`외 ${agents.length - i}명`);
      break;
    }
    parts.push(item);
    len += item.length + 2;
  }
  return `사용 가능한 직원: ${parts.join(', ')}.`;
}

// 셸 명령을 따옴표만 해석해 토큰으로 나눈다. 연결·리다이렉션·치환·변수 확장이 있으면 null(거부).
// 백슬래시는 이스케이프로 해석하지 않는다(Windows 경로). 대신 bash가 이스케이프로 읽어 따옴표·공백·특수문자의 뜻을 바꿀 수 있는
// 경우(작은따옴표 밖의 백슬래시 뒤에 영문·숫자·`_` `.` `-`가 아닌 문자가 오거나 줄 끝)는 거부한다. `\'`를 bash는 글자 '로,
// 이 함수는 따옴표 시작으로 읽어 `;`를 따옴표 안으로 착각하는 우회를 막는다. PowerShell이 따옴표로 보는 유니코드 따옴표도 거부한다.
const ESCAPE_SAFE = /[A-Za-z0-9_.-]/;
const UNICODE_QUOTES = /[\u2018\u2019\u201A\u201B\u201C\u201D\u201E\u201F]/;
export function splitSafeCommand(command) {
  if (typeof command !== 'string') return null;
  if (UNICODE_QUOTES.test(command)) return null;
  const tokens = [];
  let cur = '';
  let has = false;
  let quote = null;
  const chars = Array.from(command.trim());
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '\\' && !(i + 1 < chars.length && ESCAPE_SAFE.test(chars[i + 1]))) return null;
    if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === '$' || ch === '`') return null;
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      has = true;
    } else if (ch === ' ' || ch === '\t') {
      if (has) tokens.push(cur);
      cur = '';
      has = false;
    } else if (/[;&|<>()`$\r\n]/.test(ch)) {
      return null;
    } else {
      cur += ch;
      has = true;
    }
  }
  if (quote) return null;
  if (has) tokens.push(cur);
  return tokens;
}

// 심볼릭 링크를 푼 경로(macOS /var → /private/var 등). 아직 없는 파일은 있는 상위 폴더까지 풀고 나머지를 붙인다
function realish(p) {
  try {
    return realpathSync.native(p);
  } catch {
    const parent = dirname(p);
    return parent === p ? p : join(realish(parent), basename(p));
  }
}

const samePath = (a, b, platform) => (platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
const toSlash = (p) => p.split('\\').join('/');

// `node scripts/office.mjs …` 또는 `node scripts/codex-review.mjs …` 단독 실행이면 {script, args}, 아니면 null
export function parseOfficeCommand(command, { root, cwd = root, platform = process.platform } = {}) {
  const tokens = splitSafeCommand(command);
  if (!tokens || tokens.length < 2) return null;
  if (!/^node(\.exe)?$/i.test(tokens[0])) return null;
  const rel = toSlash(relative(realish(resolve(root)), realish(resolve(cwd, tokens[1]))));
  const script = OFFICE_SCRIPTS.find((s) => samePath(rel, s, platform));
  if (!script) return null;
  return { script: script === 'scripts/office.mjs' ? 'office' : 'codex-review', args: tokens.slice(2) };
}

// 업무 중인 비서실장이 쓸 수 있는 office.mjs 하위 명령. org(조직 정본 덮어쓰기·임의 경로 쓰기)와
// task status done·review(사용자 승인 우회)는 막는다. done은 대표가 대시보드에서 승인할 때만, review는 flow deliver로만 바뀐다
export function officeSubcommandDenial(args) {
  const [group, cmd, ...rest] = args;
  // task files: 업무 폴더 파일 목록(읽기 전용). 비서실장 세션에 Glob이 없을 때 검토 전 산출물 확인용
  if (group === 'task' && (cmd === 'start' || cmd === 'list' || cmd === 'files')) return null;
  if (group === 'task' && cmd === 'status') {
    if (rest.length === 2 && (rest[1] === 'blocked' || rest[1] === 'active')) return null;
    return '비서실장은 `task status <id> blocked|active`만 쓸 수 있습니다. 검토 통과와 보고서를 확인한 뒤 `flow <id> deliver`가 완료(done)를 기록합니다.';
  }
  if (group === 'flow' || group === 'meeting') return null;
  if (group === 'plan' && cmd === 'validate') return null;
  if (group === 'org') return '회사 구성 내보내기·가져오기(org export|import)는 대표가 직접 실행합니다. 비서실장은 조직 정본을 바꾸지 않습니다.';
  return '허용되지 않은 office.mjs 명령입니다. task start|list|files|status(blocked·active), flow, meeting, plan validate만 쓸 수 있습니다.';
}

// 업무 중인 비서실장이 실행할 수 있는 셸 명령인가(위 두 스크립트 단독 실행 + 하위 명령 허용 목록)
export function isAllowedOfficeCommand(command, opts = {}) {
  const parsed = parseOfficeCommand(command, opts);
  if (!parsed) return false;
  return parsed.script === 'codex-review' || officeSubcommandDenial(parsed.args) === null;
}

// outputs/<task>/ 바로 아래의 허용 파일인가
export function isAllowedChiefWrite(filePath, { root, cwd = root, task, platform = process.platform } = {}) {
  if (typeof filePath !== 'string' || !filePath || typeof task !== 'string') return false;
  const outputs = realish(join(resolve(root), 'outputs'));
  const taskDir = resolve(outputs, ...task.split('/'));
  const fromOutputs = relative(outputs, taskDir);
  if (!fromOutputs || fromOutputs.startsWith('..') || isAbsolute(fromOutputs)) return false;
  const rel = relative(taskDir, realish(resolve(cwd, filePath)));
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return false;
  return CHIEF_WRITABLE_FILES.some((f) => samePath(toSlash(rel), f, platform));
}

function allowedHint(task) {
  const files = CHIEF_WRITABLE_FILES.join('·');
  return `(업무 ${task} 진행 중. 허용: Read/Glob/Grep, 근무중 직원 Agent 호출, \`node scripts/office.mjs …\`·\`node scripts/codex-review.mjs …\` 단독 실행, outputs/${task}/의 ${files} 작성)`;
}

// 반환: null(허용 → 무출력) 또는 { reason }(거부)
// input: PreToolUse 훅 입력. sessions: .office/sessions.json 객체. getOrg: Agent 호출일 때만 부르는 정본 로더
// getTasks: .office/tasks.json 로더(주면 연결된 업무가 없거나 done이면 제한하지 않는다)
// chiefRun: 대시보드 비서실장 실행(runner가 OFFICE_CHIEF_RUN=1을 준다). 업무 연결 전에도 실무 도구를 막는다
// getRejectRounds: (task) → {flows, calls} 마지막 deliver·사용자 반려 뒤의 flow review 반려·[반려] 호출 수
export function decideChiefGuard(input, { root, sessions, getOrg, getTasks, chiefRun = false, getRejectRounds, platform = process.platform } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  if (input.hook_event_name && input.hook_event_name !== 'PreToolUse') return null;
  if (typeof input.agent_type === 'string' && input.agent_type) return null; // 서브에이전트·--agent 직원 실행
  if (typeof input.session_id !== 'string' || typeof input.tool_name !== 'string') return null;
  let task = sessions && typeof sessions === 'object' ? sessions[input.session_id] : null;
  if (typeof task !== 'string' || !task) task = null;
  // 업무가 tasks.json에 없거나 이미 완료됐으면 연결이 남아 있어도 제한하지 않는다(세션이 영구히 잠기지 않게)
  if (task && typeof getTasks === 'function') {
    const found = (getTasks() || []).find((t) => t && t.id === task);
    if (!found || found.status === 'done') task = null;
  }

  const tool = input.tool_name;
  const toolInput = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  const cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : root;

  if (!task) {
    if (!chiefRun || CHIEF_ALLOWED_TOOLS.includes(tool)) return null; // 터미널 세션은 업무 연결 전에는 제한하지 않는다
    if (SHELL_TOOLS.includes(tool) && isAllowedOfficeCommand(toolInput.command, { root, cwd, platform })) return null;
    return { reason: PRE_TASK_DENY_MESSAGE };
  }

  if (CHIEF_ALLOWED_TOOLS.includes(tool)) return null;

  if (AGENT_TOOLS.includes(tool)) {
    // 백그라운드 위임은 헤드리스 run이 먼저 끝나 다음 단계가 멈춘다(SPEC "헤드리스 실행에서 백그라운드 위임 금지")
    if (toolInput.run_in_background === true) {
      return { reason: `${BACKGROUND_DENY_MESSAGE}. 병렬이 필요하면 한 응답에서 여러 Agent를 동시에 호출하고 모두 끝날 때까지 기다리세요.` };
    }
    const agents = onDutyAgents(getOrg());
    const type = toolInput.subagent_type;
    if (typeof type === 'string' && agents.some((a) => a.id === type)) {
      const desc = typeof toolInput.description === 'string' ? toolInput.description.trim() : '';
      if (desc.startsWith('[반려]') && typeof getRejectRounds === 'function') {
        const { flows = 0, calls = 0 } = getRejectRounds(task) || {};
        // 이 호출이 이미 기록된 flow review 반려의 재지시면 그 회차, 아니면 새 회차다
        if (Math.max(flows, calls + 1) > MAX_REVIEW_REJECTS) return { reason: REJECT_LIMIT_MESSAGE };
      }
      return null;
    }
    const who = typeof type === 'string' && type ? `'${clip(oneLine(type), 60)}'은(는)` : 'subagent_type이 없는 호출은';
    return {
      reason: `${who} 근무중 직원이 아니라 부를 수 없습니다. subagent_type에 근무중 직원 id를 쓰세요. ${summarizeAgents(agents)} 필요한 역량의 직원이 없으면 비서실장이 대신하지 말고 plan.json의 gaps에 적은 뒤 대표에게 대시보드에서 직원 추가를 안내하세요.`,
    };
  }

  if (SHELL_TOOLS.includes(tool)) {
    const parsed = parseOfficeCommand(toolInput.command, { root, cwd, platform });
    if (parsed?.script === 'codex-review') return null;
    if (parsed) {
      const denial = officeSubcommandDenial(parsed.args);
      return denial ? { reason: `${denial} ${allowedHint(task)}` } : null;
    }
    return {
      reason: `${CHIEF_DENY_MESSAGE} 셸에서는 \`node scripts/office.mjs …\`와 \`node scripts/codex-review.mjs …\`만 실행할 수 있습니다. cd·&&·;·|·리다이렉션·$ 없이 단독으로 실행하고, 값에 특수문자가 있으면 작은따옴표로 감싸세요. ${allowedHint(task)}`,
    };
  }

  if (WRITE_TOOLS.includes(tool)) {
    if (isAllowedChiefWrite(toolInput.file_path, { root, cwd, task, platform })) return null;
    return { reason: `${CHIEF_DENY_MESSAGE} 산출물 작성은 담당 직원의 일입니다. ${allowedHint(task)}` };
  }

  return { reason: `${CHIEF_DENY_MESSAGE} ${allowedHint(task)}` };
}

// ---- 프로그램 레포 보호(작업 공간 분리) ----
// 작업 공간에서 실행되는 모든 에이전트(비서실장·직원·--agent 실행)가 대시보드 프로그램 레포를 고치지 못하게 한다.
// 파일 도구(Write/Edit/MultiEdit/NotebookEdit)는 대상 경로로 확실히 판정한다. 셸 명령은 문자열을 대충 나눠
// 쓰기 명령(리다이렉션 >, tee, rm, mv, cp 대상 등)의 대상이 레포 안이면 거부하는 최선 노력 검사다(우회할 수 있다. README "한계").

export const REPO_FILE_TOOLS = { Write: 'file_path', Edit: 'file_path', MultiEdit: 'file_path', NotebookEdit: 'notebook_path' };

export function repoDenyMessage(program) {
  return `대시보드 프로그램 폴더(${program})는 AI 직원이 고칠 수 없습니다(작업 공간 분리). 산출물은 작업 공간 안(outputs/…)에 쓰세요. 프로그램 수정이 필요하면 직접 고치지 말고 보고의 "확인 필요"에 적으세요.`;
}

const pathApi = (platform) => (platform === 'win32' ? path.win32 : path.posix);

// 경로 a가 b와 같거나 b 안에 있는가
function within(base, target, platform) {
  const P = pathApi(platform);
  const rel = P.relative(base, target);
  if (rel === '') return true;
  return !rel.startsWith('..') && !P.isAbsolute(rel);
}

// 비교용 정규화: 실제 실행 플랫폼이면 심볼릭 링크를 푼다(macOS /var → /private/var 등)
function canon(p, platform) {
  const P = pathApi(platform);
  const abs = P.resolve(p);
  return platform === process.platform ? realish(abs) : abs;
}

// ~, $HOME, ${HOME}, %USERPROFILE%, $env:USERPROFILE로 시작하는 경로를 홈 폴더로 바꾼다
function expandHome(token, home) {
  if (!home) return token;
  const m = /^(~|\$HOME|\$\{HOME\}|%USERPROFILE%|%HOMEPATH%|\$env:USERPROFILE|\$env:HOME)(?=$|[\\/])/i.exec(token);
  return m ? home + token.slice(m[1].length) : token;
}

// 셸 명령을 대충 나눈다: 따옴표 안 공백은 묶고, 연결 기호(; & | 줄바꿈 괄호)에서 구간을 나누며, 리다이렉션은 따로 뗀다
export function roughShellSegments(command) {
  const segments = [];
  let tokens = [];
  let cur = '';
  let has = false;
  let quote = null;
  const flush = () => {
    if (has) tokens.push(cur);
    cur = '';
    has = false;
  };
  const endSegment = () => {
    flush();
    if (tokens.length) segments.push(tokens);
    tokens = [];
  };
  const s = String(command ?? '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      has = true;
    } else if (ch === ' ' || ch === '\t') {
      flush();
    } else if (ch === ';' || ch === '&' || ch === '|' || ch === '\n' || ch === '\r' || ch === '(' || ch === ')' || ch === '`') {
      // &> (표준 출력·오류 리다이렉션)는 연결이 아니다
      if (ch === '&' && s[i + 1] === '>') {
        flush();
        continue;
      }
      endSegment();
    } else if (ch === '>' || ch === '<') {
      // 2> 1>> 처럼 앞의 숫자는 리다이렉션의 일부다
      if (/^\d$/.test(cur)) {
        cur = '';
        has = false;
      }
      flush();
      let op = ch;
      while (s[i + 1] === '>' || s[i + 1] === '|' || (op.endsWith('>') && s[i + 1] === '&')) op += s[++i];
      tokens.push(op);
    } else {
      cur += ch;
      has = true;
    }
  }
  endSegment();
  return segments;
}

// 쓰기 명령 분류(소문자, .exe 제외 이름)
const ALL_ARGS_WRITE = new Set([
  'rm', 'rmdir', 'unlink', 'shred', 'del', 'erase', 'rd', 'remove-item', 'ri',
  'touch', 'mkdir', 'md', 'new-item', 'ni', 'chmod', 'chown', 'truncate', 'tee', 'tee-object',
  'set-content', 'sc', 'add-content', 'ac', 'out-file', 'clear-content', 'clc', 'rename-item', 'rni', 'ren', 'rename',
  'mv', 'move', 'move-item', 'mi', 'sed', 'perl', 'patch', 'dd',
]);
const LAST_ARG_WRITE = new Set(['cp', 'copy', 'copy-item', 'cpi', 'xcopy', 'robocopy', 'install', 'rsync', 'ln', 'scp']);
const TARGET_FLAGS = new Set(['-t', '--target-directory', '-destination', '-dest']);
const GIT_WRITE = new Set(['add', 'am', 'apply', 'checkout', 'cherry-pick', 'clean', 'commit', 'merge', 'mv', 'pull', 'rebase', 'reset', 'restore', 'revert', 'rm', 'stash', 'switch', 'worktree', 'init', 'clone']);
const CD_COMMANDS = new Set(['cd', 'pushd', 'set-location', 'sl', 'chdir']);
const SHELL_WRAPPERS = new Set(['bash', 'sh', 'zsh', 'dash', 'cmd', 'powershell', 'pwsh']);
const PREFIX_COMMANDS = new Set(['sudo', 'command', 'builtin', 'exec', 'nohup', 'env', 'time', 'xargs', 'doas']);
// 레포 경로가 들어 있고 이런 파일 쓰기 API 이름이 보이면 인라인 스크립트(node -e 등)로 쓰는 것으로 본다
const WRITE_API = /\b(writeFile|appendFile|rmSync|rm\(|unlink|rename|copyFile|cpSync|mkdirSync|createWriteStream|Set-Content|Add-Content|Out-File|Remove-Item|open\([^)]*['"][wa])/;

// 문자열에 경로(또는 ~·홈 기준 표기)가 들어 있는가. 구분자(/ \\)와 Windows 대소문자 차이는 무시한다
function mentionsPath(text, paths, { platform, home }) {
  const norm = (x) => {
    const t = String(x).split('\\').join('/').replace(/\/+$/, '');
    return platform === 'win32' ? t.toLowerCase() : t;
  };
  const hay = norm(text);
  const variants = new Set();
  for (const p of paths) {
    if (!p) continue;
    variants.add(norm(p));
    if (home && norm(p).startsWith(norm(home) + '/')) {
      const rest = norm(p).slice(norm(home).length);
      for (const h of ['~', '$HOME', '${HOME}', '%USERPROFILE%', '$env:USERPROFILE']) variants.add(norm(h + rest));
    }
  }
  return [...variants].some((v) => v && hay.includes(v));
}

function cmdName(token) {
  return token.split(/[\\/]/).pop().toLowerCase().replace(/\.exe$/, '');
}

// 셸 명령이 프로그램 레포에 쓰는가(최선 노력). 반환: 레포 안 대상 경로 또는 null
export function shellWriteTarget(command, { program, cwd, platform = process.platform, home = os.homedir() } = {}) {
  if (typeof command !== 'string' || !command.trim() || !program) return null;
  const P = pathApi(platform);
  const base = canon(program, platform);
  let dir = cwd || base;
  const inRepo = (token) => {
    if (typeof token !== 'string' || !token || token.startsWith('-') && !token.includes('=')) return null;
    const raw = token.startsWith('-') ? token.slice(token.indexOf('=') + 1) : token;
    if (!raw || /^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) return null;
    const abs = canon(P.resolve(dir, expandHome(raw, home)), platform);
    return within(base, abs, platform) ? abs : null;
  };
  for (const seg of roughShellSegments(command)) {
    // 리다이렉션 대상
    for (let i = 0; i < seg.length; i++) {
      if (/^\d*&?>/.test(seg[i]) || seg[i] === '>|') {
        const hit = inRepo(seg[i + 1]);
        if (hit) return hit;
      }
    }
    const words = seg.filter((t, i) => !/^[<>]|^\d*&?>/.test(t) && !(i > 0 && /^[<>]|^\d*&?>/.test(seg[i - 1])));
    let k = 0;
    while (k < words.length && (PREFIX_COMMANDS.has(cmdName(words[k])) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[k]))) k++;
    if (k >= words.length) continue;
    const name = cmdName(words[k]);
    const args = words.slice(k + 1);
    // bash -c "…", cmd /c "…", powershell -Command "…" 안의 명령도 같은 방식으로 본다
    if (SHELL_WRAPPERS.has(name)) {
      const flag = args.findIndex((a) => /^(-c|\/c|\/k|-command)$/i.test(a));
      if (flag >= 0 && args[flag + 1]) {
        const inner = shellWriteTarget(args.slice(flag + 1).join(' '), { program, cwd: dir, platform, home });
        if (inner) return inner;
      }
    }
    if (CD_COMMANDS.has(name)) {
      const target = args.find((a) => !a.startsWith('-'));
      if (target) dir = P.resolve(dir, expandHome(target, home));
      continue;
    }
    if (ALL_ARGS_WRITE.has(name)) {
      for (const a of args) {
        const hit = inRepo(a);
        if (hit) return hit;
      }
    } else if (LAST_ARG_WRITE.has(name)) {
      const flagged = args.findIndex((a) => TARGET_FLAGS.has(a.toLowerCase()));
      const positional = args.filter((a) => !a.startsWith('-'));
      const hit = inRepo(flagged >= 0 ? args[flagged + 1] : positional.at(-1));
      if (hit) return hit;
    } else if (name === 'git') {
      let gitDir = dir;
      let j = 0;
      for (; j < args.length; j++) {
        if (args[j] === '-C' && args[j + 1]) gitDir = P.resolve(dir, expandHome(args[++j], home));
        else if (!args[j].startsWith('-')) break;
      }
      if (GIT_WRITE.has(args[j]) && within(base, canon(gitDir, platform), platform)) return canon(gitDir, platform);
    }
    // node -e "fs.writeFileSync('<레포>/…')" 같은 인라인 스크립트: 레포 경로 문자열이 보이면 거부한다
    if (WRITE_API.test(seg.join(' ')) && mentionsPath(seg.join(' '), [program, base], { platform, home })) return base;
  }
  return null;
}

/**
 * 카페 공식 API 세팅 보호: 앱 키 교체(save)·동의 창(connect)은 대표가 프로그램 폴더에서 연 터미널 AI만 쓴다.
 * 작업 공간 세션(비서실장)과 직원(agent_type) 셸 명령에서 naver-api.mjs의 save·connect를 거부한다. status(읽기)는 허용한다.
 * 반환: null(허용) 또는 { reason }
 */
export function decideSetupGuard(input, { workspaceSession = false } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  if (input.hook_event_name && input.hook_event_name !== 'PreToolUse') return null;
  if (!SHELL_TOOLS.includes(input.tool_name)) return null;
  if (!workspaceSession && !(typeof input.agent_type === 'string' && input.agent_type)) return null;
  const command = String(input.tool_input?.command || '');
  if (!/naver-api\.mjs/i.test(command) || !/\b(?:save|connect)\b/i.test(command)) return null;
  return { reason: '카페 공식 API 세팅(앱 키 저장·연결)은 대표가 프로그램 폴더에서 연 터미널 AI만 합니다. 대표에게 그 터미널에서 "네이버 카페 api 세팅해줘"라고 요청하라고 안내하세요.' };
}

/**
 * 계정 보호 판정: 직원·비서실장 모두 보관함/계정.env와 계정 저장소(~/.config/ai-office/private)를 읽거나 고치거나
 * 셸 명령에 언급하지 못하게 한다. 서버 코드만 읽기 전용으로 읽는다. 반환: null(허용) 또는 { reason }
 */
export function decideSecretGuard(input, { root, platform = process.platform, home = os.homedir() } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || !root) return null;
  if (input.hook_event_name && input.hook_event_name !== 'PreToolUse') return null;
  const P = pathApi(platform);
  const secrets = secretLocations(root, home, P.join).map((path) => canon(path, platform));
  const reason = '계정 정보(보관함/계정.env·계정 저장소)는 서버만 읽습니다. 직원·비서실장은 읽거나 고칠 수 없습니다. 로그인이 필요하면 연결 계정 브라우저 도구를 쓰세요.';
  const tool = input.tool_name;
  const toolInput = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  const cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : root;
  if (SHELL_TOOLS.includes(tool)) {
    const command = String(toolInput.command || '');
    return SECRET_MENTION.test(command) || mentionsPath(command, secrets, { platform, home }) ? { reason } : null;
  }
  for (const value of Object.values(toolInput)) {
    if (typeof value !== 'string' || !value) continue;
    if (SECRET_MENTION.test(value)) return { reason };
    if (/[\\/]/.test(value) || value === '.' ) {
      const abs = canon(P.resolve(cwd, expandHome(value, home)), platform);
      if (secrets.some((s) => abs === s || within(s, abs, platform))) return { reason };
    }
  }
  return null;
}

/**
 * 프로그램 레포 보호 판정. 작업 공간(root)이 프로그램 레포와 다를 때만 쓴다(호환 모드·레포 직접 개발 세션은 대상이 아님).
 * 반환: null(허용) 또는 { reason }
 */
export function decideRepoGuard(input, { program, root, platform = process.platform, home = os.homedir() } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || !program) return null;
  if (input.hook_event_name && input.hook_event_name !== 'PreToolUse') return null;
  const P = pathApi(platform);
  const base = canon(program, platform);
  const ws = root ? canon(root, platform) : null;
  if (ws && (within(base, ws, platform) || within(ws, base, platform))) return null; // 작업 공간이 레포와 겹치면 판정하지 않는다
  const tool = input.tool_name;
  const toolInput = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  const cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : (root || base);
  const key = REPO_FILE_TOOLS[tool];
  if (key) {
    const file = toolInput[key];
    if (typeof file !== 'string' || !file) return null;
    const abs = canon(P.resolve(cwd, expandHome(file, home)), platform);
    return within(base, abs, platform) ? { reason: repoDenyMessage(program) } : null;
  }
  if (SHELL_TOOLS.includes(tool)) {
    const hit = shellWriteTarget(toolInput.command, { program, cwd, platform, home });
    return hit ? { reason: `${repoDenyMessage(program)} (셸 명령의 쓰기 대상: ${hit})` } : null;
  }
  return null;
}

// 프로그램 고정 기획 규칙 파일(프로그램 레포 기준). 계획·작업·최종 검토 지시가 모두 이 규칙을 읽는다
export const PLANNING_RULES_FILE = 'lib/planning-rules.mjs';
export const PLANNING_RULES_ASK_MESSAGE = `기획 규칙(${PLANNING_RULES_FILE})은 AI 오케스트레이션의 계획·작업·최종 검토가 함께 쓰는 프로그램 고정 규칙입니다. 수정하면 AI 오케스트레이션 기능 자체가 깨질 수 있습니다. 정말 수정하시겠습니까?`;
export const PLANNING_RULES_DENY_MESSAGE = `기획 규칙(${PLANNING_RULES_FILE})은 대시보드가 실행한 AI(비서실장·직원·검증실)가 고칠 수 없습니다. 수정하면 AI 오케스트레이션 기능 자체가 깨질 수 있습니다. 규칙 변경이 필요하면 직접 고치지 말고 보고의 "확인 필요"에 변경 제안으로 적으세요.`;

/**
 * 기획 규칙 보호(1차 방어선): 레포에서 연 세션을 포함해 모든 세션에서 기획 규칙 파일 쓰기를 가로챈다.
 * 사람이 있는 세션은 위험을 안내하고 확인을 받는다(ask). 대시보드가 실행한 AI(automated)는 답할 사람이 없으므로 거부한다.
 * 셸 명령은 shellWriteTarget과 같은 최선 노력 판정이다. 편집기에서 직접 고치는 것은 막지 않는다.
 * 반환: null(허용) 또는 { decision: 'ask'|'deny', reason }
 */
export function decidePlanningRulesGuard(input, { program, automated = false, platform = process.platform, home = os.homedir() } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || !program) return null;
  if (input.hook_event_name && input.hook_event_name !== 'PreToolUse') return null;
  const P = pathApi(platform);
  const rules = canon(P.join(program, ...PLANNING_RULES_FILE.split('/')), platform);
  const tool = input.tool_name;
  const toolInput = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  const cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : program;
  let hit = false;
  const key = REPO_FILE_TOOLS[tool];
  if (key) {
    const file = toolInput[key];
    if (typeof file === 'string' && file) hit = within(rules, canon(P.resolve(cwd, expandHome(file, home)), platform), platform);
  } else if (SHELL_TOOLS.includes(tool)) {
    hit = Boolean(shellWriteTarget(toolInput.command, { program: rules, cwd, platform, home }));
  }
  if (!hit) return null;
  return automated ? { decision: 'deny', reason: PLANNING_RULES_DENY_MESSAGE } : { decision: 'ask', reason: PLANNING_RULES_ASK_MESSAGE };
}
