// Pohotovost a výpomoc L2 (dočasná sekce). Zapisovat smí každý člen; admin sekci může skrýt.
import { Btn, Card } from "../ui";
import { localISO } from "../schedule";
import { SLOTS, monthDays, monthLabel, coverage, conflicts, countsByPerson } from "../standby";

const short = n => { const p = String(n || "").trim().split(/\s+/); return p.length > 1 ? p[p.length - 1] : p[0]; };

export default function StandbyView({ monthKey, days = {}, team = [], isA = false, busy = false, denied = false, onPrev, onNext, onToday, onAssign, onExport, onHide }) {
  const list = monthDays(monthKey);
  const today = localISO(new Date());
  const cov = coverage(days, monthKey, today.slice(0, 7) === monthKey ? today : null);
  const conf = conflicts(days, monthKey);
  const cnt = countsByPerson(days, monthKey);
  const nameOf = id => team.find(t => t.id === id)?.name || "?";
  const th = { padding: "8px 6px", fontSize: 12, color: "var(--tx3)", fontWeight: 600, textAlign: "left", borderBottom: "1px solid var(--brd2)", fontFamily: "var(--font-head)", textTransform: "uppercase", letterSpacing: .5 };
  return <div>
    <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 12, marginBottom: 12 }}>
      <div>
        <div style={{ fontSize: 20, fontWeight: 600, color: "var(--w)", fontFamily: "var(--font-head)", textTransform: "uppercase", letterSpacing: 2 }}>Pohotovost a L2</div>
        <div style={{ fontSize: 12, color: "var(--tx3)" }}>Dočasná sekce · zapisovat může každý · noc se vede pod dnem, kdy začíná</div>
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
        <button aria-label="Předchozí měsíc" onClick={onPrev} style={{ background: "none", border: "1px solid var(--brd2)", color: "var(--tx2)", width: 36, height: 36, cursor: "pointer" }}>‹</button>
        <button onClick={onToday} style={{ background: "none", border: "1px solid var(--brd2)", color: "var(--w)", minWidth: 130, height: 36, cursor: "pointer", fontFamily: "var(--font-mono)" }}>{monthLabel(monthKey)}</button>
        <button aria-label="Další měsíc" onClick={onNext} style={{ background: "none", border: "1px solid var(--brd2)", color: "var(--tx2)", width: 36, height: 36, cursor: "pointer" }}>›</button>
      </div>
    </div>

    {denied && <div role="alert" style={{ padding: "12px 14px", marginBottom: 14, border: "1px solid var(--red)", color: "var(--tx)", fontSize: 14, lineHeight: 1.5 }}>
      <strong style={{ color: "var(--red)" }}>Databáze tuto sekci zatím nepovoluje, výběr by se neuložil.</strong>{" "}
      {isA ? "Ve Firebase konzoli (Firestore → Pravidla) je potřeba publikovat aktuální obsah souboru firestore.rules. Potom stránku obnov." : "Dej prosím vědět adminovi."}
    </div>}

    <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center", marginBottom: 14 }}>
      <span style={{ padding: "6px 10px", fontSize: 13, border: `1px solid ${cov.missing ? "var(--red)" : "var(--grn)"}`, color: cov.missing ? "var(--red)" : "var(--grn)" }}>
        {cov.missing ? `Nepokryto ${cov.missing} z ${cov.total}${today.slice(0, 7) === monthKey ? " (od dneška)" : ""}` : "Vše pokryto ✓"}
      </span>
      {conf.size > 0 && <span style={{ padding: "6px 10px", fontSize: 13, border: "1px solid var(--amb)", color: "var(--amb)" }}>⚠ Služby bez odpočinku: {conf.size / 2}</span>}
      <span style={{ flex: 1 }} />
      <Btn small disabled={busy} onClick={() => onExport("month")}>⤓ Excel — měsíc</Btn>
      <Btn small disabled={busy} onClick={() => onExport("year")}>⤓ Excel — celý rok</Btn>
      {isA && <Btn small danger onClick={onHide}>Skrýt sekci</Btn>}
    </div>

    <Card style={{ padding: 0, overflowX: "auto", marginBottom: 16 }}>
      <table style={{ width: "100%", borderCollapse: "collapse", minWidth: 340 }}>
        <thead><tr><th style={{ ...th, width: 62 }}>Den</th>{SLOTS.map(s => <th key={s.id} style={th}>{s.short}<div style={{ fontSize: 10, fontWeight: 400, textTransform: "none", letterSpacing: 0 }}>{s.time}</div></th>)}</tr></thead>
        <tbody>{list.map(d => {
          const off = d.weekend || !!d.holiday; const past = d.iso < today; const isToday = d.iso === today;
          return <tr key={d.iso} data-iso={d.iso} style={{ background: isToday ? "var(--adim)" : off ? "var(--bg3)" : "transparent", opacity: past ? .55 : 1 }}>
            <td title={d.holiday || undefined} style={{ padding: "4px 6px", borderBottom: "1px solid var(--brd)", fontFamily: "var(--font-mono)", fontSize: 13, color: off ? "var(--tx3)" : "var(--tx)", whiteSpace: "nowrap" }}>{d.wd} {d.day}.{d.holiday ? " ★" : ""}</td>
            {SLOTS.map(s => {
              const v = days?.[d.iso]?.[s.id] || ""; const bad = conf.has(`${d.iso}|${s.id}`);
              return <td key={s.id} style={{ padding: "3px 4px", borderBottom: "1px solid var(--brd)" }}>
                <select aria-label={`${s.label} ${d.day}. ${monthLabel(monthKey)}`} value={v} disabled={denied} onChange={e => onAssign(d.iso, s.id, e.target.value || null)}
                  title={bad ? "Stejný člověk bez odpočinku (navazující služba)" : undefined}
                  style={{ width: "100%", minHeight: 36, padding: "4px 6px", fontSize: 14, background: "var(--bg)", color: v ? "var(--tx)" : "var(--tx3)", fontFamily: "var(--font-body)",
                    border: `1px ${v ? "solid" : "dashed"} ${bad ? "var(--amb)" : v ? "var(--brd2)" : "var(--red)"}` }}>
                  <option value="">—</option>
                  {team.map(t => <option key={t.id} value={t.id}>{short(t.name)}</option>)}
                </select>
              </td>;
            })}
          </tr>;
        })}</tbody>
      </table>
    </Card>

    {Object.keys(cnt).length > 0 && <Card>
      <div style={{ fontSize: 14, fontWeight: 600, color: "var(--tx2)", textTransform: "uppercase", letterSpacing: 1, marginBottom: 10, fontFamily: "var(--font-head)" }}>Kolik služeb má kdo ({monthLabel(monthKey)})</div>
      <table style={{ width: "100%", borderCollapse: "collapse" }}>
        <thead><tr><th style={th}>Člen</th>{SLOTS.map(s => <th key={s.id} style={{ ...th, textAlign: "center" }}>{s.short}</th>)}<th style={{ ...th, textAlign: "center" }}>Celkem</th></tr></thead>
        <tbody>{Object.keys(cnt).sort((a, b) => nameOf(a).localeCompare(nameOf(b), "cs")).map(id => <tr key={id}>
          <td style={{ padding: "6px", borderBottom: "1px solid var(--brd)", color: "var(--tx)" }}>{nameOf(id)}</td>
          {SLOTS.map(s => <td key={s.id} style={{ padding: "6px", borderBottom: "1px solid var(--brd)", textAlign: "center", fontFamily: "var(--font-mono)", color: "var(--tx)" }}>{cnt[id][s.id]}</td>)}
          <td style={{ padding: "6px", borderBottom: "1px solid var(--brd)", textAlign: "center", fontFamily: "var(--font-mono)", fontWeight: 700, color: "var(--w)" }}>{cnt[id].total}</td>
        </tr>)}</tbody>
      </table>
    </Card>}
  </div>;
}
