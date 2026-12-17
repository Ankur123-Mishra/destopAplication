import * as XLSX from 'xlsx';
import { API_BASE_URL } from '../api/config';
import { getSchoolExportData } from '../api/network_backend';

const safe = (s, f = 'project') =>
  String(s ?? '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim().slice(0, 120) || f;

const fullUrl = (u) =>
  /^https?:\/\//i.test(u) ? u : `${API_BASE_URL}${u.startsWith('/') ? '' : '/'}${u}`;

const extOf = (u, d = '.jpg') =>
  (u.split('?')[0].match(/\.(jpe?g|png|gif|webp|bmp)$/i)?.[0] || d).toLowerCase();

export async function exportOnlineProjectToFolder(schoolId, onProgress = () => {}) {
  const el = window.electron;
  if (!el?.selectOutputFolder || !el?.writeExportFile || !el?.ensureJpegExportDir) {
    throw new Error(
      'Export requires a full app restart (Electron preload update). Quit and run npm run dev again.',
    );
  }
  const pick = await el.selectOutputFolder();
  if (!pick?.success) return { cancelled: true };

  onProgress('Loading data...');
  const data = await getSchoolExportData(schoolId);
  const name = safe(data.school?.schoolName);

  const dirRes = await el.ensureJpegExportDir({
    parentFolderPath: pick.folderPath,
    subfolderName: name,
  });
  if (!dirRes.success) throw new Error(dirRes.error);
  const dir = dirRes.folderPath;

  // Excel (same columns as upload)
  const ws = XLSX.utils.json_to_sheet(data.rows, { header: data.columns });
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Dataset');
  const excelWrite = await el.writeExportFile({
    directoryPath: dir,
    filename: `${name}.xlsx`,
    dataBytes: new Uint8Array(XLSX.write(wb, { bookType: 'xlsx', type: 'array' })),
  });
  if (excelWrite && excelWrite.success === false) {
    throw new Error(excelWrite.error || 'Failed to write Excel file');
  }

  // Images
  const jobs = [];
  const colorDone = new Set();
  for (const s of data.students || []) {
    if (s.photoUrl) {
      jobs.push({
        url: fullUrl(s.photoUrl),
        filename: `${safe(s.fileKey, s._id)}${extOf(s.photoUrl)}`,
      });
    }
    if (s.colorCodePhotoUrl && s.colorCodeKey && !colorDone.has(s.colorCodeKey)) {
      colorDone.add(s.colorCodeKey);
      jobs.push({
        url: fullUrl(s.colorCodePhotoUrl),
        filename: `${safe(s.colorCodeKey)}.png`,
      });
    }
  }

  let done = 0;
  const failed = [];
  const worker = async () => {
    while (jobs.length) {
      const j = jobs.shift();
      try {
        const r = await fetch(j.url);
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const bytes = new Uint8Array(await r.arrayBuffer());
        const writeRes = await el.writeExportFile({
          directoryPath: dir,
          filename: j.filename,
          dataBytes: bytes,
        });
        if (writeRes && writeRes.success === false) {
          throw new Error(writeRes.error || 'Write failed');
        }
      } catch (e) {
        failed.push(j.filename);
      }
      onProgress(`Images: ${++done}`);
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
  await el.openFolder?.(dir);
  return { success: true, folderPath: dir, failed };
}
