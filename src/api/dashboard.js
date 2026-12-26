import Dexie from 'dexie';
import { db } from '../data/db';
import * as XLSX from 'xlsx';
import { nanoid } from 'nanoid';
import { getUploadedTemplates } from '../data/uploadedTemplatesStorage';
import { sortStudentsByExcelRowOrder } from '../utils/studentListOrder';
import {
  slimStudentTemplateField,
  stripStudentRowMediaForListView,
} from '../utils/slimStudentTemplateForClient';
import {
  normalizeColorCodeBasename,
  getStudentColorCodeImageUrl,
} from '../utils/imageUpload';
import { isExcelDateSerial, normalizeDobValue } from '../utils/formatDate';

export { sortStudentsByExcelRowOrder };

/** Each word capitalized (e.g. "ankur kumar" → "Ankur Kumar"); aligns with server Excel normalization. */
function titleCaseWords(input) {
  if (input === undefined || input === null) return input;
  const s = String(input).trim();
  if (!s) return '';
  return s
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(' ');
}

function buildOfflineSchoolRef(schoolDoc) {
  if (!schoolDoc || typeof schoolDoc !== 'object') return null;
  return {
    id: schoolDoc.id,
    _id: schoolDoc.id,
    schoolName: schoolDoc.schoolName,
    address: schoolDoc.address,
    schoolCode: schoolDoc.schoolCode,
    allowedMobiles: Array.isArray(schoolDoc.allowedMobiles)
      ? schoolDoc.allowedMobiles
      : [],
    dimension: schoolDoc.dimension,
    dimensionUnit: schoolDoc.dimensionUnit,
    projectType: schoolDoc.projectType || 'idCard',
  };
}

function mapStudentRowForApi(s, schoolRef, retainPhotos = true) {
  const source = s || {};
  const row = retainPhotos
    ? { ...source, _id: source.id, school: schoolRef, schoolId: schoolRef }
    : (() => {
      const {
        photoUrl,
        colorCodeImageUrl,
        colorCodePhotoUrl,
        template,
        ...rest
      } = source;
      return {
        ...rest,
        _id: source.id,
        school: schoolRef,
        schoolId: schoolRef,
        hasPhoto: typeof photoUrl === 'string' && photoUrl.trim() !== '',
        hasColorCodeImage: Boolean(getStudentColorCodeImageUrl(source)),
        ...(template ? { template } : {}),
      };
    })();
  if (row.template) {
    row.template = slimStudentTemplateField(row.template);
  }
  return row;
}

function finalizeListStudentRow(row, retainPhotos) {
  if (retainPhotos) return row;
  return stripStudentRowMediaForListView(row);
}

function getStudentsForSchoolInOrder(schoolId) {
  return db.students
    .where('[schoolId+excelRowOrder]')
    .between([schoolId, Dexie.minKey], [schoolId, Dexie.maxKey]);
}

function getStudentsForSchoolClassInOrder(schoolId, classId) {
  return db.students
    .where('[schoolId+classId+excelRowOrder]')
    .between(
      [schoolId, classId, Dexie.minKey],
      [schoolId, classId, Dexie.maxKey],
    );
}

async function collectStudentRowsForList(collection, schoolRef) {
  const students = [];
  let total = 0;
  let withTemplates = 0;
  await collection.each((student) => {
    total += 1;
    if (student?.hasTemplate) withTemplates += 1;
    students.push(mapStudentRowForApi(student, schoolRef, false));
  });
  return {
    students,
    total,
    withTemplates,
    withoutTemplates: Math.max(0, total - withTemplates),
  };
}

function isValidPhotographerTemplateShape(t) {
  return (
    t &&
    typeof t === 'object' &&
    t.frontImage &&
    Array.isArray(t.elements) &&
    t.elements.length > 0
  );
}

/** Template from a student row after bulk save (full front/back/elements). */
function templateFromStudentRecord(st) {
  const t = st?.template;
  if (!isValidPhotographerTemplateShape(t)) return null;
  return {
    frontImage: t.frontImage,
    backImage: t.backImage ?? null,
    elements: t.elements,
    ...(Array.isArray(t.backElements) ? { backElements: t.backElements } : {}),
    name: t.name || 'Template',
    templateId: t.templateId,
  };
}

