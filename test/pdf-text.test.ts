import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { extractPdfText } from '../src/pdf-text.ts';
import { tempFolder } from './helper.ts';

function minimalPdf(text: string): Buffer {
  const safe = text.replace(/[()\\]/g, '\\$&');
  const stream = `BT /F1 12 Tf 72 720 Td (${safe}) Tj ET`;
  const objs = [
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj',
    `4 0 obj << /Length ${Buffer.byteLength(stream)} >> stream\n${stream}\nendstream endobj`,
    '5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj',
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objs) {
    offsets.push(Buffer.byteLength(out));
    out += `${obj}\n`;
  }
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets.slice(1)) out += `${String(off).padStart(10, '0')} 00000 n \n`;
  out += `trailer << /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

test('extractPdfText reads text via poppler or macOS PDFKit without throwing', async (t) => {
  const root = tempFolder(t);
  const file = join(root, 'sample.pdf');
  writeFileSync(file, minimalPdf('Hello Protheon PDF'));
  const text = await extractPdfText(file);
  if (process.platform === 'darwin') {
    assert.ok(text && text.includes('Hello Protheon PDF'), `Expected PDF text, got: ${text}`);
  }

  const bad = join(root, 'invalid.pdf');
  writeFileSync(bad, 'not a pdf');
  assert.equal(await extractPdfText(bad), null);
});
