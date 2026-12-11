/**
 * Excel stores dates as serial day counts (e.g. 44856 → 22-10-2022).
 * SheetJS often returns those raw numbers when cellDates is off.
 */

const EXCEL_SERIAL_MIN = 1;
/** Excel's practical max serial (~9999-12-31). */
const EXCEL_SERIAL_MAX = 2958465;

function toFiniteNumber(input) {
  if (typeof input === "number" && Number.isFinite(input)) return input;
  if (typeof input === "string") {
    const s = input.trim();
    if (!s) return null;
    // Plain serial: "44856" or "44856.0"
    if (/^\d{4,7}(\.\d+)?$/.test(s)) {
      const n = Number(s);
      return Number.isFinite(n) ? n : null;
    }
  }
  return null;
}

/** True when value looks like an Excel date serial (not already formatted text). */
export function isExcelDateSerial(input) {
  const n = toFiniteNumber(input);
  if (n == null) return false;
  // Date-only or date+time fractions; reject huge integers that aren't dates.
  if (n < EXCEL_SERIAL_MIN || n > EXCEL_SERIAL_MAX) return false;
  // Prefer values that are mostly whole days (DOB cells rarely need time).
  return true;
}

/** Convert Excel serial → UTC Date (SheetJS / Excel 1900 date system). */
export function excelSerialToDate(serial) {
  const n = typeof serial === "number" ? serial : Number(serial);
  if (!Number.isFinite(n)) return null;
  const utcDays = Math.floor(n - 25569);
  const ms = Math.round(utcDays * 86400 * 1000);
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? null : d;
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function partsFromDate(d) {
  return {
    dd: pad2(d.getUTCDate()),
    mm: pad2(d.getUTCMonth() + 1),
    yyyy: String(d.getUTCFullYear()),
  };
}

function partsFromInput(input) {
  if (input == null || input === "") return null;
  if (input instanceof Date && !Number.isNaN(input.getTime())) {
    // Local date parts for real JS Date objects from forms / cellDates
    return {
      dd: pad2(input.getDate()),
      mm: pad2(input.getMonth() + 1),
      yyyy: String(input.getFullYear()),
      fromSerial: false,
    };
  }
  if (isExcelDateSerial(input)) {
    const d = excelSerialToDate(input);
    if (!d) return null;
    return { ...partsFromDate(d), fromSerial: true };
  }
  const s = String(input).trim();
  if (!s) return null;
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) {
    return { dd: iso[3], mm: iso[2], yyyy: iso[1], fromSerial: false };
  }
  const dmy = s.match(/^(\d{1,2})[\/\-\.](\d{1,2})[\/\-\.](\d{2,4})$/);
  if (dmy) {
    let yyyy = dmy[3];
    if (yyyy.length === 2) {
      const yy = Number(yyyy);
      yyyy = String(yy >= 70 ? 1900 + yy : 2000 + yy);
    }
    return {
      dd: pad2(dmy[1]),
      mm: pad2(dmy[2]),
      yyyy,
      fromSerial: false,
    };
  }
  return null;
}

/** Display format used on ID cards / template editor: dd/mm/yyyy */
export function formatDateDMY(input) {
  if (input == null || input === "") return "";
  const parts = partsFromInput(input);
  if (parts) return `${parts.dd}/${parts.mm}/${parts.yyyy}`;
  const s = String(input).trim();
  if (s.includes("T") && /^\d{4}-\d{2}-\d{2}/.test(s)) {
    return s.split("T")[0].split("-").reverse().join("/");
  }
  return s;
}

/** Edit-student form style: dd.mm.yyyy */
export function formatToDDMMYYYYDot(input) {
  if (input == null || input === "") return "";
  const parts = partsFromInput(input);
  if (parts) return `${parts.dd}.${parts.mm}.${parts.yyyy}`;
  const s = String(input).trim();
  if (s.includes("T") && /^\d{4}-\d{2}-\d{2}/.test(s)) {
    return s.split("T")[0].replace(/-/g, ".");
  }
  return s;
}

/**
 * Normalize a DOB cell from Excel/API into a stable display string (dd-mm-yyyy).
 * Converts Excel serials; leaves already-formatted dates readable.
 */
export function normalizeDobValue(input) {
  if (input == null || input === "") return "";
  const parts = partsFromInput(input);
  if (parts) return `${parts.dd}-${parts.mm}-${parts.yyyy}`;
  return String(input).trim();
}