/**
 * Uploaded templates from localStorage (wizard "Use this template"), keyed by school when available.
 * Legacy entries may omit schoolId — if none match by school, the last valid legacy template is used.
 */
function templateFromUploadedStorage(schoolId) {
  const { templates } = getUploadedTemplates();
  const forSchool = templates.filter((t) => t.schoolId === schoolId && isValidPhotographerTemplateShape(t));
  if (forSchool.length > 0) {
    const t = forSchool[forSchool.length - 1];
    return {
      frontImage: t.frontImage,
      backImage: t.backImage ?? null,
      elements: t.elements,
      ...(Array.isArray(t.backElements) ? { backElements: t.backElements } : {}),
      name: t.name || 'Uploaded Template',
      templateId: t.id,
    };
  }
  const legacy = templates.filter(
    (t) => (t.schoolId == null || t.schoolId === '') && isValidPhotographerTemplateShape(t),
  );
  if (legacy.length > 0) {
    const t = legacy[legacy.length - 1];
    return {
      frontImage: t.frontImage,
      backImage: t.backImage ?? null,
      elements: t.elements,
      ...(Array.isArray(t.backElements) ? { backElements: t.backElements } : {}),
      name: t.name || 'Uploaded Template',
      templateId: t.id,
    };
  }
  return null;
}

/**
 * School-level uploaded template only: stored on the school record or in localStorage for this school.
 * Does not consider per-student template rows (those can exist without the school having uploaded a design).
 */
export function resolveSchoolUploadedPhotographerTemplate(schoolId, schoolDoc = null) {
  if (!schoolId) return null;
  const fromSchool = schoolDoc?.offlineIdCardTemplate;
  if (isValidPhotographerTemplateShape(fromSchool)) {
    return {
      frontImage: fromSchool.frontImage,
      backImage: fromSchool.backImage ?? null,
      elements: fromSchool.elements,
      ...(Array.isArray(fromSchool.backElements) ? { backElements: fromSchool.backElements } : {}),
      name: fromSchool.name || 'Uploaded Template',
      templateId: fromSchool.templateId ?? 'offline-school-template',
    };
  }
  return templateFromUploadedStorage(schoolId);
}

/** Same shape as online GET /students `template` field — used by ClassIdCardsWizard (Edit template). */
export function resolveOfflinePhotographerTemplate(schoolId, studentsRaw, schoolDoc = null) {
  if (!schoolId) return null;
  for (const st of studentsRaw) {
    const tpl = templateFromStudentRecord(st);
    if (tpl) return tpl;
  }
  const fromSchool = schoolDoc?.offlineIdCardTemplate;
  if (isValidPhotographerTemplateShape(fromSchool)) {
    return {
      frontImage: fromSchool.frontImage,
      backImage: fromSchool.backImage ?? null,
      elements: fromSchool.elements,
      ...(Array.isArray(fromSchool.backElements) ? { backElements: fromSchool.backElements } : {}),
      name: fromSchool.name || 'Uploaded Template',
      templateId: fromSchool.templateId ?? 'offline-school-template',
    };
  }
  return templateFromUploadedStorage(schoolId);
}

// --- Mocks to replace the previous API tokens ---
export async function getDashboard() {
  const [assignedSchools, totalStudents] = await Promise.all([
    db.schools.count(),
    db.students.count(),
  ]);

  return {
    assignedSchools,
    totalStudents,
    photoPending: 0,
    photoUploaded: 0,
    correctionRequired: 0,
    deliveryPending: 0,
  };
}

export async function getAssignedSchools() {
  const schoolsList = await db.schools.toArray();
  // Map internal `id` to `_id` so UI components (which expect Mongo ObjectId strings) still work seamlessly.
  return { schools: schoolsList.map(s => ({ ...s, _id: s.id })) };
}

export async function updatePhotographerSchool(schoolId, body) {
  await db.schools.update(schoolId, body);
  return { message: "School updated locally" };
}

export async function deletePhotographerSchool(schoolId) {
  await db.schools.delete(schoolId);
  // Also cascade delete classes and students if needed
  await db.classes.where('schoolId').equals(schoolId).delete();
  await db.students.where('schoolId').equals(schoolId).delete();
  return { message: "School deleted successfully" };
}

export async function getClassesBySchool(schoolId) {
  const classesList = await db.classes.where('schoolId').equals(schoolId).toArray();
  return { classes: classesList.map(c => ({ ...c, _id: c.id })) };
}

