// 外部題目：符合格式的課程代碼不查已上架課程，改向 Worker（ydws-course-loader）要題目，
// Worker 用唯讀權杖讀私有 repo tnjboxing/YdwsCourses 的 courses/<代碼>.json。
// 代碼規則與 YDWS-CodingBank/tools/remote-course/course-code.cjs、Worker 同一套，改規則要一起改。
// 這個檔案在 BlocklyYdws、blockly-lab、osep-judge 各有一份，內容相同，改了要三邊同步。

export const REMOTE_COURSE_WORKER_URL = 'https://ydws-course-loader.tnjboxing.workers.dev';

// 第 1 碼 Y/D/W/S；第 2～5 碼 4 個數字，和為 9 的倍數（0000 不算）；第 6～13 碼 8 個數字（日期，只是命名）
export function isRemoteCourseCode(code) {
  const m = /^[YDWS](\d)(\d)(\d)(\d)\d{8}$/.exec(String(code || '').trim().toUpperCase());
  if (!m) return false;
  const sum = Number(m[1]) + Number(m[2]) + Number(m[3]) + Number(m[4]);
  return sum > 0 && sum % 9 === 0;
}

const remoteCache = new Map();
const remoteErrors = new Map();

// 回傳 Worker 給的課程物件（尚未 normalize）；失敗回傳 null，原因用 getRemoteCourseError() 取得。
// 成功的結果在這次開啟頁面期間快取；失敗不快取，下次輸入會重試。
export async function fetchRemoteCourse(code) {
  const normalized = String(code || '').trim().toUpperCase();
  if (!isRemoteCourseCode(normalized)) return null;
  if (remoteCache.has(normalized)) return remoteCache.get(normalized);

  remoteErrors.delete(normalized);
  try {
    const resp = await fetch(`${REMOTE_COURSE_WORKER_URL}/course?code=${encodeURIComponent(normalized)}`);
    if (resp.status === 404) {
      remoteErrors.set(normalized, 'not-found');
      return null;
    }
    if (!resp.ok) {
      remoteErrors.set(normalized, 'unavailable');
      return null;
    }
    const course = await resp.json();
    if (!course || !Array.isArray(course.tasks)) {
      remoteErrors.set(normalized, 'unavailable');
      return null;
    }
    remoteCache.set(normalized, course);
    return course;
  } catch {
    remoteErrors.set(normalized, 'unavailable');
    return null;
  }
}

// 'not-found'：代碼格式對但沒有這份題目；'unavailable'：網路或伺服器問題；''：沒有錯誤或不是外部題目代碼
export function getRemoteCourseError(code) {
  return remoteErrors.get(String(code || '').trim().toUpperCase()) || '';
}
