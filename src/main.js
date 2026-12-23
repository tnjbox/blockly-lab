
import './style.css';

import * as Blockly from 'blockly';
import { javascriptGenerator } from 'blockly/javascript';
import * as ZhHant from 'blockly/msg/zh-hant';

import { competitionToolbox } from './blockly/toolbox.js';
import { registerSmartRingBlocks } from './blockly/smartring-blocks.js';
import { registerInteractionBlocks } from './blockly/interaction-blocks.js';
import { smartRingRuntime } from './smartring/runtime.js';
import {
  toggleSimulator,
  isSimulatorOpen,
} from './smartring/simulator-bridge.js';

import { scaffoldUrlForCourse } from './lib/scaffold-content.js';
import { attachAnnotator, getAnnotations, setAnnotations, clearAllAnnotations } from './lib/annotator.js';
import { toggleInkPad } from './lib/inkpad.js';
import { getRemoteCourseError, isRemoteCourseCode } from './lib/remote-course.js';

import {
  getPublicCourseGroupListHtml,
  getCourseGroup,
  getRemoteCourseGroup,
  normalizeCourseCode,
  getDefaultTask,
  getTaskById,
  getAllCourseGroups,
  getCourseTypeLabel,
  inspectCourseGroup,
} from './courses/index.js';

Blockly.setLocale(ZhHant);
// 2026-09-10：對齊官方競賽平台的積木命名——內建text_print積木zh-hant預設顯示「輸出」，
// 但這個字眼跟旁邊「說出」（真正列入評分的積木）容易搞混，改成「輸出至訊息視窗」比照官方
// 平台，讓學生一眼看出這是印出來看的訊息，不是系統評分依據。
Blockly.Msg['TEXT_PRINT_TITLE'] = '輸出至訊息視窗 %1';
// Blockly內建zh-hant語系裡variables_set／math_change這兩個積木的翻譯用字很拗口
//（「賦值 %1 成 %2」「修改 %1 自 %2」），跟官方競賽平台的措辭不一致，改成官方平台的
// 「將 %1 設為 %2」「將 %1 的值加 %2」。
Blockly.Msg['VARIABLES_SET'] = '將 %1 設為 %2';
Blockly.Msg['MATH_CHANGE_TITLE'] = '將 %1 的值加 %2';
registerSmartRingBlocks();
registerInteractionBlocks();


// MVP-J08-1: SmartRing tasks use asynchronous hardware commands.
// Students operate blocks only, so all Blockly custom procedures are generated as async functions,
// and every procedure call is generated with await. This prevents errors such as:
// "await is only valid in async functions" when SmartRing wait/show blocks are placed inside a function.
function patchAsyncProcedureGenerators() {
  if (javascriptGenerator.__blocklyLabAsyncProceduresPatched) return;

  const patchDefinition = (blockType) => {
    const original = javascriptGenerator.forBlock[blockType];
    if (typeof original !== 'function') return;

    javascriptGenerator.forBlock[blockType] = function asyncProcedureDefinition(block, generator) {
      const code = original.call(this, block, generator);
      if (typeof code !== 'string') return code;
      return code.replace(/(^|\n)(\s*)function\s+/, '$1$2async function ');
    };
  };

  const patchStatementCall = (blockType) => {
    const original = javascriptGenerator.forBlock[blockType];
    if (typeof original !== 'function') return;

    javascriptGenerator.forBlock[blockType] = function asyncProcedureStatementCall(block, generator) {
      const code = original.call(this, block, generator);
      if (typeof code !== 'string') return code;

      const trimmed = code.trim();
      if (!trimmed || trimmed.startsWith('await ')) return code;

      const indentMatch = code.match(/^\s*/);
      const indent = indentMatch ? indentMatch[0] : '';
      const ending = code.endsWith('\n') ? '\n' : '';
      return `${indent}await ${trimmed}${ending}`;
    };
  };

  const patchValueCall = (blockType) => {
    const original = javascriptGenerator.forBlock[blockType];
    if (typeof original !== 'function') return;

    javascriptGenerator.forBlock[blockType] = function asyncProcedureValueCall(block, generator) {
      const result = original.call(this, block, generator);
      if (!Array.isArray(result)) return result;

      const [code, order] = result;
      if (typeof code !== 'string') return result;
      const asyncCode = code.trim().startsWith('await ') ? code : `await ${code}`;
      return [asyncCode, javascriptGenerator.ORDER_AWAIT ?? javascriptGenerator.ORDER_NONE ?? order];
    };
  };

  patchDefinition('procedures_defnoreturn');
  patchDefinition('procedures_defreturn');
  patchStatementCall('procedures_callnoreturn');
  patchValueCall('procedures_callreturn');

  javascriptGenerator.__blocklyLabAsyncProceduresPatched = true;
}

patchAsyncProcedureGenerators();

// MVP-J08-1 fixed: Blockly procedure definitions are emitted through generator definitions,
// so patching the procedure block generator alone may not change the final generated code.
// Apply a final safety pass to the complete JavaScript code before preview/execution.
//
// 排序積木bug修正（比照BlocklyYdws 2026-08-02的修法，2026-08-09移植進blockly-lab）：這個regex
// 原本是不分青紅皂白地把整份程式碼裡每一個頂層function宣告都轉成async，結果連Blockly自己用
// provideFunction_注入的內建輔助函式（例如lists_sort積木用到的listsGetSortCompare）也被轉成
// async。這些輔助函式是Blockly函式庫本身寫死的純同步工具函式，內容不可能包含任何學生積木
// （不會用到await），一旦被轉成async，呼叫端(list.slice().sort(listsGetSortCompare(...)))拿到的
// 就是一個Promise而不是真正的比較函式，導致.sort()噴錯「comparison function must be either
// a function or undefined: #<Promise>」。修法：明確排除這些已知的Blockly內建輔助函式名稱
// （清單來自node_modules/blockly/javascript_compressed.js裡所有provideFunction_呼叫），
// 只把其餘（學生自訂程序）的頂層function轉成async。
const BLOCKLY_BUILTIN_HELPER_NAMES = new Set([
  'listsGetRandomItem', 'listsGetSortCompare', 'listsRepeat',
  'mathIsPrime', 'mathMean', 'mathMedian', 'mathModes', 'mathRandomInt', 'mathRandomList', 'mathStandardDeviation',
  'subsequence', 'textCount', 'textRandomLetter', 'textReplace', 'textToTitleCase',
]);