export async function getTemplatesStatus(schoolId, classId, options = {}) {
  const retainPhotos = options.retainPhotos !== false;
  const schoolDoc = await db.schools.get(schoolId);
  const schoolRef = buildOfflineSchoolRef(schoolDoc);
  if (!retainPhotos) {
    const list = await collectStudentRowsForList(
      getStudentsForSchoolClassInOrder(schoolId, classId),
      schoolRef,
    );
    return {
      message: "Offline statistics",
      total: list.total,
      withTemplates: list.withTemplates,
      withoutTemplates: list.withoutTemplates,
      students: list.students,
      summary: {
        withTemplates: list.withTemplates,
        withoutTemplates: list.withoutTemplates,
      },
    };
  }
  const studentsList = await getStudentsForSchoolClassInOrder(schoolId, classId).toArray();
  const withTemplates = studentsList.filter(s => s.hasTemplate).length;
  const withoutTemplates = studentsList.length - withTemplates;
  return {
    message: "Offline statistics",
    total: studentsList.length,
    withTemplates,
    withoutTemplates,
    students: studentsList.map((s) =>
      finalizeListStudentRow(mapStudentRowForApi(s, schoolRef, retainPhotos), retainPhotos),
    ),
    summary: { withTemplates, withoutTemplates }
  };
}

export async function getStudentsBySchoolAndClass(schoolId, classId, options = {}) {
  const retainPhotos = options.retainPhotos !== false;
  const schoolDoc = await db.schools.get(schoolId);
  const schoolRef = buildOfflineSchoolRef(schoolDoc);
  if (!retainPhotos) {
    const list = await collectStudentRowsForList(
      getStudentsForSchoolClassInOrder(schoolId, classId),
      schoolRef,
    );
    const template = resolveSchoolUploadedPhotographerTemplate(schoolId, schoolDoc);
    return {
      students: list.students,
      ...(template ? { template } : {}),
    };
  }
  const studentsList = await getStudentsForSchoolClassInOrder(schoolId, classId).toArray();
  const template = resolveOfflinePhotographerTemplate(schoolId, studentsList, schoolDoc);
  return {
    students: studentsList.map((s) =>
      finalizeListStudentRow(mapStudentRowForApi(s, schoolRef, retainPhotos), retainPhotos),
    ),
    ...(template ? { template } : {}),
  };
}

export async function updateStudent(studentId, data) {
  await db.students.update(studentId, data);
  return { message: "Student updated locally", studentId };
}

export async function deleteStudent(studentId) {
  await db.students.delete(studentId);
  return { message: "Student deleted locally", studentId };
}

/**
 * Insert one student into the offline Dexie DB (same row shape as Excel bulk upload).
 */
