// Export rozpisu pohotovosti a výpomoci L2 do Excelu (.xlsx).
// Načítá se dynamicky až při kliknutí na Export (exceljs je velký → samostatný soubor, appku nezpomalí).
import ExcelJS from "exceljs";
import { SLOTS, monthDays, monthLabel, countsByPerson } from "./standby.js";

const GREY = { type: "pattern", pattern: "solid", fgColor: { argb: "FFE7E7E7" } };
const EMPTY = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFBE3E1" } };
const HEAD = { type: "pattern", pattern: "solid", fgColor: { argb: "FF1B2230" } };

// months: [{ key: "2026-12", days: {...} }], nameOf: id → jméno. Vrací ArrayBuffer/Buffer.
export async function buildStandbyWorkbook(months, nameOf) {
  const wb = new ExcelJS.Workbook(); wb.creator = "Směny"; wb.created = new Date();
  for (const { key, days } of months) {
    const ws = wb.addWorksheet(monthLabel(key), { views: [{ state: "frozen", ySplit: 1 }] });
    ws.columns = [{ header: "Datum", width: 12 }, { header: "Den", width: 6 }, ...SLOTS.map(s => ({ header: `${s.label} (${s.time})`, width: 26 })), { header: "Svátek", width: 16 }];
    ws.getRow(1).eachCell(c => { c.font = { bold: true, color: { argb: "FFFFFFFF" } }; c.fill = HEAD; c.alignment = { vertical: "middle", wrapText: true }; });
    ws.getRow(1).height = 32;
    for (const d of monthDays(key)) {
      const [y, m, dd] = d.iso.split("-").map(Number);
      const row = ws.addRow([new Date(Date.UTC(y, m - 1, dd)), d.wd, ...SLOTS.map(s => (days?.[d.iso]?.[s.id] ? nameOf(days[d.iso][s.id]) : "")), d.holiday || ""]);
      row.getCell(1).numFmt = "d.m.yyyy";
      const off = d.weekend || !!d.holiday;
      row.eachCell({ includeEmpty: true }, (c, col) => {
        if (col > SLOTS.length + 3) return;
        if (col >= 3 && col <= SLOTS.length + 2 && !c.value) c.fill = EMPTY; else if (off) c.fill = GREY;
        c.border = { bottom: { style: "thin", color: { argb: "FFD0D0D0" } } };
      });
    }
    // souhrn: kolik služeb má kdo
    const cnt = countsByPerson(days, key); const ids = Object.keys(cnt).sort((a, b) => nameOf(a).localeCompare(nameOf(b), "cs"));
    ws.addRow([]);
    const h = ws.addRow(["Souhrn", "", ...SLOTS.map(s => s.short), "Celkem"]); h.font = { bold: true };
    for (const id of ids) ws.addRow([nameOf(id), "", ...SLOTS.map(s => cnt[id][s.id]), cnt[id].total]);
  }
  return wb.xlsx.writeBuffer();
}

// Prohlížeč: vytvoří soubor a spustí stažení
export async function downloadStandby(months, nameOf, filename) {
  const buf = await buildStandbyWorkbook(months, nameOf);
  const url = URL.createObjectURL(new Blob([buf], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }));
  const a = document.createElement("a"); a.href = url; a.download = filename; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}
