import { execFile } from 'node:child_process';

const MAX_PDF_TEXT = 2 * 1024 * 1024;
const TIMEOUT_MS = 10_000;

const jxaExtract = [
  'ObjC.import("PDFKit");',
  'ObjC.import("Foundation");',
  'function run(argv) {',
  '  var url = $.NSURL.fileURLWithPath(argv[0]);',
  '  var doc = $.PDFDocument.alloc.initWithURL(url);',
  '  if (!doc || doc.isNil()) return "";',
  '  var s = doc.string;',
  '  return s && !s.isNil() ? ObjC.unwrap(s) : "";',
  '}',
].join('\n');

function execText(file: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: MAX_PDF_TEXT }, (error, stdout) => {
      if (error) return resolve(null);
      const text = stdout.trim();
      resolve(text ? text.slice(0, MAX_PDF_TEXT) : null);
    });
  });
}

/**
 * Extracts plain text from a PDF file using `pdftotext` (poppler) when available,
 * falling back to macOS built-in PDFKit via JXA so no extra install is needed.
 * Never throws; returns null when extraction fails or the PDF has no selectable text.
 */
export async function extractPdfText(pdfPath: string): Promise<string | null> {
  const poppler = await execText('pdftotext', ['-enc', 'UTF-8', '-layout', '--', pdfPath, '-']);
  if (poppler) return poppler;
  if (process.platform === 'darwin') {
    return execText('osascript', ['-l', 'JavaScript', '-e', jxaExtract, '--', pdfPath]);
  }
  return null;
}