export async function createStudent(payload) {
  const {
    schoolId,
    classId,
    studentName,
    admissionNo,
    rollNo,
    fatherName,
    motherName,
    gender,
    bloodGroup,
    email,
    phone,
    mobile,
    address,
    dateOfBirth,
    dob,
    photoNo,
    uniqueCode,
    house,
    bus,
    marking,
    extraFields,
    studentId: explicitStudentIdIn,
  } = payload || {};

  if (!schoolId || !classId) {
    throw new Error("School and class are required.");
  }

  const cls = await db.classes.get(classId);
  if (!cls) {
    throw new Error("Class not found. Refresh the page or pick another class.");
  }

  const schoolDoc = await db.schools.get(schoolId);
  const sharedTpl = resolveSchoolUploadedPhotographerTemplate(schoolId, schoolDoc);

  const siblings = await db.students
    .where("[schoolId+classId+excelRowOrder]")
    .between(
      [schoolId, classId, Dexie.minKey],
      [schoolId, classId, Dexie.maxKey],
    )
    .toArray();
  const maxOrder = siblings.reduce(
    (m, s) => Math.max(m, Number(s?.excelRowOrder) || 0),
    -1,
  );

  const admissionNoVal = String(admissionNo ?? "").trim();
  const rollNoVal = String(rollNo ?? "").trim();
  const uniqueCodeVal = String(uniqueCode ?? "").trim();
  const explicitStudentId = String(explicitStudentIdIn ?? "").trim();
  const dobVal = normalizeDobValue(dob ?? dateOfBirth ?? "");

  const student = {
    id: nanoid(),
    schoolId,
    classId,
    className: cls.className,
    section: cls.section || "",
    excelRowOrder: maxOrder + 1,
    studentName: String(studentName ?? "").trim(),
    admissionNo: admissionNoVal,
    rollNo: rollNoVal,
    studentId:
      explicitStudentId ||
      admissionNoVal ||
      rollNoVal ||
      uniqueCodeVal ||
      "",
    photoNo: String(photoNo ?? "").trim(),
    dateOfBirth: dobVal,
    dob: dobVal,
    phone: String(mobile ?? phone ?? "").trim(),
    email: String(email ?? "").trim(),
    address: String(address ?? "").trim(),
    gender: String(gender ?? "").trim(),
    bloodGroup: String(bloodGroup ?? "").trim(),
    uniqueCode: uniqueCodeVal,
    fatherName: String(fatherName ?? "").trim(),
    motherName: String(motherName ?? "").trim(),
    house: String(house ?? "").trim(),
    bus: String(bus ?? "").trim(),
    marking: String(marking ?? "").trim(),
    extraFields:
      extraFields && typeof extraFields === "object" ? extraFields : {},
    status: "Active",
    photoUrl: null,
    hasTemplate: Boolean(sharedTpl),
    ...(sharedTpl
      ? {
        template: {
          templateId: sharedTpl.templateId,
          name: sharedTpl.name,
          status: sharedTpl.name,
        },
      }
      : {}),
  };

  await db.students.add(student);
  const schoolRef = buildOfflineSchoolRef(schoolDoc);
  const row = finalizeListStudentRow(
    mapStudentRowForApi(student, schoolRef, false),
    false,
  );
  return { message: "Student created locally", student: row };
}

export async function getStudentsBySchool(schoolId, options = {}) {
  const retainPhotos = options.retainPhotos !== false;
  const schoolDoc = await db.schools.get(schoolId);
  const schoolRef = buildOfflineSchoolRef(schoolDoc);
  if (!retainPhotos) {
    const list = await collectStudentRowsForList(
      getStudentsForSchoolInOrder(schoolId),
      schoolRef,
    );
    const template = resolveSchoolUploadedPhotographerTemplate(schoolId, schoolDoc);
    return {
      students: list.students,
      ...(template ? { template } : {}),
    };
  }
  const studentsList = await getStudentsForSchoolInOrder(schoolId).toArray();
  const template = resolveOfflinePhotographerTemplate(schoolId, studentsList, schoolDoc);
  return {
    students: studentsList.map((s) =>
      finalizeListStudentRow(mapStudentRowForApi(s, schoolRef, retainPhotos), retainPhotos),
    ),
    ...(template ? { template } : {}),
  };
}

/** Full student row (including data-URL photos) for preview after list rows were memory-stripped. */
export async function getStudentRecordForPreview(studentId) {
  if (!studentId) return null;
  const s = await db.students.get(studentId);
  if (!s) return null;
  const schoolDoc = await db.schools.get(s.schoolId);
  const schoolRef = buildOfflineSchoolRef(schoolDoc);
  return mapStudentRowForApi(s, schoolRef);
}

export async function bulkSaveTemplates(templateId, studentIds) {
  // Keeping this for backward compatibility if ever called without full template data
  await db.transaction('rw', db.students, async () => {
    for (const sid of studentIds) {
      await db.students.update(sid, {
        hasTemplate: true,
        template: { templateId }
      });
    }
  });
  return { message: "Templates saved locally" };
}

export async function bulkSaveFullOfflineTemplates(updates) {
  await db.transaction('rw', db.students, async () => {
    for (const update of updates) {
      await db.students.update(update.id, {
        hasTemplate: true,
        template: update.template
      });
    }
  });
  return { message: "Detailed Templates saved locally" };
}

export async function deductTemplateDownloadPoints(studentIds) {
  return { message: "Local mock: points not required", pointsDebited: 0, rateApplied: 0, balanceAfter: 999999 };
}

export async function getPhotographerPointsBalance() {
  return { pointsBalance: 999999, perStudentTemplateCost: 0 };
}