function normalizeGeneratedAsyncProcedures(code) {
  if (typeof code !== 'string' || !code.trim()) return code;

  return code.replace(
    /(^|\n)(\s*)function\s+([A-Za-z_$][\w$]*)\s*\(/g,
    (match, prefix, indent, name) => {
      if (BLOCKLY_BUILTIN_HELPER_NAMES.has(name)) return match;
      return `${prefix}${indent}async function ${name}(`;
    }
  );
}

function getGeneratedUserCode({ withLoopGuard = false } = {}) {
  const previousTrap = javascriptGenerator.INFINITE_LOOP_TRAP;
  if (withLoopGuard) {
    javascriptGenerator.INFINITE_LOOP_TRAP = '__ydwsLoopGuard();\n';
  }
  try {
    const code = javascriptGenerator.workspaceToCode(workspace);
    return normalizeGeneratedAsyncProcedures(code);
  } finally {
    javascriptGenerator.INFINITE_LOOP_TRAP = previousTrap;
  }
}

// 2026-11-11：無窮迴圈保護。學生程式在網頁主執行緒上跑，沒有「詢問」的無窮迴圈會讓整個分頁卡死，
// 連「中止程式」都按不到。每個迴圈開頭都檢查一次：程式連續佔住瀏覽器超過 LOOP_GUARD_LIMIT_MS
// 沒有喘口氣，就丟出錯誤停止。用「心跳」判斷：程式有 await 真正的非同步動作（SmartRing、等待）時
// 心跳會繼續跳，不會被誤判；等待使用者輸入（prompt 對話框）回來後也重新計時。
const LOOP_GUARD_LIMIT_MS = 8000;
const LOOP_GUARD_MESSAGE = '程式已經連續執行超過 8 秒，可能進入了無窮迴圈，已自動停止。\n請檢查迴圈的結束條件會不會成立（例如「重複直到」的條件、計數迴圈的終點）。';

function createLoopGuard() {
  let lastBreath = performance.now();
  const heartbeat = setInterval(() => {
    lastBreath = performance.now();
  }, 100);
  return {
    check() {
      if (performance.now() - lastBreath > LOOP_GUARD_LIMIT_MS) {
        const error = new Error(LOOP_GUARD_MESSAGE);
        error.name = 'LoopGuardError';
        throw error;
      }
    },
    breathe() {
      lastBreath = performance.now();
    },
    dispose() {
      clearInterval(heartbeat);
    },
  };
}

const blocklyDiv = document.getElementById('blocklyDiv');
const codePreview = document.getElementById('codePreview');
const outputArea = document.getElementById('outputArea');

// 成績評分/上傳後端（Cloudflare Worker，blockly-lab獨立部署，跟BlocklyYdws的Worker分開），
// 取代直接呼叫Google Apps Script Web App URL。前端不再持有任何能寫入Sheet的密鑰；正確答案
// (expectedOutput)對contest模式課程也不會打包進這裡的課程JS，Worker那邊才有完整評分資料。
// 詳見 workers/score-grader/README.md。部署後請把這裡換成 wrangler deploy 印出的實際網址。
const SCORE_GRADER_WORKER_URL = 'https://blockly-lab-score-grader.tnjboxing.workers.dev';
const STUDENT_PROFILE_STORAGE_KEY = 'blocklyLabStudentProfileV1';

// 2026-08-13使用者決定：blockly-lab要公開分享給外校老師使用，成績上傳（送進本帳號的
// Google Sheet）對外校學生沒有意義，且blockly-lab跟BlocklyYdws的score-grader Worker
// 是同一個Cloudflare帳號、免費額度共用，全平台停用這個功能以避免外部流量吃掉額度。
// 按鈕維持原本顯示/啟用邏輯（updateSubmitScoreVisibility()完全沒動），只有按下去
// 真正送出這一步被擋掉，不分課程模式。要恢復功能只要把這個常數改回true。
const SCORE_SUBMISSION_ENABLED = false;

const btnConnectSmartRing = document.getElementById('btnConnectSmartRing');
const btnDisconnectSmartRing = document.getElementById('btnDisconnectSmartRing');
const btnToggleSimulator = document.getElementById('btnToggleSimulator');
const btnTestLedRed = document.getElementById('btnTestLedRed');
const btnTestLedClear = document.getElementById('btnTestLedClear');

const btnLoadSample = document.getElementById('btnLoadSample');
const btnRun = document.getElementById('btnRun');
const btnStop = document.getElementById('btnStop');
const btnClear = document.getElementById('btnClear');
const btnSaveBlocks = document.getElementById('btnSaveBlocks');
const btnLoadBlocks = document.getElementById('btnLoadBlocks');
const blockFileInput = document.getElementById('blockFileInput');
const btnCopyCode = document.getElementById('btnCopyCode');
const btnClearOutput = document.getElementById('btnClearOutput');
const btnToggleResultPanel = document.getElementById('btnToggleResultPanel');
const btnClearStudentProfile = document.getElementById('btnClearStudentProfile');

const studentClass = document.getElementById('studentClass');
const studentNumber = document.getElementById('studentNumber');
const studentName = document.getElementById('studentName');
const courseCode = document.getElementById('courseCode');
const courseModeButtons = Array.from(document.querySelectorAll('#courseModeSwitch [data-mode]'));
const taskSelector = document.getElementById('taskSelector');

const btnLoadCourse = document.getElementById('btnLoadCourse');
const btnOpenCourseManager = document.getElementById('btnOpenCourseManager');
const btnTestTask = document.getElementById('btnTestTask');
const btnSubmitScore = document.getElementById('btnSubmitScore');

const taskInfo = document.getElementById('taskInfo');
const sidePanel = document.querySelector('.side-panel');
const taskPanelHeading = document.getElementById('taskPanelHeading');
const taskPanel = document.querySelector('.task-panel');
const btnToggleTaskPanel = document.getElementById('btnToggleTaskPanel');
const modeStatus = document.getElementById('modeStatus');
const smartRingStatus = document.getElementById('smartRingStatus');
const btnToggleSmartRingPanel = document.getElementById('btnToggleSmartRingPanel');
const smartRingInfo = document.getElementById('smartRingInfo');
const resultPanel = document.querySelector('.result-panel');

const serialStatusValue = document.getElementById('serialStatusValue');
const buttonStateValue = document.getElementById('buttonStateValue');
const rawStateValue = document.getElementById('rawStateValue');
const lastCommandValue = document.getElementById('lastCommandValue');

const tabBlocks = document.getElementById('tabBlocks');
const tabCode = document.getElementById('tabCode');
const blocksView = document.getElementById('blocksView');
const codeView = document.getElementById('codeView');

const courseManagerModal = document.getElementById('courseManagerModal');
const courseManagerBody = document.getElementById('courseManagerBody');
const btnCloseCourseManager = document.getElementById('btnCloseCourseManager');

const taskModal = document.getElementById('taskModal');
const taskModalTitle = document.getElementById('taskModalTitle');
const taskModalBody = document.getElementById('taskModalBody');
const btnOpenTaskModal = document.getElementById('btnOpenTaskModal');
const btnCloseTaskModal = document.getElementById('btnCloseTaskModal');

let workspace = null;
let currentCourseGroup = null;
let currentTask = null;
let currentCourseMode = 'learning';
// 模式不能切換的原因（空字串＝可以切換）；見 applyCourseModeRule()
let courseModeLockReason = '';
let isUserProgramRunning = false;
let hasProgrammingAssessmentResult = false;
let lastAssessmentResult = null;
let hasLoadedStarterForCurrentTask = false;

// 2026-10-01：學生只要載入過某一題的範例，這一題就不能上傳成績，直到「清除工作區」並
// 重新手刻積木為止（2026-10-06修正：之前的版本把這個鎖做成永久性——連清除工作區、重新整理
// 都解不開——結果變成即使學生清空畫布、自己重新刻出一份跟範例完全無關的答案，也永遠無法
// 上傳，不符合原本「只要不是直接拿範例交差就該放行」的用意）。
// 機制：載入範例時把「課程::題號」記進這台瀏覽器的localStorage；清除工作區時把這個鎖解開
// （連同hasLoadedStarterForCurrentTask一起重設，見clearWorkspace()）。防堵的重點還是原本的
// 漏洞——「載入範例→存檔→清除工作區→載回積木檔」——這條路徑不受這次修正影響：存檔時會在
// 積木檔裡加上標記，載入帶標記的檔案、或內容和範例完全相同的積木檔，一樣會立刻重新鎖住。
const DEMO_LOCK_STORAGE_KEY = 'ydwsDemoLockedTasks';
const demoLockedTasks = (() => {
  try {
    return new Set(JSON.parse(window.localStorage.getItem(DEMO_LOCK_STORAGE_KEY) || '[]'));
  } catch {
    return new Set();
  }
})();

function getTaskLockKey(courseGroup = currentCourseGroup, task = currentTask) {
  return courseGroup?.id && task?.id ? `${courseGroup.id}::${task.id}` : '';
}

function persistDemoLockedTasks() {
  try {
    window.localStorage.setItem(DEMO_LOCK_STORAGE_KEY, JSON.stringify([...demoLockedTasks]));
  } catch {
    // localStorage不可用時，至少這次瀏覽仍然反映在記憶體內的Set裡。
  }
}

function lockTaskForDemo(key) {
  if (!key) return;
  demoLockedTasks.add(key);
  persistDemoLockedTasks();
}

// 清除工作區時呼叫，把這一題解鎖——之後只要沒有再載入範例或範例檔案，就能正常上傳成績。
function unlockTaskForDemo(key) {
  if (!key || !demoLockedTasks.has(key)) return;
  demoLockedTasks.delete(key);
  persistDemoLockedTasks();
}

function isCurrentTaskDemoLocked() {
  return hasLoadedStarterForCurrentTask || demoLockedTasks.has(getTaskLockKey());
}

// 去掉id、座標、變數宣告與空白後的積木結構，用來比對「載入的積木檔是不是範例原封不動」。
function normalizeBlocksXml(dom) {
  dom.querySelectorAll('variables').forEach((el) => el.remove());
  dom.querySelectorAll('*').forEach((el) => ['id', 'x', 'y'].forEach((attr) => el.removeAttribute(attr)));
  return Blockly.Xml.domToText(dom).replace(/\s+/g, '');
}

function workspaceMatchesStarter(starterXml) {
  if (!workspace || !starterXml) return false;
  const temp = new Blockly.Workspace();
  try {
    Blockly.Xml.domToWorkspace(Blockly.utils.xml.textToDom(starterXml), temp);
    return normalizeBlocksXml(Blockly.Xml.workspaceToDom(temp, true)) ===
      normalizeBlocksXml(Blockly.Xml.workspaceToDom(workspace, true));
  } catch {
    return false;
  } finally {
    temp.dispose();
  }
}
let isSmartRingPanelCollapsed = false;
let isTaskPanelCollapsed = false;
let isResultPanelCollapsed = false;


function normalizeCourseMode(mode) {
  return mode === 'contest' || mode === 'competition' ? 'contest' : 'learning';
}

function getModeText(mode = currentCourseMode) {
  return normalizeCourseMode(mode) === 'contest' ? '競賽模式' : '學習模式';
}

function isCompetitionMode() {
  return normalizeCourseMode(currentCourseMode) === 'contest';
}

function getCourseType(courseGroup = currentCourseGroup) {
  return courseGroup?.type || (String(courseGroup?.id || '').startsWith('JS') ? 'programming' : 'smartring');
}

function updateCourseModeDisplay() {
  const modeText = getModeText();
  const hasCourse = Boolean(currentCourseGroup);

  modeStatus.textContent = hasCourse ? `目前模式：${modeText}` : '目前模式：尚未載入課程';

  courseModeButtons.forEach((button) => {
    const isActive = hasCourse && normalizeCourseMode(button.dataset.mode) === normalizeCourseMode(currentCourseMode);
    button.classList.toggle('active', isActive);
    button.disabled = !hasCourse || Boolean(courseModeLockReason);
    button.textContent = `${isActive && courseModeLockReason ? '🔒 ' : ''}${getModeText(button.dataset.mode)}`;
    button.title = !hasCourse
      ? '請先載入課程。'
      : courseModeLockReason || (button.dataset.mode === 'contest'
        ? '競賽模式：不能載入範例，評分只顯示每筆測資是否通過。'
        : '學習模式：可以載入範例，評分會顯示輸入、預期輸出與實際輸出。');
  });
}

// 2026-11-05：程式解題課程只要有任何一題附範例，學生可自行切換學習／競賽模式（預設競賽模式）；
// 沒有範例的課程（如A系列、縣市賽）或教師在後台鎖定測驗的課程固定競賽模式。
// SmartRing課程不評分、不上傳成績，維持學習模式不顯示切換。
function applyCourseModeRule(courseGroup) {
  if (!isProgrammingProblemTask(null, courseGroup)) {
    currentCourseMode = 'learning';
    courseModeLockReason = 'SmartRing 課程不區分學習／競賽模式。';
  } else if (courseGroup.contestLock) {
    currentCourseMode = 'contest';
    courseModeLockReason = '老師已將這門課設為測驗，只能使用競賽模式。';
  } else if (!courseGroup.tasks?.some((task) => task.starterXml)) {
    currentCourseMode = 'contest';
    courseModeLockReason = '這是測驗課程（沒有範例解答），只能使用競賽模式。';
  } else {
    currentCourseMode = 'contest';
    courseModeLockReason = '';
  }
}

function switchCourseMode(mode) {
  if (!currentCourseGroup || courseModeLockReason) return;
  const nextMode = normalizeCourseMode(mode);
  if (nextMode === normalizeCourseMode(currentCourseMode)) return;

  currentCourseMode = nextMode;
  updateModeStatus();
  updateTaskActionButtons();
  outputArea.textContent = nextMode === 'contest'
    ? '已切換為競賽模式：不能載入範例，系統評分只顯示每筆測資是否通過。'
    : '已切換為學習模式：可以載入範例（載入過範例的題目不能上傳成績），系統評分會顯示詳細比對結果。';
}

function isProgrammingProblemTask(task = currentTask, courseGroup = currentCourseGroup) {
  return (
    getCourseType(courseGroup) === 'programming' ||
    String(courseGroup?.id || '').startsWith('JS') ||
    String(task?.type || '').includes('解題')
  );
}

function updateSubmitScoreVisibility() {
  if (!btnSubmitScore) return;

  const profileStatus = getStudentProfileCompleteness();
  const isProgrammingCourse = Boolean(
    currentCourseGroup &&
      currentTask &&
      isProgrammingProblemTask(currentTask, currentCourseGroup)
  );
  const hasValidAssessmentResult = Boolean(
    hasProgrammingAssessmentResult &&
      lastAssessmentResult &&
      lastAssessmentResult.total > 0
  );
  const shouldEnable = Boolean(
    isProgrammingCourse &&
      hasValidAssessmentResult &&
      !isCurrentTaskDemoLocked() &&
      !isUserProgramRunning
  );

  btnSubmitScore.hidden = false;
  btnSubmitScore.disabled = !shouldEnable;

  if (!currentTask || !isProgrammingProblemTask(currentTask, currentCourseGroup)) {
    btnSubmitScore.title = '請先載入程式解題課程並完成系統評分。';
  } else if (!hasProgrammingAssessmentResult || !hasValidAssessmentResult) {
    btnSubmitScore.title = '請先完成系統評分。';
  } else if (isCurrentTaskDemoLocked()) {
    btnSubmitScore.title = '本題已載入過範例積木，不能上傳成績。';
  } else if (!profileStatus.ok) {
    btnSubmitScore.title = `已完成系統評分；按下後會提示補填：${profileStatus.missingFields.join('、')}`;
  } else {
    btnSubmitScore.title = '上傳本次系統評分結果。';
  }
}

function updateTaskActionButtons() {
  if (btnTestTask) {
    const canUseSystemAssessment = Boolean(
      currentCourseGroup &&
        currentTask &&
        isProgrammingProblemTask() &&
        !isUserProgramRunning
    );

    btnTestTask.disabled = !canUseSystemAssessment;

    if (!currentTask) {
      btnTestTask.title = '請先載入程式解題課程。';
    } else if (!isProgrammingProblemTask()) {
      btnTestTask.title = 'SmartRing 課程不進行系統評分，請使用「執行程式」。';
    } else {
      btnTestTask.title = '使用題目內建測資進行系統評分。';
    }
  }

  if (btnLoadSample) {
    const canLoadStarter = Boolean(currentTask?.starterXml && !isUserProgramRunning && !isCompetitionMode());
    btnLoadSample.disabled = !canLoadStarter;
    btnLoadSample.title = isCompetitionMode()
      ? '競賽模式不能載入範例，請切換到學習模式。'
      : currentTask?.starterXml
        ? '載入目前題目的範例積木，會覆蓋工作區。'
        : '請先載入有範例積木的課程任務。';
  }

  updateSubmitScoreVisibility();
}

function resetCompetitionAssessmentResult() {
  hasProgrammingAssessmentResult = false;
  lastAssessmentResult = null;
  updateSubmitScoreVisibility();
}

function getRequiredStudentFields() {
  return [
    { key: 'className', label: '班級', element: studentClass },
    { key: 'seatNumber', label: '座號', element: studentNumber },
    { key: 'name', label: '姓名', element: studentName },
  ];
}

function getStudentProfileCompleteness(profile = getStudentProfile()) {
  const missingFields = getRequiredStudentFields()
    .filter((field) => !String(profile[field.key] || '').trim())
    .map((field) => field.label);

  return {
    ok: missingFields.length === 0,
    missingFields,
  };
}

function markStudentProfileFields(missingFields = []) {
  getRequiredStudentFields().forEach((field) => {
    const wrapper = field.element?.closest('.field-group');
    const isMissing = missingFields.includes(field.label);
    wrapper?.classList.toggle('field-required-missing', isMissing);
    field.element?.setAttribute('aria-invalid', isMissing ? 'true' : 'false');
  });
}

function getStudentKey(profile = getStudentProfile()) {
  return [profile.className, profile.seatNumber, profile.name]
    .map((part) => String(part || '').trim())
    .filter(Boolean)
    .join('-');
}

function saveStudentProfileToStorage() {
  const profile = getStudentProfile();

  try {
    window.localStorage.setItem(
      STUDENT_PROFILE_STORAGE_KEY,
      JSON.stringify({
        className: profile.className,
        seatNumber: profile.seatNumber,
        name: profile.name,
      })
    );
  } catch (error) {
    console.warn('[Blockly Lab] 無法儲存學生資料到 localStorage。', error);
  }
}

function restoreStudentProfileFromStorage() {
  try {
    const raw = window.localStorage.getItem(STUDENT_PROFILE_STORAGE_KEY);
    if (!raw) return;

    const profile = JSON.parse(raw);
    studentClass.value = String(profile.className || '');
    studentNumber.value = String(profile.seatNumber || '');
    studentName.value = String(profile.name || '');
  } catch (error) {
    console.warn('[Blockly Lab] 無法讀取 localStorage 中的學生資料。', error);
  }
}

function clearStudentProfile() {
  studentClass.value = '';
  studentNumber.value = '';
  studentName.value = '';

  try {
    window.localStorage.removeItem(STUDENT_PROFILE_STORAGE_KEY);
  } catch (error) {
    console.warn('[Blockly Lab] 無法清除 localStorage 中的學生資料。', error);
  }

  markStudentProfileFields([]);
  updateSubmitScoreVisibility();
  clearWorkDraft();
  clearAllAnnotations();
  outputArea.textContent = '已清除學生資料，以及這台電腦上暫存的程式與畫重點。';
}

function handleStudentProfileInput() {
  saveStudentProfileToStorage();
  markStudentProfileFields([]);
  updateSubmitScoreVisibility();
}

function initBlockly() {
  workspace = Blockly.inject(blocklyDiv, {
    toolbox: competitionToolbox,
    trashcan: true,
    scrollbars: true,
    move: {
      scrollbars: true,
      drag: true,
      wheel: true,
    },
    zoom: {
      controls: true,
      wheel: true,
      startScale: 0.9,
      maxScale: 1.4,
      minScale: 0.5,
      scaleSpeed: 1.1,
    },
    grid: {
      spacing: 24,
      length: 3,
      colour: '#d8dce3',
      snap: true,
    },
    renderer: 'geras',
  });

  workspace.addChangeListener(updateCodePreview);
  workspace.addChangeListener(scheduleWorkDraftSave);
  updateCodePreview();
}

function updateCodePreview() {
  if (!workspace) return;

  const code = getGeneratedUserCode();
  codePreview.textContent = code.trim() || '// 尚未建立程式';
}

function writeOutput(message) {
  const currentText = outputArea.textContent;

  if (currentText === '尚未執行程式。' || currentText === '') {
    outputArea.textContent = String(message);
    return;
  }

  outputArea.textContent += `\n${String(message)}`;
}

function clearOutput() {
  outputArea.textContent = '';
}

function setProgramRunningUi(isRunning) {
  isUserProgramRunning = isRunning;

  if (btnRun) {
    btnRun.disabled = isRunning;
  }

  if (btnStop) {
    btnStop.disabled = !isRunning;
  }

  updateTaskActionButtons();
}

function stopUserCode() {
  if (!isUserProgramRunning) {
    outputArea.textContent = '目前沒有正在執行的程式。';
    return;
  }

  smartRingRuntime.stopProgram();
  writeOutput('已送出中止程式請求，程式會在下一個 SmartRing 等待或硬體指令處停止。');
}

function appendOutput(message) {
  const currentText = outputArea.textContent;

  if (currentText === '尚未執行程式。' || currentText === '') {
    outputArea.textContent = String(message);
    return;
  }

  outputArea.textContent += `\n${String(message)}`;
}

function createPromptReader(inputText = '') {
  const normalizedInput = String(inputText ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = normalizedInput.length > 0 ? normalizedInput.split('\n') : [];
  let index = 0;

  return () => {
    const value = index < lines.length ? lines[index] : '';
    index += 1;
    return value;
  };
}

function createTokenReader(inputText = '') {
  const tokens = String(inputText ?? '').trim().length > 0
    ? String(inputText ?? '').trim().split(/\s+/)
    : [];
  let index = 0;

  return () => {
    const value = index < tokens.length ? tokens[index] : '';
    index += 1;
    return value;
  };
}

async function executeGeneratedCode({ inputText = null, writeToOutput = false, onLine = null } = {}) {
  if (!workspace) {
    return { ok: false, output: '', error: new Error('Blockly 工作區尚未初始化。') };
  }

  if (isUserProgramRunning) {
    const error = new Error('程式仍在執行中，請先按「中止程式」。');
    if (writeToOutput) {
      if (onLine) onLine(error.message, 'system'); else appendOutput(error.message);
    }
    return { ok: false, output: '', error };
  }

  // 執行前先暫存：萬一瀏覽器卡死，重新整理後還能還原
  saveWorkDraftNow();
  const code = getGeneratedUserCode({ withLoopGuard: true });

  if (!code.trim()) {
    const error = new Error('目前沒有可以執行的程式。');
    if (writeToOutput) {
      if (onLine) onLine(error.message, 'system'); else outputArea.textContent = error.message;
    }
    return { ok: false, output: '', error };
  }

  const capturedOutput = [];
  // 官方平台行為（實測確認）：「輸出至訊息視窗」積木（text_print，底層走 window.alert）只是給
  // 學生看的顯示訊息，不列入評分；只有「說出」積木（interaction_say，底層走 print()）
  // 的內容才會被拿去跟 expectedOutput 比對。sayOutput 只收集 print() 的內容，供
  // requiresGreenFlag 課程評分用；capturedOutput 維持收集全部輸出（含 alert/console.log），
  // 給「執行程式」除錯顯示與舊課程評分沿用。
  const sayOutput = [];
  const originalAlert = window.alert;
  const originalPrompt = window.prompt;
  const originalConsoleLog = console.log;
  const promptReader = createPromptReader(inputText ?? '');
  const tokenReader = createTokenReader(inputText ?? '');
  const shouldMockInput = inputText !== null && inputText !== undefined;

  const capture = (message = '', channel = 'system') => {
    const text = String(message);
    capturedOutput.push(text);
    if (writeToOutput) {
      if (onLine) {
        onLine(text, channel);
      } else {
        appendOutput(text);
      }
    }
  };

  smartRingRuntime.resetProgramStop();
  setProgramRunningUi(true);
  const loopGuard = createLoopGuard();
  // 等待輸入（對話框）回來之後重新計時，等待的時間不算在「連續執行」裡
  const withBreath = (reader) => (...args) => {
    const value = reader(...args);
    loopGuard.breathe();
    return value;
  };

  try {
    window.alert = (message) => {
      capture(message, 'system');
    };

    if (shouldMockInput) {
      window.prompt = () => promptReader();
    }

    console.log = (...args) => {
      capture(args.join(' '), 'system');
      originalConsoleLog(...args);
    };

    const safePrint = (message) => {
      sayOutput.push(String(message));
      capture(message, 'say');
    };

    const runner = new Function(
      'print',
      'SmartRing',
      'readLine',
      'prompt',
      'askAndWait',
      '__ydwsLoopGuard',
      `
      "use strict";
      return (async () => {
        ${code}
      })();
      `
    );

    const promptArgument = shouldMockInput ? promptReader : originalPrompt.bind(window);
    const askAndWaitArgument = shouldMockInput ? tokenReader : originalPrompt.bind(window);
    await runner(safePrint, smartRingRuntime, withBreath(promptReader), withBreath(promptArgument), withBreath(askAndWaitArgument), loopGuard.check);

    return {
      ok: true,
      output: capturedOutput.join('\n'),
      sayOutput: sayOutput.join('\n'),
      error: null,
    };
  } catch (error) {
    if (writeToOutput) {
      const message = (error?.name === 'AbortError' || error?.message === '程式已中止。')
        ? '程式已中止。'
        : `程式執行發生錯誤：\n${error.message}`;
      if (onLine) {
        onLine(message, 'system');
      } else {
        outputArea.textContent = message;
      }
    }

    return {
      ok: false,
      output: capturedOutput.join('\n'),
      sayOutput: sayOutput.join('\n'),
      error,
    };
  } finally {
    window.alert = originalAlert;
    window.prompt = originalPrompt;
    console.log = originalConsoleLog;
    loopGuard.dispose();
    setProgramRunningUi(false);
    smartRingRuntime.resetProgramStop();
  }
}

// 2026-09-10：對齊官方競賽平台的「自行測試」畫面——「執行程式」的輸出一律分成兩塊：
// 上面「輸出：」是說出內容（interaction_say＝print()，系統評分實際比對的內容），
// 下面「訊息：」是輸出至訊息視窗積木＝window.alert、console.log、系統狀態訊息（不列入
// 評分）。以前只有requiresGreenFlag課程才會分開顯示，其餘課程（例如SmartRing課程）兩種
// 內容會混在一起、無法分辨哪些有算分，現在不分課程類型一律套用同一套分區顯示。
function renderSplitOutputPanes(sayLines, systemLines) {
  const sayText = sayLines.length > 0 ? escapeHtml(sayLines.join('\n')) : '（尚無內容）';
  const systemText = systemLines.length > 0 ? escapeHtml(systemLines.join('\n')) : '（尚無內容）';

  outputArea.innerHTML = `
    <div class="dual-output-panes">
      <div class="output-pane output-pane-say">
        <h3>輸出：</h3>
        <pre class="output-pane-content">${sayText}</pre>
      </div>
      <div class="output-pane output-pane-system">
        <h3>訊息：</h3>
        <pre class="output-pane-content">${systemText}</pre>
      </div>
    </div>
  `;
}

async function runUserCode() {
  if (!workspace) return;

  clearOutput();

  const sayLines = [];
  const systemLines = [];
  renderSplitOutputPanes(sayLines, systemLines);

  const result = await executeGeneratedCode({
    writeToOutput: true,
    onLine: (text, channel) => {
      if (channel === 'say') {
        sayLines.push(text);
      } else {
        systemLines.push(text);
      }
      renderSplitOutputPanes(sayLines, systemLines);
    },
  });

  if (result.ok && systemLines.length === 0 && sayLines.length === 0) {
    renderSplitOutputPanes([], ['程式執行完成：']);
  }
}


function clearWorkspace() {
  if (!workspace) return;

  const confirmed = window.confirm('確定要清除目前所有積木嗎？');

  if (!confirmed) return;

  workspace.clear();
  hasLoadedStarterForCurrentTask = false;
  unlockTaskForDemo(getTaskLockKey());
  resetCompetitionAssessmentResult();
  updateCodePreview();
  updateTaskActionButtons();
  outputArea.textContent = isCurrentTaskDemoLocked()
    ? '已清除工作區，評分結果已重置。提醒：本題已載入過範例，仍然不能上傳成績。'
    : '已清除工作區，評分結果已重置。重新刻出自己的答案後即可正常上傳成績。';
}

function copyCode() {
  const code = codePreview.textContent || '';

  navigator.clipboard
    .writeText(code)
    .then(() => {
      outputArea.textContent = '已複製 JavaScript 程式碼。';
    })
    .catch(() => {
      outputArea.textContent = '複製失敗，請手動選取程式碼。';
    });
}

function switchWorkspaceTab(targetTab) {
  const showCode = targetTab === 'code';

  tabBlocks.classList.toggle('active', !showCode);
  tabCode.classList.toggle('active', showCode);
  blocksView.classList.toggle('active', !showCode);
  codeView.classList.toggle('active', showCode);

  updateCodePreview();

  if (!showCode && workspace) {
    setTimeout(() => {
      Blockly.svgResize(workspace);
    }, 0);
  }
}

function loadSample() {
  if (!workspace) return;

  if (!currentTask) {
    outputArea.textContent = '請先載入課程與子任務，再按「載入範例」。';
    return;
  }

  if (isCompetitionMode()) {
    outputArea.textContent = '競賽模式不能載入範例，請先切換到學習模式。';
    return;
  }

  if (!currentTask.starterXml) {
    outputArea.textContent = `${currentTask.id}｜${currentTask.title} 尚未提供範例積木。`;
    return;
  }

  const confirmed = window.confirm(
    '載入範例會清除目前工作區積木，確定要載入目前題目的範例嗎？'
  );

  if (!confirmed) return;

  loadCourseStarter(currentTask);
}

function loadSmartRingSample() {
  if (!workspace) return;

  workspace.clear();

  const xmlText = `
    <xml xmlns="https://developers.google.com/blockly/xml">
      <block type="controls_if" x="40" y="40">
        <value name="IF0">
          <block type="smartring_button_pressed">
            <field name="BUTTON">1</field>
          </block>
        </value>
        <statement name="DO0">
          <block type="smartring_set_led_rgb">
            <value name="INDEX">
              <shadow type="math_number">
                <field name="NUM">1</field>
              </shadow>
            </value>
            <value name="R">
              <shadow type="math_number">
                <field name="NUM">30</field>
              </shadow>
            </value>
            <value name="G">
              <shadow type="math_number">
                <field name="NUM">0</field>
              </shadow>
            </value>
            <value name="B">
              <shadow type="math_number">
                <field name="NUM">0</field>
              </shadow>
            </value>
            <next>
              <block type="smartring_wait_ms">
                <value name="MS">
                  <shadow type="math_number">
                    <field name="NUM">100</field>
                  </shadow>
                </value>
                <next>
                  <block type="text_print">
                    <value name="TEXT">
                      <block type="text">
                        <field name="TEXT">BTN1/F 被按下，用 RGB 點亮第 1 顆 LED</field>
                      </block>
                    </value>
                  </block>
                </next>
              </block>
            </next>
          </block>
        </statement>
      </block>
    </xml>
  `;

  const xmlDom = Blockly.utils.xml.textToDom(xmlText);
  Blockly.Xml.domToWorkspace(xmlDom, workspace);

  updateCodePreview();
  switchWorkspaceTab('blocks');
  outputArea.textContent = '已載入 SmartRing 範例：按鈕控制 LED。';
}

function loadSmartRingArraySample() {
  if (!workspace) return;

  workspace.clear();

  const xmlText = `
    <xml xmlns="https://developers.google.com/blockly/xml">
      <block type="smartring_demo_pattern" x="40" y="40">
        <field name="PATTERN">centerFour</field>
        <field name="COLOR">blue</field>
        <next>
          <block type="smartring_wait_ms">
            <value name="MS"><shadow type="math_number"><field name="NUM">500</field></shadow></value>
            <next>
              <block type="smartring_demo_status_display">
                <field name="STATUS">progress</field>
                <value name="VALUE"><shadow type="math_number"><field name="NUM">6</field></shadow></value>
                <value name="MAX"><shadow type="math_number"><field name="NUM">12</field></shadow></value>
                <field name="COLOR">green</field>
                <next>
                  <block type="smartring_wait_ms">
                    <value name="MS"><shadow type="math_number"><field name="NUM">500</field></shadow></value>
                    <next>
                      <block type="smartring_play_blink_animation">
                        <field name="COLOR">red</field>
                        <value name="TIMES"><shadow type="math_number"><field name="NUM">2</field></shadow></value>
                        <next>
                          <block type="smartring_wait_ms">
                            <value name="MS"><shadow type="math_number"><field name="NUM">300</field></shadow></value>
                            <next>
                              <block type="smartring_play_fill_animation">
                                <field name="COLOR">yellow</field>
                                <value name="SPEED"><shadow type="math_number"><field name="NUM">80</field></shadow></value>
                                <next>
                                  <block type="smartring_wait_ms">
                                    <value name="MS"><shadow type="math_number"><field name="NUM">300</field></shadow></value>
                                    <next>
                                      <block type="smartring_play_running_light_animation">
                                        <field name="COLOR">cyan</field>
                                        <value name="SPEED"><shadow type="math_number"><field name="NUM">80</field></shadow></value>
                                        <next>
                                          <block type="smartring_wait_ms">
                                            <value name="MS"><shadow type="math_number"><field name="NUM">300</field></shadow></value>
                                            <next>
                                              <block type="smartring_play_shift_left_animation">
                                                <field name="COLOR">purple</field>
                                                <value name="TIMES"><shadow type="math_number"><field name="NUM">1</field></shadow></value>
                                                <value name="SPEED"><shadow type="math_number"><field name="NUM">80</field></shadow></value>
                                                <next>
                                                  <block type="smartring_wait_ms">
                                                    <value name="MS"><shadow type="math_number"><field name="NUM">300</field></shadow></value>
                                                    <next>
                                                      <block type="smartring_play_alternate_blink_animation">
                                                        <field name="COLOR1">red</field>
                                                        <field name="COLOR2">blue</field>
                                                        <value name="TIMES"><shadow type="math_number"><field name="NUM">2</field></shadow></value>
                                                        <next>
                                                          <block type="smartring_wait_ms">
                                                            <value name="MS"><shadow type="math_number"><field name="NUM">300</field></shadow></value>
                                                            <next>
                                                              <block type="smartring_play_breathing_animation">
                                                                <field name="COLOR">purple</field>
                                                                <value name="TIMES"><shadow type="math_number"><field name="NUM">1</field></shadow></value>
                                                                <next>
                                                                  <block type="smartring_wait_ms">
                                                                    <value name="MS"><shadow type="math_number"><field name="NUM">300</field></shadow></value>
                                                                    <next>
                                                                      <block type="smartring_play_rainbow_animation">
                                                                        <value name="SPEED"><shadow type="math_number"><field name="NUM">60</field></shadow></value>
                                                                        <next>
                                                                          <block type="smartring_wait_ms">
                                                                            <value name="MS"><shadow type="math_number"><field name="NUM">300</field></shadow></value>
                                                                            <next>
                                                                              <block type="smartring_play_clear_animation">
                                                                                <value name="SPEED"><shadow type="math_number"><field name="NUM">80</field></shadow></value>
                                                                              </block>
                                                                            </next>
                                                                          </block>
                                                                        </next>
                                                                      </block>
                                                                    </next>
                                                                  </block>
                                                                </next>
                                                              </block>
                                                            </next>
                                                          </block>
                                                        </next>
                                                      </block>
                                                    </next>
                                                  </block>
                                                </next>
                                              </block>
                                            </next>
                                          </block>
                                        </next>
                                      </block>
                                    </next>
                                  </block>
                                </next>
                              </block>
                            </next>
                          </block>
                        </next>
                      </block>
                    </next>
                  </block>
                </next>
              </block>
            </next>
          </block>
        </next>
      </block>

      <block type="smartring_clear_led_buffer" x="40" y="430">
        <next>
          <block type="smartring_set_buffer_led_color">
            <value name="INDEX"><shadow type="math_number"><field name="NUM">1</field></shadow></value>
            <field name="COLOR">red</field>
            <next>
              <block type="smartring_set_buffer_led_channel">
                <value name="INDEX"><shadow type="math_number"><field name="NUM">2</field></shadow></value>
                <value name="CHANNEL"><shadow type="smartring_rgb_channel"><field name="CHANNEL">g</field></shadow></value>
                <value name="VALUE"><shadow type="math_number"><field name="NUM">30</field></shadow></value>
                <next>
                  <block type="smartring_set_buffer_led_rgb">
                    <value name="INDEX"><shadow type="math_number"><field name="NUM">3</field></shadow></value>
                    <value name="R"><shadow type="math_number"><field name="NUM">30</field></shadow></value>
                    <value name="G"><shadow type="math_number"><field name="NUM">30</field></shadow></value>
                    <value name="B"><shadow type="math_number"><field name="NUM">0</field></shadow></value>
                    <next>
                      <block type="smartring_show_led_buffer" />
                    </next>
                  </block>
                </next>
              </block>
            </next>
          </block>
        </next>
      </block>
    </xml>
  `;

  const xmlDom = Blockly.utils.xml.textToDom(xmlText);
  Blockly.Xml.domToWorkspace(xmlDom, workspace);

  updateCodePreview();
  switchWorkspaceTab('blocks');
  outputArea.textContent = '已載入 SR-A01 範例：程式中止、陣列位移動畫、進階視覺效果 DEMO 與暫存陣列 RGB 仿作。';
}

function getStudentProfile() {
  return {
    className: studentClass.value.trim(),
    seatNumber: studentNumber.value.trim(),
    name: studentName.value.trim(),
    courseCode: courseCode.value.trim().toUpperCase(),
    taskId: taskSelector.value,
    mode: currentCourseMode,
  };
}

function createSafeFileName(text) {
  return String(text)
    .trim()
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function createWorkspaceFileName() {
  const profile = getStudentProfile();

  const parts = [
    profile.taskId || profile.courseCode || 'SmartRing',
    profile.className,
    profile.seatNumber,
    profile.name,
  ]
    .map(createSafeFileName)
    .filter(Boolean);

  return `${parts.join('_') || 'SmartRing'}.blockly.xml`;
}

// 2026-11-11：自動暫存工作區。積木變動（停手 0.8 秒後）、按「執行程式」「系統評分」的當下都會存一次，
// 存在這台瀏覽器的 localStorage（只有一份，跟著目前的課程與題目）。重新整理或瀏覽器當掉重開後自動還原，
// 並回到原本的課程與題目。範例鎖（data-ydws-demo）跟著一起存，避免重新整理就繞過「載入過範例不能上傳成績」。
// 清除學生資料時一起刪除（共用電腦，下一位學生不會看到）。
const WORK_DRAFT_STORAGE_KEY = 'ydws-work-draft-v1';
let workDraftTimer = null;
let isRestoringWorkDraft = false;

function buildWorkspaceXmlDom() {
  const xmlDom = Blockly.Xml.workspaceToDom(workspace);
  if (isCurrentTaskDemoLocked() && getTaskLockKey()) {
    xmlDom.setAttribute('data-ydws-demo', getTaskLockKey());
  }
  return xmlDom;
}

function saveWorkDraftNow() {
  clearTimeout(workDraftTimer);
  workDraftTimer = null;
  if (!workspace || isRestoringWorkDraft) return;
  try {
    if (workspace.getAllBlocks(false).length === 0) {
      window.localStorage.removeItem(WORK_DRAFT_STORAGE_KEY);
      return;
    }
    window.localStorage.setItem(WORK_DRAFT_STORAGE_KEY, JSON.stringify({
      xml: Blockly.Xml.domToText(buildWorkspaceXmlDom()),
      course: currentCourseGroup?.id || '',
      task: currentTask?.id || '',
      demo: Boolean(hasLoadedStarterForCurrentTask),
      savedAt: Date.now(),
    }));
  } catch (error) {
    console.warn('[Blockly Lab] 無法自動暫存工作區。', error);
  }
}

function scheduleWorkDraftSave(event) {
  if (isRestoringWorkDraft || event?.isUiEvent) return;
  clearTimeout(workDraftTimer);
  workDraftTimer = setTimeout(saveWorkDraftNow, 800);
}

function clearWorkDraft() {
  clearTimeout(workDraftTimer);
  workDraftTimer = null;
  try {
    window.localStorage.removeItem(WORK_DRAFT_STORAGE_KEY);
  } catch (error) {
    console.warn('[Blockly Lab] 無法清除暫存的工作區。', error);
  }
}

async function restoreWorkDraft({ reloadCourse = true } = {}) {
  if (!workspace) return;
  let draft = null;
  try {
    draft = JSON.parse(window.localStorage.getItem(WORK_DRAFT_STORAGE_KEY) || 'null');
  } catch {
    draft = null;
  }
  if (!draft || !draft.xml) return;

  // 回到暫存時的課程與題目（網址已經指定課程時就不換）
  if (reloadCourse && draft.course) {
    courseCode.value = draft.course;
    await loadCourse();
    const task = draft.task && currentCourseGroup ? getTaskById(currentCourseGroup, draft.task) : null;
    if (task && currentTask?.id !== task.id) {
      loadTask(task, currentCourseGroup);
    }
  }

  isRestoringWorkDraft = true;
  try {
    const xmlDom = Blockly.utils.xml.textToDom(draft.xml);
    workspace.clear();
    Blockly.Xml.domToWorkspace(xmlDom, workspace);
    String(xmlDom.getAttribute('data-ydws-demo') || '').split(/\s+/).filter(Boolean).forEach(lockTaskForDemo);
    if (draft.demo && currentTask?.id === draft.task) {
      hasLoadedStarterForCurrentTask = true;
    }
  } catch (error) {
    console.warn('[Blockly Lab] 暫存的工作區無法還原。', error);
    return;
  } finally {
    isRestoringWorkDraft = false;
  }

  resetCompetitionAssessmentResult();
  updateCodePreview();
  updateTaskActionButtons();
  updateSubmitScoreVisibility();
  const time = new Date(draft.savedAt || Date.now()).toLocaleString('zh-TW', { hour12: false });
  outputArea.textContent = `已自動還原上次的程式（${time} 暫存）。\n如果要重新開始，請按「清除工作區」。`;
}

function saveWorkspaceToFile() {
  if (!workspace) return;

  const xmlDom = buildWorkspaceXmlDom();
  // 2026-11-11：這一題的畫重點一起存進檔案（老師載入就能看到畫好的題目）
  const annotations = currentTask?.id ? getAnnotations(currentTask.id) : [];
  if (annotations.length > 0) {
    const annotationElement = Blockly.utils.xml.createElement('ydws-annotations');
    annotationElement.setAttribute('task', currentTask.id);
    annotationElement.appendChild(Blockly.utils.xml.createTextNode(JSON.stringify(annotations)));
    xmlDom.appendChild(annotationElement);
  }
  const xmlText = Blockly.Xml.domToPrettyText(xmlDom);
  const blob = new Blob([xmlText], { type: 'text/xml;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const fileName = createWorkspaceFileName();

  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);

  outputArea.textContent = annotations.length > 0
    ? `已下載積木檔案：${fileName}（含這一題的 ${annotations.length} 筆畫重點）`
    : `已下載積木檔案：${fileName}`;
}

function requestLoadWorkspaceFromFile() {
  if (!workspace) return;
  blockFileInput.value = '';
  blockFileInput.click();
}

function loadWorkspaceFromFile(file) {
  if (!file || !workspace) return;

  const confirmed = window.confirm(
    '載入積木檔會取代目前工作區內容，確定要繼續嗎？'
  );

  if (!confirmed) return;

  const reader = new FileReader();

  reader.onload = () => {
    try {
      const xmlText = String(reader.result || '');
      const xmlDom = Blockly.utils.xml.textToDom(xmlText);
      // 畫重點不是積木，先從 XML 拿出來，再把積木載入工作區
      const annotationElements = [...xmlDom.childNodes]
        .filter((node) => String(node.nodeName || '').toLowerCase() === 'ydws-annotations');
      annotationElements.forEach((node) => xmlDom.removeChild(node));

      workspace.clear();
      Blockly.Xml.domToWorkspace(xmlDom, workspace);

      const markedKeys = String(xmlDom.getAttribute('data-ydws-demo') || '').split(/\s+/).filter(Boolean);
      markedKeys.forEach(lockTaskForDemo);
      const currentKey = getTaskLockKey();
      const isDemoFile = Boolean(currentKey) && (
        markedKeys.includes(currentKey) || workspaceMatchesStarter(currentTask?.starterXml)
      );
      if (isDemoFile) {
        lockTaskForDemo(currentKey);
        hasLoadedStarterForCurrentTask = true;
      }
      resetCompetitionAssessmentResult();
      updateTaskActionButtons();
      updateSubmitScoreVisibility();

      updateCodePreview();
      switchWorkspaceTab('blocks');
      outputArea.textContent = isDemoFile
        ? `已載入積木檔案：${file.name}\n提醒：這個檔案是本題的範例積木，不能上傳本題成績。`
        : `已載入積木檔案：${file.name}`;

      const annotationElement = annotationElements[0];
      if (annotationElement) {
        const annotationTask = annotationElement.getAttribute('task') || '';
        if (currentTask?.id && annotationTask === currentTask.id) {
          let items = [];
          try {
            items = JSON.parse(annotationElement.textContent || '[]');
          } catch {
            items = [];
          }
          const count = setAnnotations(currentTask.id, items);
          outputArea.textContent += `\n已載入這一題的 ${count} 筆畫重點，按「查看完整任務」就能看到。`;
        } else {
          outputArea.textContent += `\n檔案裡的畫重點屬於「${annotationTask}」，和目前的題目不同，所以沒有套用（積木已載入）。`;
        }
      }
      saveWorkDraftNow();
    } catch (error) {
      outputArea.textContent = `載入積木檔案失敗：\n${error.message}`;
    }
  };

  reader.onerror = () => {
    outputArea.textContent = '讀取檔案失敗，請重新選擇檔案。';
  };

  reader.readAsText(file, 'utf-8');
}

function loadCourseStarter(course) {
  if (!workspace || !course?.starterXml) {
    return false;
  }

  try {
    workspace.clear();

    const xmlDom = Blockly.utils.xml.textToDom(course.starterXml);
    Blockly.Xml.domToWorkspace(xmlDom, workspace);

    updateCodePreview();
    switchWorkspaceTab('blocks');

    hasLoadedStarterForCurrentTask = true;
    if (isProgrammingProblemTask(course, currentCourseGroup)) {
      lockTaskForDemo(getTaskLockKey(currentCourseGroup, course));
    }
    resetCompetitionAssessmentResult();
    updateTaskActionButtons();

    const starterMessage = course.starterMessage || `已載入 ${course.id} 起始積木。`;
    outputArea.textContent = isProgrammingProblemTask(course, currentCourseGroup)
      ? `${starterMessage}
提醒：本題已載入範例積木，之後都不能上傳本題成績。`
      : starterMessage;

    return true;
  } catch (error) {
    outputArea.textContent = `載入 ${course.id} 起始積木失敗：\n${error.message}`;
    return false;
  }
}

function renderListItems(items = []) {
  if (!Array.isArray(items)) {
    const text = String(items || '').trim();
    return text ? `<p>${escapeHtml(text)}</p>` : '';
  }

  const rows = items
    .map((item) => String(item || '').trim())
    .filter(Boolean)
    .map((item) => `<li>${escapeHtml(item)}</li>`)
    .join('');

  return rows ? `<ol>${rows}</ol>` : '';
}

function renderOptionalTaskSection(title, content) {
  const body = Array.isArray(content)
    ? renderListItems(content)
    : renderListItems(String(content || '').trim());

  if (!body) {
    return '';
  }

  return `
    <section class="modal-section student-task-section">
      <h3>${escapeHtml(title)}</h3>
      ${body}
    </section>
  `;
}

function getStudentTaskDescription(task) {
  return task.taskDescription || task.summary || task.description || '請依照任務要求完成 SmartRing 操作。';
}

function getStudentPassConditions(task) {
  return task.passConditions || task.criteria || [];
}

function getStudentHints(task) {
  return task.hints || task.keyHints || [];
}

function getStudentChallenges(task) {
  if (task.challenges) return task.challenges;
  if (task.challenge) return [task.challenge];
  return [];
}

function renderScaffoldLink(courseGroup) {
  const url = courseGroup ? scaffoldUrlForCourse(courseGroup.id) : null;
  if (!url) return '';

  return `
    <a class="scaffold-link" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">
      📘 延伸學習：這個主題的概念補充文件
    </a>
  `;
}

function renderStudentTaskContent(task, { compact = false, courseGroup = null } = {}) {
  const description = getStudentTaskDescription(task);
  const passConditions = getStudentPassConditions(task);
  const hints = getStudentHints(task);
  const challenges = getStudentChallenges(task);

  const compactSections = compact
    ? `
      ${renderOptionalTaskSection('任務說明', description)}
      ${renderOptionalTaskSection('過關條件', passConditions)}
    `
    : `
      ${renderOptionalTaskSection('任務說明', description)}
      ${renderOptionalTaskSection('過關條件', passConditions)}
      ${renderOptionalTaskSection('重點提示', hints)}
      ${renderOptionalTaskSection('延伸挑戰', challenges)}
    `;

  return `
    <article class="student-task-content">
      <h2>${escapeHtml(task.title || '未命名任務')}</h2>
      ${renderScaffoldLink(courseGroup)}
      ${compactSections}
    </article>
  `;
}

function stripPreTag(content) {
  return String(content || '')
    .replace(/^\s*<pre>/i, '')
    .replace(/<\/pre>\s*$/i, '')
    .trim();
}

function escapeHtml(content) {
  return String(content || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function normalizeNoOutputWording(content) {
  return String(content || '')
    .replace(/輸出為空白/g, '不輸出')
    .replace(/輸出空白/g, '不輸出')
    .replace(/空白輸出/g, '不輸出')
    .replace(/輸出空字串/g, '不輸出')
    .replace(/沒有輸出內容/g, '不輸出');
}

function normalizeProblemDescription(content, problemTitle = '') {
  const title = String(problemTitle || '').trim();
  const lines = String(content || '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n');

  const cleanedLines = [];
  let hasRemovedLeadingTitle = false;
  let hasRemovedHeading = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();

    if (!hasRemovedLeadingTitle && title && line === `題目：${title}`) {
      hasRemovedLeadingTitle = true;
      continue;
    }

    if (!hasRemovedHeading && /^題目說明\s*[:：]?$/.test(line)) {
      hasRemovedHeading = true;
      continue;
    }

    cleanedLines.push(rawLine);
  }

  return normalizeNoOutputWording(cleanedLines.join('\n')).trim();
}

function getStatementText(task, key) {
  const statement = task?.statement;

  if (statement && typeof statement === 'object' && !Array.isArray(statement)) {
    return String(statement[key] || '').trim();
  }

  if (key === 'description' && typeof statement === 'string') {
    return statement.trim();
  }

  return '';
}

function getProblemDescription(task) {
  const problemTitle = task?.problemTitle || task?.title || '';
  const description =
    getStatementText(task, 'description') ||
    task?.problemStatement ||
    task?.description ||
    '尚未建立題目內容。';

  return normalizeProblemDescription(description, problemTitle);
}

function getProblemInputDescription(task) {
  const inputDescription =
    getStatementText(task, 'input') ||
    task?.inputDescription ||
    task?.input ||
    '';

  return normalizeNoOutputWording(inputDescription).trim();
}

function getProblemOutputDescription(task) {
  const outputDescription =
    getStatementText(task, 'output') ||
    task?.outputDescription ||
    task?.output ||
    '';

  return normalizeNoOutputWording(outputDescription).trim();
}

function renderProblemTextSection(title, content) {
  const text = String(content || '').trim();
  if (!text) return '';

  return `
    <section class="problem-section modal-section">
      <h3>${title}</h3>
      <p>${escapeHtml(text)}</p>
    </section>
  `;
}

function renderProblemExampleTable(examples = []) {
  if (!Array.isArray(examples) || examples.length === 0) return '';

  const renderMultilineHtml = (value) =>
    escapeHtml(stripPreTag(value || '')).replace(/\n/g, '<br>');

  const rows = examples
    .map((example) => {
      const input = example.input || '無輸入';
      const output = example.output ?? '';
      const explanation = normalizeNoOutputWording(example.explanation || '');

      return `
        <tr>
          <td><pre class="problem-table-pre">${escapeHtml(stripPreTag(input))}</pre></td>
          <td><pre class="problem-table-pre">${escapeHtml(stripPreTag(output))}</pre></td>
          <td class="problem-example-explanation">${renderMultilineHtml(explanation)}</td>
        </tr>
      `;
    })
    .join('');

  return `
    <section class="problem-section modal-section problem-example-section">
      <h3>範例格式</h3>
      <div class="problem-example-table-wrap">
        <table class="problem-example-table">
          <thead>
            <tr>
              <th>使用者輸入</th>
              <th>輸出</th>
              <th>範例說明</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    </section>
  `;
}

function getProblemExamples(task) {
  if (Array.isArray(task.examples) && task.examples.length > 0) {
    return task.examples;
  }

  const sampleInput = task.sampleInput || '';
  const sampleOutput = task.sampleOutput || '';

  if (!sampleInput && !sampleOutput) return [];

  return [
    {
      input: sampleInput || '無輸入',
      output: sampleOutput,
      explanation: normalizeNoOutputWording(task.problemNote || task.description || '請比對使用者輸入與輸出結果。'),
    },
  ];
}

function renderProblemTaskContent(task, courseGroup = null) {
  const problemTitle = task.problemTitle || task.title || '未命名題目';
  const statement = getProblemDescription(task);
  const inputDescription = getProblemInputDescription(task);
  const outputDescription = getProblemOutputDescription(task);
  const examples = getProblemExamples(task);

  return `
    <article class="problem-task-content">
      <h2 class="problem-title">${escapeHtml(problemTitle)}</h2>
      ${renderScaffoldLink(courseGroup)}
      ${renderProblemTextSection('題目說明', statement)}
      ${renderProblemTextSection('輸入說明', inputDescription)}
      ${renderProblemTextSection('輸出說明', outputDescription)}
      ${renderProblemExampleTable(examples)}
    </article>
  `;
}

function updateSmartRingPanelCollapsed() {
  const panel = document.querySelector('.smartring-panel');
  panel?.classList.toggle('collapsed', isSmartRingPanelCollapsed);
  sidePanel?.classList.toggle('smart-ring-collapsed', isSmartRingPanelCollapsed);

  if (smartRingInfo) {
    smartRingInfo.hidden = isSmartRingPanelCollapsed;
  }

  if (btnToggleSmartRingPanel) {
    btnToggleSmartRingPanel.setAttribute('aria-expanded', String(!isSmartRingPanelCollapsed));
    const toggleText = btnToggleSmartRingPanel.querySelector('.panel-toggle-text');
    if (toggleText) {
      toggleText.textContent = isSmartRingPanelCollapsed ? '展開 ▼' : '收合 ▲';
    }
  }
}

function toggleSmartRingPanel() {
  isSmartRingPanelCollapsed = !isSmartRingPanelCollapsed;
  updateSmartRingPanelCollapsed();
}


function setSmartRingPanelCollapsed(collapsed) {
  isSmartRingPanelCollapsed = Boolean(collapsed);
  updateSmartRingPanelCollapsed();
}

function applyCourseTypePanelPreference(courseGroup) {
  const type = getCourseType(courseGroup);

  if (type === 'smartring') {
    setSmartRingPanelCollapsed(false);
    return;
  }

  if (type === 'programming') {
    setSmartRingPanelCollapsed(true);
  }
}


function updateTaskPanelCollapsed() {
  taskPanel?.classList.toggle('collapsed', isTaskPanelCollapsed);
  sidePanel?.classList.toggle('task-panel-collapsed', isTaskPanelCollapsed);

  if (taskInfo) {
    taskInfo.hidden = isTaskPanelCollapsed;
  }

  if (btnToggleTaskPanel) {
    btnToggleTaskPanel.setAttribute('aria-expanded', String(!isTaskPanelCollapsed));
    const toggleText = btnToggleTaskPanel.querySelector('.panel-toggle-text');
    if (toggleText) {
      toggleText.textContent = isTaskPanelCollapsed ? '展開 ▼' : '收合 ▲';
    }
  }
}

function toggleTaskPanel() {
  isTaskPanelCollapsed = !isTaskPanelCollapsed;
  updateTaskPanelCollapsed();
}

function updateResultPanelCollapsed() {
  resultPanel?.classList.toggle('collapsed', isResultPanelCollapsed);
  sidePanel?.classList.toggle('result-panel-collapsed', isResultPanelCollapsed);

  if (outputArea) {
    outputArea.hidden = isResultPanelCollapsed;
  }

  if (btnToggleResultPanel) {
    btnToggleResultPanel.setAttribute('aria-expanded', String(!isResultPanelCollapsed));
    const toggleText = btnToggleResultPanel.querySelector('.panel-toggle-text');
    if (toggleText) {
      toggleText.textContent = isResultPanelCollapsed ? '展開 ▼' : '收合 ▲';
    }
  }
}

function toggleResultPanel() {
  isResultPanelCollapsed = !isResultPanelCollapsed;
  updateResultPanelCollapsed();
}


function updateModeStatus({ announce = false } = {}) {
  updateCourseModeDisplay();
  resetCompetitionAssessmentResult();

  if (!announce) return;

  if (isProgrammingProblemTask(currentTask, currentCourseGroup)) {
    writeOutput(`已載入${getModeText()}題庫：請按「系統評分」，產生評分結果後可上傳成績。`);
  } else {
    writeOutput('已載入 SmartRing 課程：請使用「執行程式」觀察硬體互動結果，此類課程不進行成績上傳。');
  }
}

function renderProblemTaskModal(task, courseGroup = null) {
  taskModalTitle.textContent = task.problemTitle || task.title || '競賽題目';
  taskModalBody.innerHTML = renderProblemTaskContent(task, courseGroup);
}

function renderLearningTaskModal(task, courseGroup) {
  taskModalTitle.textContent = `${task.id}｜${task.title}`;
  taskModalBody.innerHTML = `
    ${renderStudentTaskContent(task, { courseGroup })}
  `;
}

function renderPublicCourseCodes() {
  sidePanel?.classList.remove('programming-problem');

  if (taskPanelHeading) {
    taskPanelHeading.textContent = '課程代碼';
  }

  taskInfo.innerHTML = `
    <h2>課程代碼</h2>
    ${getPublicCourseGroupListHtml()}
  `;

  taskModalTitle.textContent = '課程代碼';
  taskModalBody.innerHTML = taskInfo.innerHTML;
}

function renderTaskInfo(task, courseGroup) {
  const isProblemTask = isProgrammingProblemTask(task, courseGroup);

  sidePanel?.classList.toggle('programming-problem', isProblemTask);

  if (taskPanelHeading) {
    taskPanelHeading.textContent = isProblemTask ? '競賽題目' : '課程任務摘要';
  }

  if (isProblemTask) {
    taskInfo.innerHTML = `
      <div class="problem-task-fixed-panel">
        ${renderProblemTaskContent(task, courseGroup)}
      </div>
    `;
    renderProblemTaskModal(task, courseGroup);
    attachTaskAnnotators(task);
    return;
  }

  taskInfo.innerHTML = `
    ${renderStudentTaskContent(task, { compact: true, courseGroup })}
    <p class="summary-note">需要提示或延伸挑戰時，請按右上角「查看完整任務」。</p>
  `;

  renderLearningTaskModal(task, courseGroup);
  attachTaskAnnotators(task);
}

// 2026-11-09：讀題畫重點只開在「查看完整任務」視窗（比側欄寬，畫記不容易因換行跑掉）。
function attachTaskAnnotators(task) {
  attachAnnotator(taskModalBody, task.id);
}

function getTaskSelectorLabel(task, courseGroup) {
  const prefix = `${courseGroup.id}-`;
  const shortTaskId = String(task.id || '').startsWith(prefix)
    ? String(task.id).slice(prefix.length)
    : String(task.id || '');

  return shortTaskId ? `${shortTaskId}｜${task.title}` : task.title;
}

function renderTaskSelector(courseGroup, selectedTaskId) {
  taskSelector.innerHTML = courseGroup.tasks
    .map((task) => {
      const selected = task.id === selectedTaskId ? ' selected' : '';
      return `<option value="${task.id}"${selected}>${escapeHtml(getTaskSelectorLabel(task, courseGroup))}</option>`;
    })
    .join('');

  taskSelector.disabled = false;
}

function resetTaskSelector() {
  taskSelector.innerHTML = '<option value="">請先載入課程組</option>';
  taskSelector.disabled = true;
}

function loadTask(task, courseGroup, { shouldLoadStarter = false } = {}) {
  if (!task || !courseGroup) return;

  // 安全性修正（2026-09-05）：這裡以前會無條件把hasLoadedStarterForCurrentTask重設為false，
  // 但單純切換子任務並不會清空/重灌工作區積木（見下方shouldLoadStarter分支與其後的說明文字
  // 「工作區積木未變更」）——若旗標在這裡被重置，學生可以載入範例→切到別題→切回來，畫布仍是
  // 範例答案，但旗標已顯示「未載入範例」，就能繞過submitScore()裡的擋上傳成績檢查。旗標只能
  // 在畫布內容真的被替換/清空的地方改（loadCourseStarter成功載入範例時設true、clearWorkspace
  // 清空工作區時設false），不能跟著「目前選哪一題」連動。
  resetCompetitionAssessmentResult();
  currentTask = task;
  renderTaskSelector(courseGroup, task.id);
  renderTaskInfo(task, courseGroup);
  updateTaskActionButtons();

  if (shouldLoadStarter) {
    const hasStarter = loadCourseStarter(task);

    if (!hasStarter) {
      outputArea.textContent = `已載入子任務：${task.id}｜${task.title}`;
    }
    return;
  }

  outputArea.textContent = `已載入子任務：${task.id}｜${task.title}。工作區積木未變更${isCompetitionMode() ? '。' : '，如需範例請按「載入範例」。'}`;
}

// 教師在BlocklyYdws教師後台把課程鎖成測驗的設定（workers/starter-editor的保留鍵__course）。
// blockly-lab只讀這一項，不套用逐題的範例覆寫；Worker連不到時當作沒有鎖定，不擋課程載入。
const STARTER_EDITOR_WORKER_URL = 'https://blocklyydws-starter-editor.tnjboxing.workers.dev';

async function fetchContestLock(code) {
  try {
    const resp = await fetch(
      `${STARTER_EDITOR_WORKER_URL}/overrides?courseCode=${encodeURIComponent(normalizeCourseCode(code))}`
    );
    if (!resp.ok) return false;
    const data = await resp.json();
    return Boolean(data?.overrides?.__course?.contestLock);
  } catch {
    return false;
  }
}

async function loadCourse() {
  const profile = getStudentProfile();
  const code = profile.courseCode;

  if (!code) {
    outputArea.textContent = '請先輸入課程組代碼，例如 SRB00、SRA00、SRF00、SRC00、JSB00、JSA00、CPB00。';
    courseCode.focus();
    return;
  }

  // 外部題目代碼（見 src/lib/remote-course.js）改向 Worker 要題目，其餘照舊查已上架課程
  const baseCourseGroup = isRemoteCourseCode(code) ? await getRemoteCourseGroup(code) : getCourseGroup(code);
  const courseGroup = baseCourseGroup
    ? { ...baseCourseGroup, contestLock: await fetchContestLock(code) }
    : null;

  if (!courseGroup) {
    currentCourseGroup = null;
    currentTask = null;
    hasLoadedStarterForCurrentTask = false;
    currentCourseMode = 'learning';
    courseModeLockReason = '';
    updateModeStatus();
    resetCompetitionAssessmentResult();
    resetTaskSelector();
    updateTaskActionButtons();
    sidePanel?.classList.remove('programming-problem');

    if (taskPanelHeading) {
      taskPanelHeading.textContent = '課程任務摘要';
    }

    // 外部題目代碼格式正確、但網路或伺服器出問題時，不說「找不到」，請學生稍後再試
    if (getRemoteCourseError(code) === 'unavailable') {
      taskInfo.innerHTML = `
        <h2>題目暫時無法載入：${code}</h2>
        <p>可能是網路連線不穩，請稍後再按一次「載入課程」。</p>
      `;
      taskModalTitle.textContent = '題目暫時無法載入';
      taskModalBody.innerHTML = `
        <p>課程代碼 ${code} 的題目暫時無法載入。</p>
        <p>可能是網路連線不穩，請稍後再按一次「載入課程」。</p>
      `;
      outputArea.textContent = `題目暫時無法載入：${code}，請稍後再試。`;
      return;
    }

    taskInfo.innerHTML = `
      <h2>找不到課程組：${code}</h2>
      <p>請確認課程代碼是否輸入正確，或先使用以下公開基礎課程。</p>
      ${getPublicCourseGroupListHtml()}
    `;

    taskModalTitle.textContent = '找不到課程組';
    taskModalBody.innerHTML = `
      <p>找不到課程組代碼：${code}</p>
      <p>請先確認課程代碼，或測試以下公開基礎課程：</p>
      ${getPublicCourseGroupListHtml()}
    `;

    outputArea.textContent = `找不到課程組代碼：${code}`;
    return;
  }

  currentCourseGroup = courseGroup;
  applyCourseModeRule(courseGroup);
  applyCourseTypePanelPreference(courseGroup);
  updateModeStatus({ announce: true });

  const defaultTask = getDefaultTask(courseGroup);

  if (!defaultTask) {
    currentTask = null;
    hasLoadedStarterForCurrentTask = false;
    resetCompetitionAssessmentResult();
    resetTaskSelector();
    updateTaskActionButtons();
    sidePanel?.classList.remove('programming-problem');

    if (taskPanelHeading) {
      taskPanelHeading.textContent = '課程任務摘要';
    }

    outputArea.textContent = `課程組 ${courseGroup.id} 尚未建立子任務。`;
    return;
  }

  loadTask(defaultTask, courseGroup);
}

function changeTask() {
  if (!currentCourseGroup) return;

  const task = getTaskById(currentCourseGroup, taskSelector.value);

  if (!task) {
    outputArea.textContent = `找不到子任務：${taskSelector.value}`;
    return;
  }

  loadTask(task, currentCourseGroup);
}


// 官方參考平台（demo.csie.ntnu.edu.tw）對多筆輸出值的判定，不管學生是分開多次輸出
// （換行分隔）還是串成一次輸出（空白分隔），只要token內容與順序一致就算對——換行跟
// 空白視為等價的分隔字元，因此改用「以任意空白斷詞」比對，而非要求逐行完全一致。
function normalizeOutputForCompare(output = '') {
  return String(output ?? '')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .join(' ');
}


function trimTrailingEmptyLines(lines = []) {
  const output = [...lines];
  while (output.length > 0 && String(output[output.length - 1]).trim() === '') {
    output.pop();
  }
  return output;
}

function sanitizeAssessmentInput(input = '') {
  const normalized = String(input ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = normalized.split('\n');
  const cleanedLines = [];

  for (const rawLine of lines) {
    const line = String(rawLine ?? '');
    const trimmed = line.trim();

    if (/^(預期答案|參考答案|正確答案|答案|分數)\s*[:：]/.test(trimmed)) {
      break;
    }

    const inputLabelMatch = trimmed.match(/^第[一二三四五六七八九十0-9]+個輸入\s*[:：]\s*(.*)$/);
    if (inputLabelMatch) {
      const inlineValue = inputLabelMatch[1].trim();
      if (inlineValue) {
        cleanedLines.push(inlineValue);
      }
      continue;
    }

    cleanedLines.push(line);
  }

  return trimTrailingEmptyLines(cleanedLines).join('\n').trim();
}

function sanitizeAssessmentExpectedOutput(output = '') {
  const normalized = String(output ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = normalized.split('\n');
  const cleanedLines = [];

  for (const rawLine of lines) {
    const line = String(rawLine ?? '');
    const trimmed = line.trim();

    const answerMatch = trimmed.match(/^(預期答案|參考答案|正確答案|答案)\s*[:：]\s*(.*)$/);
    if (answerMatch) {
      const inlineValue = answerMatch[2].trim();
      if (inlineValue) {
        cleanedLines.push(inlineValue);
      }
      continue;
    }

    if (/^分數\s*[:：]/.test(trimmed)) {
      break;
    }

    cleanedLines.push(line);
  }

  return trimTrailingEmptyLines(cleanedLines).join('\n').trim();
}

function sanitizeAssessmentTestCase(testCase = {}, index = 0, task = currentTask) {
  const rawInput = testCase.input ?? '';
  const rawExpectedOutput = testCase.expectedOutput ?? testCase.output ?? '';
  const input = sanitizeAssessmentInput(rawInput);
  const expectedOutput = sanitizeAssessmentExpectedOutput(rawExpectedOutput);

  if (input !== String(rawInput ?? '') || expectedOutput !== String(rawExpectedOutput ?? '')) {
    console.warn(
      `[Blockly Lab] 測資已自動清理：${task?.id || 'unknown-task'} #${index + 1}。建議使用新版題庫轉換器重新產生課程 JS。`
    );
  }

  return {
    id: testCase.id || `case-${index + 1}`,
    input,
    expectedOutput,
  };
}

function getTaskTestCases(task = currentTask) {
  if (!Array.isArray(task?.testCases)) return [];

  return task.testCases.map((testCase, index) => sanitizeAssessmentTestCase(testCase, index, task));
}

function formatMultilineForOutput(value, emptyText = '') {
  const text = String(value ?? '');
  return text.length > 0 ? text : emptyText;
}

function getAssessmentScore(passedCount = 0, totalCount = 0) {
  if (!totalCount) return 0;
  return Math.round((passedCount / totalCount) * 100);
}

function renderAssessmentCellPre(value, emptyText = '無') {
  return `<pre class="assessment-pre">${escapeHtml(formatMultilineForOutput(value, emptyText))}</pre>`;
}

function renderAssessmentResultHtml(assessment) {
  const total = Number(assessment?.total || 0);
  const requiresGreenFlag = Boolean(assessment?.requiresGreenFlag);
  const actualOutputLabel = requiresGreenFlag ? '實際說出內容' : '實際輸出';
  const isContestMode = normalizeCourseMode(assessment?.mode || currentCourseMode) === 'contest';

  const rows = (assessment?.cases || [])
    .map((item, index) => {
      const caseStatusClass = item.passed ? 'passed' : 'failed';
      const caseStatusText = item.passed ? '通過' : '未通過';

      if (isContestMode) {
        return `
          <tr class="assessment-row ${caseStatusClass}">
            <td class="assessment-case-number">${index + 1}</td>
            <td><span class="assessment-badge ${caseStatusClass}">${caseStatusText}</span></td>
          </tr>
        `;
      }

      const errorCell = item.errorMessage
        ? `<div class="assessment-error">${escapeHtml(item.errorMessage)}</div>`
        : '';

      return `
        <tr class="assessment-row ${caseStatusClass}">
          <td class="assessment-case-number">${index + 1}</td>
          <td><span class="assessment-badge ${caseStatusClass}">${caseStatusText}</span></td>
          <td>${renderAssessmentCellPre(item.input)}</td>
          <td>${renderAssessmentCellPre(item.expectedOutput)}</td>
          <td>${renderAssessmentCellPre(item.actualOutput)}${errorCell}</td>
        </tr>
      `;
    })
    .join('');

  const tableHeaderHtml = isContestMode
    ? `
            <tr>
              <th>案例</th>
              <th>結果</th>
            </tr>
    `
    : `
            <tr>
              <th>案例</th>
              <th>結果</th>
              <th>使用者輸入</th>
              <th>預期輸出</th>
              <th>${actualOutputLabel}</th>
            </tr>
    `;

  const contestNote = isContestMode
    ? '<p class="assessment-note">競賽模式僅顯示每筆測資是否通過，不顯示輸入、預期輸出與實際輸出。</p>'
    : '';

  const greenFlagNote = requiresGreenFlag && !isContestMode
    ? '<p class="assessment-note">這個課程比照官方競賽平台規範：系統評分只比對「說出」積木的內容，「輸出至訊息視窗」積木只是顯示訊息，不會列入評分。</p>'
    : '';

  const tableHtml = total > 0
    ? `
      ${contestNote}
      ${greenFlagNote}
      <div class="assessment-table-wrap">
        <table class="assessment-table">
          <thead>${tableHeaderHtml}</thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    `
    : '<p class="assessment-note">此題尚未建立 testCases，無法進行系統評分。</p>';

  return `
    <article class="assessment-report">
      <h2>系統評分結果</h2>
      ${tableHtml}
    </article>
  `;
}

function showAssessmentResult(assessment) {
  outputArea.innerHTML = renderAssessmentResultHtml(assessment);
}

async function runProgrammingTestCases() {
  const testCases = getTaskTestCases(currentTask);

  if (testCases.length === 0) {
    await runUserCode();
    writeOutput('');
    writeOutput('此題尚未建立 testCases，無法進行系統評分。請改用「執行程式」自行試跑。');
    return {
      total: 0,
      passed: 0,
      score: 0,
      allPassed: false,
      cases: [],
    };
  }

  clearOutput();
  writeOutput(`正在進行 ${currentTask.id}｜${currentTask.title} 的系統評分...`);

  // 學生程式碼一律在瀏覽器本機執行（Blockly產生的JS本來就只能跑在瀏覽器裡）。
  // 這裡只是先跑出每筆測資的實際輸出，比對正確答案的方式依課程模式而不同。
  const runs = [];
  // requiresGreenFlag課程比照官方平台規範，評分只認「說出」積木的內容，
  // 「輸出至訊息視窗」積木純粹是給學生看的顯示訊息，不計入比對（見executeGeneratedCode）。
  const useSayOutputOnly = Boolean(currentTask?.requiresGreenFlag);

  for (const testCase of testCases) {
    const result = await executeGeneratedCode({
      inputText: testCase.input,
      writeToOutput: false,
    });

    const actualOutput = useSayOutputOnly ? (result.sayOutput ?? '') : result.output;
    runs.push({ testCase, result, actualOutput });
  }

  // 2026-09-21：評分比對一律走本機（不分mode是'learning'還是'contest'），不再打
  // score-grader Worker——mode:'contest'課程原本設計成比對要送去Worker（本機JS故意不含
  // expectedOutput，防止洩題），但Worker私密的answerKeys.json產生腳本讀錯資料夾，導致
  // 「正確答案」全部變成空字串，系統評分永遠判定失敗，不管學生寫得多正確都一樣。
  // testCases現在已經補回YDWS-CodingBank正本的真正expectedOutput/output，本機自己就能
  // 比對，不用再依賴容易忘記重新產生/部署的Worker私密資料。mode欄位還是保留
  // 'contest'/'learning'的區分，但只用來控制showAssessmentResult()結果顯示要不要隱藏
  // 細節（見該函式的isContestMode），不再影響「比對去哪裡做」這件事。
  const results = runs.map(({ testCase, result, actualOutput }) => {
    const expectedOutput = testCase.expectedOutput;
    const passed =
      result.ok &&
      normalizeOutputForCompare(actualOutput) === normalizeOutputForCompare(expectedOutput);

    return {
      ...testCase,
      actualOutput,
      passed,
      errorMessage: result.error ? result.error.message : '',
    };
  });

  const passedCount = results.filter((item) => item.passed).length;
  const totalCount = results.length;

  const assessment = {
    courseId: currentCourseGroup.id,
    courseTitle: currentCourseGroup.title,
    taskId: currentTask.id,
    taskTitle: currentTask.problemTitle || currentTask.title,
    mode: normalizeCourseMode(currentCourseMode),
    modeText: getModeText(),
    requiresGreenFlag: useSayOutputOnly,
    total: totalCount,
    passed: passedCount,
    score: getAssessmentScore(passedCount, totalCount),
    allPassed: totalCount > 0 && passedCount === totalCount,
    cases: results,
    assessedAt: new Date().toISOString(),
  };

  showAssessmentResult(assessment);
  return assessment;
}

async function testTask() {
  if (!currentTask) {
    outputArea.textContent = '請先輸入課程組代碼並按下「載入課程」。';
    return;
  }

  if (isProgrammingProblemTask()) {
    const assessment = await runProgrammingTestCases();
    lastAssessmentResult = assessment;

    hasProgrammingAssessmentResult = assessment.total > 0;

    updateSubmitScoreVisibility();
    return;
  }

  outputArea.textContent = 'SmartRing 課程不進行系統評分，請使用「執行程式」觀察硬體互動結果。';
  hasProgrammingAssessmentResult = false;
  lastAssessmentResult = null;
  updateSubmitScoreVisibility();
}

// 2026-08-09比照BlocklyYdws移植：改成送原始測資給Worker重新計算分數，不信任前端算出來的
// 數字；profile/localPreview分開放，跟main.js其餘讀取路徑（renderScoreUploadResult）對應。
function buildScoreSubmissionPayload(profile) {
  return {
    courseId: currentCourseGroup?.id || '',
    courseTitle: currentCourseGroup?.title || '',
    taskId: currentTask?.id || '',
    taskTitle: currentTask?.problemTitle || currentTask?.title || '',
    mode: normalizeCourseMode(currentCourseMode),
    profile: {
      className: profile.className,
      seatNumber: profile.seatNumber,
      studentName: profile.name,
      studentKey: getStudentKey(profile),
    },
    // 送給Worker重新驗證用的原始資料：每筆測資的實際輸出，不含分數/通過與否——
    // 那些一律由Worker用自己的答案重新算，不信任前端算出來的數字。
    cases: (lastAssessmentResult?.cases || []).map((item) => ({
      caseId: item.id,
      actualOutput: item.actualOutput,
    })),
    // 僅供送出前的本機預覽顯示，不是實際寫入Sheet的依據。
    localPreview: {
      score: lastAssessmentResult?.score ?? 0,
      passed: lastAssessmentResult?.passed ?? 0,
      total: lastAssessmentResult?.total ?? 0,
      allPassed: Boolean(lastAssessmentResult?.allPassed),
    },
  };
}

function isScoreUploadConfigured() {
  const url = String(SCORE_GRADER_WORKER_URL || '').trim();
  return Boolean(url && !url.includes('請貼上') && !url.includes('YOUR_'));
}

async function uploadScorePayload(payload) {
  const url = String(SCORE_GRADER_WORKER_URL || '').trim();

  if (!isScoreUploadConfigured()) {
    throw new Error('尚未設定成績評分後端網址。請先部署 workers/score-grader，並將 Worker 網址填入 src/main.js 的 SCORE_GRADER_WORKER_URL。');
  }

  const resp = await fetch(`${url}/submit-score`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

  const body = await resp.json().catch(() => ({}));

  if (!resp.ok || !body.ok) {
    throw new Error(body.error || `成績上傳失敗（狀態碼 ${resp.status}）`);
  }

  return {
    ok: true,
    result: body,
    message: `伺服器已確認分數 ${body.score} 分（${body.passed}/${body.total}），已寫入 Google Sheet。`,
  };
}

function renderScoreUploadResult(payload, { status = 'preview', message = '' } = {}) {
  const statusTitle = {
    preview: '成績上傳資料預覽',
    sending: '成績上傳中',
    success: '成績上傳請求已送出',
    error: '成績上傳失敗',
  }[status] || '成績上傳資料';

  const statusClass = status === 'success' ? 'passed' : status === 'error' ? 'failed' : '';
  const preview = payload.localPreview || {};
  const rows = [
    ['班級', payload.profile?.className],
    ['座號', payload.profile?.seatNumber],
    ['姓名', payload.profile?.studentName],
    ['學生識別', payload.profile?.studentKey],
    ['課程組', `${payload.courseId}｜${payload.courseTitle}`],
    ['子任務', `${payload.taskId}｜${payload.taskTitle}`],
    ['本機預覽分數', `${preview.score}`],
    ['本機測資', `${preview.passed} / ${preview.total}`],
    ['通過狀態', preview.allPassed ? '全部通過' : '尚未全部通過'],
  ]
    .map(([label, value]) => `
      <tr>
        <th>${escapeHtml(label)}</th>
        <td>${escapeHtml(value)}</td>
      </tr>
    `)
    .join('');

  const noteHtml = message
    ? `<p class="assessment-note ${statusClass}">${escapeHtml(message)}</p>`
    : '';

  return `
    <article class="score-upload-preview">
      <h2>${statusTitle}</h2>
      ${noteHtml}
      <table class="score-upload-table">
        <tbody>${rows}</tbody>
      </table>
    </article>
  `;
}

async function submitScore() {
  if (!SCORE_SUBMISSION_ENABLED) return;

  const profile = getStudentProfile();

  if (!isProgrammingProblemTask(currentTask, currentCourseGroup)) {
    outputArea.textContent = '目前課程不是程式解題任務，不支援成績上傳。';
    return;
  }

  const profileStatus = getStudentProfileCompleteness(profile);

  if (!profileStatus.ok) {
    markStudentProfileFields(profileStatus.missingFields);
    outputArea.textContent =
      `上傳成績前，請先填寫：${profileStatus.missingFields.join('、')}。`;
    updateSubmitScoreVisibility();
    return;
  }

  saveStudentProfileToStorage();
  markStudentProfileFields([]);

  if (!currentTask) {
    outputArea.textContent = '請先載入課程組與子任務後再上傳成績。';
    return;
  }

  if (!hasProgrammingAssessmentResult || !lastAssessmentResult || lastAssessmentResult.total <= 0) {
    outputArea.textContent = '請先按「系統評分」並產生有效評分結果後，再上傳成績。';
    updateSubmitScoreVisibility();
    return;
  }

  if (isCurrentTaskDemoLocked()) {
    outputArea.textContent = '本題已載入過範例積木，不能上傳成績。';
    updateSubmitScoreVisibility();
    return;
  }

  const payload = buildScoreSubmissionPayload(profile);

  btnSubmitScore.disabled = true;
  outputArea.innerHTML = renderScoreUploadResult(payload, {
    status: 'sending',
    message: '正在送出成績資料，請稍候。',
  });

  try {
    const result = await uploadScorePayload(payload);
    outputArea.innerHTML = renderScoreUploadResult(payload, {
      status: 'success',
      message: result.message,
    });
  } catch (error) {
    outputArea.innerHTML = renderScoreUploadResult(payload, {
      status: 'error',
      message: error.message || '成績上傳時發生未知錯誤。',
    });
  } finally {
    updateSubmitScoreVisibility();
  }
}


function getCourseHealthText(inspection) {
  const messages = inspection?.messages || [];
  return messages.length > 0 ? messages.join('；') : '課程格式檢查正常。';
}

function renderCourseManager() {
  const courses = getAllCourseGroups();

  if (!courses.length) {
    courseManagerBody.innerHTML = '<p>目前沒有可載入的課程。</p>';
    return;
  }

  const rows = courses
    .map((course) => {
      const inspection = inspectCourseGroup(course);
      const taskCount = Array.isArray(course.tasks) ? course.tasks.length : 0;
      const modeText = getModeText(course.mode);
      const typeText = getCourseTypeLabel(course.type);
      const healthText = getCourseHealthText(inspection);

      return `
        <tr>
          <td><code>${escapeHtml(course.id)}</code></td>
          <td>${escapeHtml(course.title || course.id)}</td>
          <td>${escapeHtml(typeText)}</td>
          <td>${escapeHtml(modeText)}</td>
          <td>${taskCount}</td>
          <td>
            <span class="course-health-badge ${escapeHtml(inspection.status)}">${escapeHtml(inspection.label)}</span>
            <small>${escapeHtml(healthText)}</small>
          </td>
          <td>
            <button type="button" class="small-button btn-copy-course-code" data-course-code="${escapeHtml(course.id)}">複製代碼</button>
          </td>
        </tr>
      `;
    })
    .join('');

  courseManagerBody.innerHTML = `
    <p class="manager-note">此清單顯示目前平台可載入的所有課程 JS。學生首頁公開課程清單仍維持固定，不會自動公開所有題庫。</p>
    <div class="course-manager-table-wrap">
      <table class="course-manager-table">
        <thead>
          <tr>
            <th>課程代碼</th>
            <th>課程名稱</th>
            <th>類型</th>
            <th>模式</th>
            <th>題數</th>
            <th>檢查狀態</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
  `;
}

function openCourseManager() {
  renderCourseManager();
  courseManagerModal.classList.add('active');
  courseManagerModal.setAttribute('aria-hidden', 'false');
}

function closeCourseManager() {
  courseManagerModal.classList.remove('active');
  courseManagerModal.setAttribute('aria-hidden', 'true');
}

async function copyCourseCodeFromManager(code) {
  const courseCodeText = String(code || '').trim();
  if (!courseCodeText) return;

  try {
    await navigator.clipboard.writeText(courseCodeText);
    outputArea.textContent = `已複製課程代碼：${courseCodeText}`;
  } catch (error) {
    outputArea.textContent = `無法自動複製課程代碼，請手動複製：${courseCodeText}`;
  }
}


function openTaskModal() {
  taskModal.classList.add('active');
  taskModal.setAttribute('aria-hidden', 'false');
}

function closeTaskModal() {
  taskModal.classList.remove('active');
  taskModal.setAttribute('aria-hidden', 'true');
}

function updateSmartRingControlButtons(isConnected = smartRingRuntime.isConnected()) {
  const simulatorOpen = isSimulatorOpen();
  const canSendLedCommand = isConnected || simulatorOpen;

  if (btnConnectSmartRing) {
    btnConnectSmartRing.textContent = isConnected ? '斷線' : '連線';
    btnConnectSmartRing.title = isConnected ? '斷開 SmartRing 實體硬體連線' : '連線 SmartRing 實體硬體';
    btnConnectSmartRing.disabled = false;
  }

  if (btnDisconnectSmartRing) {
    btnDisconnectSmartRing.hidden = true;
    btnDisconnectSmartRing.disabled = true;
  }

  if (btnToggleSimulator) {
    btnToggleSimulator.textContent = simulatorOpen ? '關閉模擬' : '開啟模擬';
    btnToggleSimulator.title = simulatorOpen ? '關閉 SmartRing 模擬器' : '開啟 SmartRing 模擬器';
  }

  btnTestLedRed.disabled = !canSendLedCommand;
  btnTestLedClear.disabled = !canSendLedCommand;
}

function setSmartRingConnectedUi(isConnected, message) {
  const text = message || (isConnected ? 'SmartRing 已連線' : 'SmartRing 尚未連線');

  smartRingStatus.textContent = text;
  serialStatusValue.textContent = isConnected ? '已連線' : '尚未連線';

  smartRingStatus.classList.toggle('connected', isConnected);
  serialStatusValue.classList.toggle('connected', isConnected);

  updateSmartRingControlButtons(isConnected);
}

async function connectSmartRing() {
  if (!smartRingRuntime.isSupported()) {
    outputArea.textContent =
      '此瀏覽器不支援 WebSerial。請使用 Chrome 或 Edge，並確認網頁在 localhost 或 HTTPS 環境執行。';
    return;
  }

  try {
    outputArea.textContent = '正在開啟 SmartRing 序列埠選擇視窗...';
    await smartRingRuntime.connect();
  } catch (error) {
    outputArea.textContent = `SmartRing 連線失敗：\n${error.message}`;
    setSmartRingConnectedUi(false, 'SmartRing：連線失敗');
  }
}

async function disconnectSmartRing() {
  try {
    await smartRingRuntime.disconnect();
    buttonStateValue.textContent = '尚無資料';
    rawStateValue.textContent = '尚未收到 ESP8266 資料。';
    lastCommandValue.textContent = '尚未送出 LED 指令。';
    outputArea.textContent = 'SmartRing 已斷開連線。';
  } catch (error) {
    outputArea.textContent = `SmartRing 斷線時發生錯誤：\n${error.message}`;
  }
}

async function toggleSmartRingConnection() {
  if (smartRingRuntime.isConnected()) {
    await disconnectSmartRing();
    return;
  }

  await connectSmartRing();
}

async function testLedRed() {
  try {
    await smartRingRuntime.setLedColor(1, 'red');
    renderLastCommand(smartRingRuntime.getLastCommand());
    outputArea.textContent = '已送出測試指令：設定第 1 顆 LED 為紅色。';
  } catch (error) {
    outputArea.textContent = `送出 LED 測試指令失敗：\n${error.message}`;
  }
}

function renderLastCommand(payload) {
  if (!lastCommandValue) return;

  if (!payload) {
    lastCommandValue.textContent = '尚未送出 LED 指令。';
    return;
  }

  lastCommandValue.textContent = JSON.stringify(payload);
}

async function testLedClear() {
  try {
    await smartRingRuntime.clearLeds();
    renderLastCommand(smartRingRuntime.getLastCommand());
    outputArea.textContent = '已送出測試指令：清除所有 LED。';
  } catch (error) {
    outputArea.textContent = `送出清除 LED 指令失敗：\n${error.message}`;
  }
}

function bindSmartRingRuntimeEvents() {
  smartRingRuntime.addEventListener('status', (event) => {
    const { connected, message } = event.detail;
    setSmartRingConnectedUi(connected, message);
    writeOutput(message);
  });

  smartRingRuntime.addEventListener('data', (event) => {
    const { ok, rawText, buttonText, message } = event.detail;

    buttonStateValue.textContent = buttonText || '尚無資料';
    rawStateValue.textContent = rawText || '尚未收到 ESP8266 資料。';

    if (!ok && message) {
      writeOutput(message);
    }
  });

  smartRingRuntime.addEventListener('command', (event) => {
    const { payload } = event.detail;
    renderLastCommand(payload);
  });

  smartRingRuntime.addEventListener('error', (event) => {
    const { message } = event.detail;
    setSmartRingConnectedUi(false, 'SmartRing：連線錯誤');
    writeOutput(`SmartRing 錯誤：${message}`);
  });

  smartRingRuntime.addEventListener('log', (event) => {
    const { message } = event.detail;
    console.log('[SmartRing]', message);
  });
}

function bindEvents() {
  btnConnectSmartRing.addEventListener('click', toggleSmartRingConnection);

  courseModeButtons.forEach((button) => {
    button.addEventListener('click', () => switchCourseMode(button.dataset.mode));
  });

  btnToggleSimulator?.addEventListener('click', () => {
    toggleSimulator();
    updateSmartRingControlButtons();
  });

  btnTestLedRed.addEventListener('click', testLedRed);
  btnTestLedClear.addEventListener('click', testLedClear);

  btnLoadSample.addEventListener('click', loadSample);
  btnRun.addEventListener('click', runUserCode);
  btnStop.addEventListener('click', stopUserCode);
  btnClear.addEventListener('click', clearWorkspace);
  document.getElementById('btnInkPad')?.addEventListener('click', toggleInkPad);
  btnSaveBlocks.addEventListener('click', saveWorkspaceToFile);
  btnLoadBlocks.addEventListener('click', requestLoadWorkspaceFromFile);

  blockFileInput.addEventListener('change', (event) => {
    const file = event.target.files?.[0];
    loadWorkspaceFromFile(file);
  });

  btnCopyCode.addEventListener('click', copyCode);
  btnClearOutput.addEventListener('click', clearOutput);
  btnClearStudentProfile?.addEventListener('click', clearStudentProfile);

  [studentClass, studentNumber, studentName].forEach((element) => {
    element?.addEventListener('input', handleStudentProfileInput);
    element?.addEventListener('change', handleStudentProfileInput);
  });

  btnLoadCourse.addEventListener('click', loadCourse);
  btnOpenCourseManager?.addEventListener('click', openCourseManager);
  taskSelector.addEventListener('change', changeTask);
  btnTestTask.addEventListener('click', testTask);
  btnSubmitScore.addEventListener('click', submitScore);

  btnToggleSmartRingPanel?.addEventListener('click', toggleSmartRingPanel);
  btnToggleTaskPanel?.addEventListener('click', toggleTaskPanel);
  btnToggleResultPanel?.addEventListener('click', toggleResultPanel);

  tabBlocks.addEventListener('click', () => switchWorkspaceTab('blocks'));
  tabCode.addEventListener('click', () => switchWorkspaceTab('code'));

  btnOpenTaskModal.addEventListener('click', openTaskModal);
  btnCloseTaskModal.addEventListener('click', closeTaskModal);
  btnCloseCourseManager?.addEventListener('click', closeCourseManager);

  courseManagerModal?.addEventListener('click', (event) => {
    if (event.target === courseManagerModal) {
      closeCourseManager();
    }
  });

  courseManagerBody?.addEventListener('click', (event) => {
    const copyButton = event.target.closest('.btn-copy-course-code');
    if (!copyButton) return;
    copyCourseCodeFromManager(copyButton.dataset.courseCode);
  });

  taskModal.addEventListener('click', (event) => {
    if (event.target === taskModal) {
      closeTaskModal();
      closeCourseManager();
    }
  });

  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      closeTaskModal();
      closeCourseManager();
    }
  });

  window.addEventListener('resize', () => {
    Blockly.svgResize(workspace);
  });
}

function initStatus() {
  restoreStudentProfileFromStorage();
  currentCourseMode = 'learning';
  updateCourseModeDisplay();
  setSmartRingConnectedUi(false, 'SmartRing：尚未連線');
  serialStatusValue.textContent = '尚未連線';
  buttonStateValue.textContent = '尚無資料';
  rawStateValue.textContent = '尚未收到 ESP8266 資料。';
  renderLastCommand(null);
  setProgramRunningUi(false);
  resetTaskSelector();
  updateTaskActionButtons();
  isTaskPanelCollapsed = false;
  updateTaskPanelCollapsed();
  isSmartRingPanelCollapsed = false;
  updateSmartRingPanelCollapsed();
  isResultPanelCollapsed = false;
  updateResultPanelCollapsed();
  renderPublicCourseCodes();
}

initBlockly();
bindEvents();
bindSmartRingRuntimeEvents();
// 一鍵直達（2026-09-26）：網址帶 ?course=課程代碼&task=題號 時，自動填入課程代碼並載入課程，
// 有指定 task 就切到那一題（只切換題目，不自動載入範例答案）。供 teaching-scaffolds/basic/
// 自主學習教材的「前往練習」按鈕使用。課程或題號不存在時，沿用 loadCourse() 既有的錯誤提示。
async function applyCourseDeepLink() {
  const params = new URLSearchParams(window.location.search);
  const code = (params.get('course') || '').trim();
  if (!code) return false;

  courseCode.value = code;
  await loadCourse();

  const taskId = (params.get('task') || '').trim();
  if (!taskId || !currentCourseGroup) return true;

  const task = getTaskById(currentCourseGroup, taskId);
  if (task) {
    loadTask(task, currentCourseGroup);
  } else {
    outputArea.textContent = `找不到子任務：${taskId}`;
  }
  return true;
}

initStatus();
applyCourseDeepLink().then((hasDeepLink) => restoreWorkDraft({ reloadCourse: !hasDeepLink }));
