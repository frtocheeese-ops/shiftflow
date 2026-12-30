// Pohotovost a výpomoc L2 (dočasná sekce). Čistá logika bez Reactu a Firebase.
// Data: kolekce standby/{YYYY-MM} → { days: { "YYYY-MM-DD": { l2Day, l2Night, oncall } } } (hodnota = id člena nebo null).
// Noc se vede pod datem, kdy ZAČÍNÁ (30. 12. 18:00 – 31. 12. 8:00 = řádek 30. 12.).
import { localISO, HMAP } from "./schedule.js";

export const SLOTS = [
  { id: "l2Day", label: "Výpomoc L2 — den", short: "L2 den", time: "8:00–18:00" },
  { id: "l2Night", label: "Výpomoc L2 — noc", short: "L2 noc", time: "18:00–8:00" },
  { id: "oncall", label: "Pohotovost", short: "Pohotovost", time: "18:00–8:00" },
];
export const MONTHS = ["Leden", "Únor", "Březen", "Duben", "Květen", "Červen", "Červenec", "Srpen", "Září", "Říjen", "Listopad", "Prosinec"];
export const WD = ["Ne", "Po", "Út", "St", "Čt", "Pá", "So"];

export const monthKey = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
export const shiftMonth = (key, delta) => { const [y, m] = key.split("-").map(Number); return monthKey(new Date(y, m - 1 + delta, 1)); };
export const monthLabel = key => { const [y, m] = key.split("-").map(Number); return `${MONTHS[m - 1]} ${y}`; };

// Všechny dny měsíce (pohotovost platí každý den, i o víkendu a svátcích)
export function monthDays(key) {
  const [y, m] = key.split("-").map(Number);
  const n = new Date(y, m, 0).getDate();
  return Array.from({ length: n }, (_, i) => {
    const d = new Date(y, m - 1, i + 1); const iso = localISO(d); const dow = d.getDay();
    return { iso, day: i + 1, wd: WD[dow], weekend: dow === 0 || dow === 6, holiday: HMAP[iso] || null };
  });
}

// Počet nepokrytých míst v měsíci (volitelně jen od zadaného dne)
export function coverage(days, key, fromISO = null) {
  let total = 0, missing = 0;
  for (const d of monthDays(key)) {
    if (fromISO && d.iso < fromISO) continue;
    for (const s of SLOTS) { total++; if (!days?.[d.iso]?.[s.id]) missing++; }
  }
  return { total, missing };
}

// Návaznost bez odpočinku: stejný člověk L2 den + L2 noc téhož dne, nebo L2 noc → L2 den následujícího dne
export function conflicts(days, key) {
  const out = new Set(); const list = monthDays(key);
  list.forEach((d, i) => {
    const c = days?.[d.iso] || {};
    if (c.l2Day && c.l2Day === c.l2Night) { out.add(`${d.iso}|l2Day`); out.add(`${d.iso}|l2Night`); }
    const next = list[i + 1] && days?.[list[i + 1].iso];
    if (c.l2Night && next?.l2Day && next.l2Day === c.l2Night) { out.add(`${d.iso}|l2Night`); out.add(`${list[i + 1].iso}|l2Day`); }
  });
  return out;
}

// Kolik služeb má kdo v měsíci
export function countsByPerson(days, key) {
  const m = {};
  for (const d of monthDays(key)) for (const s of SLOTS) {
    const id = days?.[d.iso]?.[s.id]; if (!id) continue;
    const r = (m[id] = m[id] || { l2Day: 0, l2Night: 0, oncall: 0, total: 0 }); r[s.id]++; r.total++;
  }
  return m;
}