export async function uploadTemplate(data) {
  const schoolId = data?.schoolId;
  if (schoolId) {
    await db.schools.update(schoolId, {
      offlineIdCardTemplate: {
        frontImage: data.frontImage,
        backImage: data.backImage ?? null,
        elements: data.elements,
        ...(Array.isArray(data.backElements) ? { backElements: data.backElements } : {}),
        name: data.name || 'Uploaded Template',
        templateId: data.templateId,
      },
    });
  }
  return { message: "Uploaded successfully (mock)", templateId: "mock-template" };
}

export async function uploadStudentPhoto(studentId, file, deviceInfo = "Web") {
  // Convert file (Blob/File) to data URL to store in Dexie directly.
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = async () => {
      const dataUrl = reader.result;
      await db.students.update(studentId, { photoUrl: dataUrl });
      resolve({ message: "Photo uploaded locally", photoUrl: dataUrl });
    };
    reader.onerror = () => reject(new Error("Failed to read photo file"));
    reader.readAsDataURL(file);
  });
}

/** Color badge PNG from Excel-linked file (`0.png`, etc.) — keeps PNG/transparency vs student photo JPEG path. */
export async function uploadStudentColorCodeImage(studentId, file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = async () => {
      const dataUrl = reader.result;
      await db.students.update(studentId, { colorCodeImageUrl: dataUrl });
      resolve({ message: "Color code image stored locally", colorCodeImageUrl: dataUrl });
    };
    reader.onerror = () => reject(new Error("Failed to read color code image"));
    reader.readAsDataURL(file);
  });
}

export async function bulkUploadPhotos(classId, files) {
  return { message: "Bulk upload mocked", uploadedCount: files.length };
}

export async function updateDelivery(schoolId, classId) {
  return { message: "Updated local delivery status" };
}

// Emulate backend school creation using Dexie
export async function createSchool({
  schoolName,
  address,
  dimensionHeight,
  dimensionWidth,
  dimensionUnit,
  projectType,
  allowedMobiles = [],
  logo = null,
}) {
  const normalizedProjectType = String(projectType || "").trim().toLowerCase() === 'badge' ? 'badge' : 'idCard';
  const newSchool = {
    id: nanoid(),
    schoolName: String(schoolName || "").trim(),
    address: String(address || "").trim() || "Not specified",
    dimension: { height: Number(dimensionHeight) || 57, width: Number(dimensionWidth) || 90 },
    dimensionUnit: dimensionUnit || "mm",
    projectType: normalizedProjectType,
    allowedMobiles,
    syncStatus: 'pending',
    mongoId: null,
  };
  await db.schools.add(newSchool);
  return { message: "School created offline", schoolId: newSchool.id, school: newSchool };
}

