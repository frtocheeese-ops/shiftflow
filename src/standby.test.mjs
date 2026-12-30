// Testy dočasné sekce Pohotovost a výpomoc L2 a exportu do Excelu.
import { test } from "node:test";
import assert from "node:assert/strict";
import ExcelJS from "exceljs";
import { SLOTS, monthDays, monthKey, shiftMonth, monthLabel, coverage, conflicts, countsByPerson } from "./standby.js";
import { buildStandbyWorkbook } from "./standby-export.js";

test("měsíc: všechny dny včetně víkendů a svátků, přechody přes rok", () => {
  assert.equal(monthDays("2027-02").length, 28);
  const dec = monthDays("2026-12");
  assert.equal(dec.length, 31);
  assert.deepEqual(dec.find(d => d.iso === "2026-12-26"), { iso: "2026-12-26", day: 26, wd: "So", weekend: true, holiday: dec.find(d => d.iso === "2026-12-26").holiday });
  assert.ok(dec.find(d => d.iso === "2026-12-24").holiday, "Štědrý den je svátek");
  assert.equal(shiftMonth("2026-12", 1), "2027-01"); assert.equal(shiftMonth("2027-01", -1), "2026-12");
  assert.equal(monthKey(new Date(2026, 11, 30)), "2026-12"); assert.equal(monthLabel("2027-01"), "Leden 2027");
});

test("pokrytí: 3 místa denně, počítá prázdná, volitelně od dneška", () => {
  const days = { "2026-12-30": { l2Day: "a", l2Night: "b", oncall: "c" }, "2026-12-31": { l2Day: "a" } };
  assert.deepEqual(coverage(days, "2026-12"), { total: 93, missing: 93 - 4 });
  assert.deepEqual(coverage(days, "2026-12", "2026-12-30"), { total: 6, missing: 2 });
  assert.equal(SLOTS.length, 3);
});

test("návaznost bez odpočinku: den+noc téhož dne a noc → den další den; pohotovost se nepočítá", () => {
  const c = conflicts({ "2026-12-01": { l2Day: "a", l2Night: "a" }, "2026-12-02": { l2Night: "b", oncall: "b" }, "2026-12-03": { l2Day: "b" } }, "2026-12");
  assert.ok(c.has("2026-12-01|l2Day") && c.has("2026-12-01|l2Night"));
  assert.ok(c.has("2026-12-02|l2Night") && c.has("2026-12-03|l2Day"));
  assert.ok(!c.has("2026-12-02|oncall"));
  assert.equal(conflicts({ "2026-12-01": { l2Day: "a", l2Night: "b" } }, "2026-12").size, 0);
});

test("počty služeb na člověka", () => {
  const n = countsByPerson({ "2026-12-01": { l2Day: "a", oncall: "a" }, "2026-12-02": { l2Night: "a", oncall: "b" } }, "2026-12");
  assert.deepEqual(n.a, { l2Day: 1, l2Night: 1, oncall: 1, total: 3 });
  assert.equal(n.b.total, 1);
});

test("export do Excelu: platný .xlsx, list na měsíc, jména, prázdná místa, souhrn", async () => {
  const names = { a: "Patrik Frťala", b: "Olda Stibor" };
  const buf = await buildStandbyWorkbook([
    { key: "2026-12", days: { "2026-12-30": { l2Day: "a", l2Night: "b", oncall: "b" } } },
    { key: "2027-01", days: {} },
  ], id => names[id]);
  assert.equal(Buffer.from(buf).subarray(0, 2).toString(), "PK");               // xlsx = zip
  const wb = new ExcelJS.Workbook(); await wb.xlsx.load(buf);
  assert.deepEqual(wb.worksheets.map(w => w.name), ["Prosinec 2026", "Leden 2027"]);
  const ws = wb.getWorksheet("Prosinec 2026");
  assert.match(String(ws.getCell("C1").value), /Výpomoc L2 — den \(8:00–18:00\)/);
  const r30 = ws.getRow(31);                                                     // řádek 1 = hlavička → 30. den je řádek 31
  assert.equal(r30.getCell(2).value, "St");
  assert.deepEqual([r30.getCell(3).value, r30.getCell(4).value, r30.getCell(5).value], ["Patrik Frťala", "Olda Stibor", "Olda Stibor"]);
  assert.equal(ws.getRow(2).getCell(3).fill?.fgColor?.argb, "FFFBE3E1");         // prázdné místo zvýrazněné
  const vals = []; ws.eachRow(r => vals.push(r.getCell(1).value));
  assert.ok(vals.includes("Souhrn") && vals.includes("Olda Stibor"));
});
