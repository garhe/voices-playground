import ExcelJS from 'exceljs';
import { scriptFileRows, scriptFileText, type GeneratedScript, type ScriptExportFormat, type ScriptIdSettings } from '../shared/scriptGeneration.js';
import { recordingScriptTable, recordingScriptText, type RecordingScript } from '../shared/recordingScript.js';
import { spontaneousPlanRows, spontaneousPlanText, type SpontaneousPlan } from '../shared/spontaneousRecording.js';

async function workbookBytes(name: string, rows: (string | number)[][], widths: number[], ...contentColumns: number[]) {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 1 }] });
  sheet.addRows(rows);
  widths.forEach((width, index) => { sheet.getColumn(index + 1).width = width; });
  for (const column of contentColumns) sheet.getColumn(column).alignment = { wrapText: true, vertical: 'top' };
  sheet.getRow(1).font = { bold: true };
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

export async function scriptExportBytes(script: GeneratedScript, speakers: 1 | 2, format?: ScriptExportFormat, ids?: ScriptIdSettings) {
  return format === 'xlsx'
    ? workbookBytes('Script', [['ID', 'Content'], ...scriptFileRows(script, speakers, ids)], [25, 86], 2)
    : Buffer.from(scriptFileText(script, speakers, ids), 'utf8');
}

export async function recordingExportBytes(script: RecordingScript, recordedRole: string, format?: ScriptExportFormat) {
  return format === 'txt'
    ? Buffer.from(recordingScriptText(script, recordedRole), 'utf8')
    : workbookBytes('Recording script', recordingScriptTable(script, recordedRole), [24, 42, 8, 16, 86, 28, 12], 5);
}

export function spontaneousExportBytes(plan: SpontaneousPlan, format: ScriptExportFormat) {
  return format === 'txt'
    ? Buffer.from(spontaneousPlanText(plan), 'utf8')
    : workbookBytes('Topic guide', spontaneousPlanRows(plan, '\n'), [36, 90], 1, 2);
}