// Bulk Upload students: Parse Excel locally -> db.classes & db.students
export async function bulkUploadStudentsXls(schoolId, file, options = {}) {
  const { onUploadProgress } = options;
  if (typeof onUploadProgress === 'function') onUploadProgress(10);
  const toExtraFieldKey = (header) => {
    const raw = String(header || '').trim();
    if (!raw) return '';
    const cleaned = raw.replace(/[^a-zA-Z0-9]+/g, ' ').trim();
    if (!cleaned) return '';
    const parts = cleaned.split(/\s+/);
    if (parts.length === 0) return '';
    const first = parts[0].toLowerCase();
    const rest = parts.slice(1).map((p) => p.charAt(0).toUpperCase() + p.slice(1).toLowerCase());
    return `${first}${rest.join('')}`;
  };

  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = async (e) => {
      try {
        if (typeof onUploadProgress === 'function') onUploadProgress(40);
        const data = new Uint8Array(e.target.result);
        // Keep Excel dates as serials. SheetJS cellDates Date objects are often
        // 23:59:50 of the previous day in IST (V8 timezone bug), which made DOB
        // show one day early on the template and ID card preview.
        const workbook = XLSX.read(data, { type: 'array', cellDates: false });
        const sheetName = workbook.SheetNames[0];
        const worksheet = workbook.Sheets[sheetName];
        const json = XLSX.utils.sheet_to_json(worksheet, { defval: "", raw: true });

        if (typeof onUploadProgress === 'function') onUploadProgress(60);

        // Map parsed rows to classes and students
        // Supports both Class/STD and Course-based sheets.
        const classMap = {}; // key: "STD_Division" -> class object
        const newClasses = [];
        const newStudents = [];

        // Match Excel headers (ignore case / spaces / dots). First `names` entry wins so mappings stay predictable.
        const getCol = (row, ...names) => {
          const normToValue = new Map();
          for (const key of Object.keys(row)) {
            const normKey = String(key || '').replace(/[\s._]+/g, '').toLowerCase();
            if (!normKey || normToValue.has(normKey)) continue;
            normToValue.set(normKey, row[key]);
          }
          for (const name of names) {
            const n = String(name || '').replace(/[\s._]+/g, '').toLowerCase();
            if (normToValue.has(n)) return normToValue.get(n);
          }
          return '';
        };
        const knownColumnNorms = new Set(
          [
            'srno',
            'sr.no',
            'sno',
            'sirial',
            'serial',
            'serialno',
            'photo',
            'photo.no',
            'photono',
            'studentname',
            'student name',
            'studentid',
            'studentno',
            'gender',
            'birthdate',
            'dateofbirth',
            'dob',
            'class',
            'classname',
            'class name',
            'std',
            'course',
            'coursename',
            'program',
            'programname',
            'stream',
            'division',
            'section',
            'regno',
            'admissionno',
            'rollno',
            'uniquecode',
            'enrollmentid',
            'enrollmentno',
            'bloodgroup',
            'address',
            'mobil.no',
            'mobile',
            'mobileno',
            'phone',
            'tel',
            'telephone',
            'email',
            'fathersname',
            "father'sname",
            'fathername',
            'fatherprimarycontact',
            'fathercontact',
            'fathermobile',
            'fatherphone',
            'mothername',
            "mother'sname",
            'motherprimarycontact',
            'mothercontact',
            'mothermobile',
            'motherphone',
            'house',
            'bus',
            'busno',
            'busnumber',
            'marking',
            /* Badge-style sheets: role/title column (common spelling in school exports) */
            'monitar',
            'monitor',
            /* Excel color badge column — stored on row, not duplicate in extraFields */
            'colorcode',
            'colorcodepng',
            /* UI-only / metadata-style columns — not merged into student extraFields */
            'photoformat',
            'photoformate',
            'photoformet',
          ].map((x) => String(x).replace(/[\s._]+/g, '').toLowerCase()),
        );

        for (let sheetRowIndex = 0; sheetRowIndex < json.length; sheetRowIndex++) {
          const row = json[sheetRowIndex];
          const clsStr = String(getCol(row, "Class Name", "ClassName", "Class", "STD", "Course", "Course Name", "Program", "Program Name", "Stream")).trim();
          const divStr = String(getCol(row, "Division", "Section")).trim();

          if (!clsStr && !divStr && !getCol(row, "Student Name")) continue; // Skip empty rows

          // Keep class/section labels exactly as written in Excel (e.g. "LKG", "UKG", "Jr. KG").
          const className = clsStr || "Class";
          const section = divStr || "";

          let classNameKey = `${className}`;
          if (section) classNameKey += `_${section}`;

          let classRecord = classMap[classNameKey];
          if (!classRecord) {
            classRecord = {
              id: nanoid(),
              schoolId,
              className,
              section,
            };
            classMap[classNameKey] = classRecord;
            newClasses.push(classRecord);
          }

          const photoNo = String(
            getCol(row, 'Photo.No', 'Photo. No', 'PhotoNo', 'Photo', 'Photo Number', 'PhotoNumber'),
          ).trim();
          const explicitStudentId = String(
            getCol(
              row,
              'Student Id',
              'Student ID',
              'StudentId',
              'STUDENT ID',
              'Student Code',
              'StudentCode',
              'Enrollment Id',
              'Enrollment ID',
              'EnrollmentId',
            ),
          ).trim();
          const admissionNoVal = String(
            getCol(row, 'RegNo', 'Admission No', 'AdmissionNo', 'Admission Number'),
          ).trim();
          const rollNoVal = String(
            getCol(row, 'Roll No', 'RollNo', 'Roll Number', 'RollNumber','Roll No.'),
          ).trim();
          const uniqueCodeVal = String(
            getCol(row, 'Unique Code', 'UniqueCode', 'Unique ID', 'UniqueId', 'Barcode', 'UID'),
          ).trim();
          const colorCodeRaw = String(
            getCol(
              row,
              'Color Code',
              'Color Code Png',
              'Color Code PNG',
              'Color Code .png',
              'ColorCodePng',
              'ColorCodePNG',
            ),
          ).trim();
          const extraFields = {};
          Object.entries(row).forEach(([header, value]) => {
            const norm = String(header || '').replace(/[\s._]+/g, '').toLowerCase();
            if (!norm || knownColumnNorms.has(norm)) return;
            if (value == null) return;
            const headerLooksLikeDate = /dob|birth|date/i.test(String(header || ''));
            const stringValue = (
              value instanceof Date || (headerLooksLikeDate && isExcelDateSerial(value))
                ? normalizeDobValue(value)
                : String(value)
            ).trim();
            if (!stringValue) return;
            const fieldKey = toExtraFieldKey(header);
            if (!fieldKey) return;
            extraFields[fieldKey] = titleCaseWords(stringValue);
          });
          const nameRaw = String(getCol(row, 'Student Name', 'StudentName', 'Name')).trim();
          const student = {
            id: nanoid(),
            schoolId,
            classId: classRecord.id,
            className,
            section,
            /** 0-based index in parsed sheet (XLSX row order) — used to preserve Excel sequence in UI */
            excelRowOrder: sheetRowIndex,
            studentName: nameRaw ? titleCaseWords(nameRaw) : '',
            admissionNo: admissionNoVal,
            rollNo: rollNoVal,
            /** ID-card “Student ID” — only when the sheet has a Student Id column (not S.No / Roll / Reg). */
            studentId: explicitStudentId || '',
            photoNo,
            dateOfBirth: normalizeDobValue(
              getCol(row, 'DOB', 'Dob', 'BirthDate', 'Birth Date', 'Date of Birth'),
            ),
            phone: getCol(
              row,
              'Mobile',
              'Mobil.No',
              'MobileNo',
              'Phone',
              'Tel',
              'Telephone',
              'Contact',
              'Contact No',
            ),
            email: getCol(row, 'Email', 'E-mail', 'EMail'),
            address: (() => {
              const t = String(getCol(row, 'Address')).trim();
              return t ? titleCaseWords(t) : '';
            })(),
            gender: (() => {
              const t = String(getCol(row, 'Gender')).trim();
              return t ? titleCaseWords(t) : '';
            })(),
            bloodGroup: String(getCol(row, 'BloodGroup', 'Blood Group')).trim(),
            uniqueCode: uniqueCodeVal,
            fatherName: (() => {
              const t = String(getCol(
                row,
                'Father Name',
                'Fathers Name',
                'FatherName',
                "Father's Name",
                'Father',
              )).trim();
              return t ? titleCaseWords(t) : '';
            })(),
            fatherPrimaryContact: getCol(
              row,
              'Father Primary Contact',
              'FatherContact',
              'Father Mobile',
              'Father Phone',
              'Father Tel',
            ),
            motherName: (() => {
              const t = String(getCol(row, 'Mother Name', 'MotherName', "Mother's Name")).trim();
              return t ? titleCaseWords(t) : '';
            })(),
            motherPrimaryContact: getCol(
              row,
              'Mother Primary Contact',
              'MotherContact',
              'Mother Mobile',
              'Mother Phone',
            ),
            house: getCol(row, 'House'),
            bus: getCol(row, 'Bus', 'Bus No', 'BusNo', 'Bus Number', 'BusNumber'),
            marking: getCol(row, 'Marking'),
            ...(colorCodeRaw ? { colorCodeKey: normalizeColorCodeBasename(colorCodeRaw) } : {}),
            extraFields,
            status: 'Active',
            photoUrl: null
          };
          newStudents.push(student);
        }

        if (typeof onUploadProgress === 'function') onUploadProgress(80);

        // Bulk insert locally
        await db.transaction('rw', db.classes, db.students, async () => {
          if (newClasses.length > 0) {
            await db.classes.bulkAdd(newClasses);
          }
          if (newStudents.length > 0) {
            await db.students.bulkAdd(newStudents);
          }
        });

        if (typeof onUploadProgress === 'function') onUploadProgress(100);
        resolve({ message: "Parsed Excel and populated db successfully", insertedStudents: newStudents.length });
      } catch (err) {
        reject(err);
      }
    };
    reader.onerror = () => reject(new Error("Failed to read Excel file."));
    reader.readAsArrayBuffer(file);
  });
}

export async function getCorrections() {
  return { message: "No local corrections", schools: [], summary: {} };
}
