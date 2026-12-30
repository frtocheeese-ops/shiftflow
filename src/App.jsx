import { useState, useEffect, useMemo, useRef } from "react";
import { auth, db, getMsg } from "./firebase";
import { createUserWithEmailAndPassword, signInWithEmailAndPassword, signOut, onAuthStateChanged, updateProfile, sendPasswordResetEmail, updatePassword } from "firebase/auth";
import { doc, getDoc, setDoc, updateDoc, deleteDoc, addDoc, collection, onSnapshot, runTransaction, increment, query, where } from "firebase/firestore";
import { getToken, onMessage } from "firebase/messaging";

import {
  SHIFTS, DAYS, DAYS_F, ABS, EVTS, HMAP,
  dc, uid, getMon, localISO, wKey, fmtW,
  buildDef, isFullAbs, rotIsSwapped, applyRotations, withDefaults,
  RULE_DEFAULTS, dayStats, analyzeWeek,
  applyAlt, altLabel, fsKey,
  computeFairness, fmtDate, todayIdx, isTd,
} from "./schedule";
import StatsView from "./views/StatsView";
import LogView from "./views/LogView";
import SwapsView from "./views/SwapsView";
import DefaultsView from "./views/DefaultsView";
import PeopleView from "./views/PeopleView";
import SettingsView from "./views/SettingsView";
import PendingView from "./views/PendingView";
import ProposalsView from "./views/ProposalsView";
import StandbyView from "./views/StandbyView";
import { monthKey as sbMonthKey, shiftMonth } from "./standby";
import { SKINS, skinOf } from "./skins";
import ScheduleView from "./views/ScheduleView";
import { Badge, Btn, Input, Sel, Toggle, Modal, Card, RANK_TIERS, rankOf, HALF_LBL, HalfTag, RankBadge, SkinList } from "./ui";

// Diagnostika listenerů: stav každého naslouchání do window.__sfListen (čte ho páteční bot).
// Dřív se chyba listeneru (např. chybějící oprávnění) potichu ztratila a data prostě chyběla.
const noteListen = (name, err) => { try { window.__sfListen = { ...(window.__sfListen || {}), [name]: err ? `error:${err.code || err.message}` : "ok" }; if (err) console.error(`Listener ${name} selhal:`, err); } catch { } };
const AE = "admin@shiftflow.app"; // admin se přihlašuje svým skutečným heslem (žádné heslo v kódu)

function getWeekDates(wo) { const d = new Date(); d.setDate(d.getDate() + wo * 7); const mon = getMon(d); return DAYS.map((_, i) => { const x = new Date(mon); x.setDate(mon.getDate() + i); return localISO(x); }); }
const GAS = import.meta.env.VITE_GAS_URL;
// E-mailový relay přijme jen požadavek s platným přihlášením schváleného člena (ověří ho u Firestore)
async function callGAS(a, d) { if (!GAS) return; try { const idToken = await auth.currentUser?.getIdToken(); await fetch(GAS, { method: "POST", headers: { "Content-Type": "text/plain" }, body: JSON.stringify({ action: a, data: d, idToken }) }); } catch { } }
async function initPush(u) { try { const m = await getMsg(); if (!m) return; if ((await Notification.requestPermission()) !== "granted") return; const v = import.meta.env.VITE_FIREBASE_VAPID_KEY; if (!v) return; const t = await getToken(m, { vapidKey: v }); await updateDoc(doc(db, "users", u), { fcmToken: t }); onMessage(m, p => { if (p.notification) new Notification(p.notification.title || "SF", { body: p.notification.body, icon: "/icon-192.png" }); }); } catch { } }

/* ═══ GOOGLE CALENDAR ═══ */
const GCAL_CLIENT_ID = import.meta.env.VITE_GOOGLE_CLIENT_ID || "";
const GCAL_SCOPES = "https://www.googleapis.com/auth/calendar.events";

function loadGIS() {
  return new Promise(resolve => {
    if (window.google?.accounts?.oauth2) return resolve();
    const s = document.createElement("script");
    s.src = "https://accounts.google.com/gsi/client";
    s.onload = () => resolve();
    s.onerror = () => resolve();
    document.head.appendChild(s);
  });
}

async function gcalAuth() {
  await loadGIS();
  if (!window.google?.accounts?.oauth2 || !GCAL_CLIENT_ID) return null;
  return new Promise((resolve) => {
    const client = window.google.accounts.oauth2.initTokenClient({
      client_id: GCAL_CLIENT_ID,
      scope: GCAL_SCOPES,
      callback: (resp) => {
        if (resp.access_token) {
          const tokenData = { token: resp.access_token, expires: Date.now() + (resp.expires_in || 3600) * 1000 };
          localStorage.setItem("sf_gcal_token", JSON.stringify(tokenData));
          resolve(tokenData);
        } else resolve(null);
      },
    });
    client.requestAccessToken();
  });
}

function getGcalToken() {
  try { const d = JSON.parse(localStorage.getItem("sf_gcal_token")); if (d && d.expires > Date.now() + 60000) return d.token; } catch { }
  return null;
}

async function gcalRequest(method, path, body) {
  let token = getGcalToken();
  if (!token) { const d = await gcalAuth(); token = d?.token; }
  if (!token) return null;
  const url = `https://www.googleapis.com/calendar/v3${path}`;
  const opts = { method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" } };
  if (body) opts.body = JSON.stringify(body);
  try { const r = await fetch(url, opts); if (r.ok) return r.status === 204 ? {} : r.json(); if (r.status === 401) { localStorage.removeItem("sf_gcal_token"); return null; } return null; } catch { return null; }
}

// Sync one week of shifts to Google Calendar
// Build events list from schedule for one week — used by week + range sync
function buildWeekEvents(userId, weekDates, schedule, employees, absences) {
  const emp = employees.find(e => e.id === userId);
  if (!emp) return [];
  const events = [];
  for (let i = 0; i < 5; i++) {
    const day = DAYS[i];
    const date = weekDates[i];
    const absKey = `${userId}__${day}`;
    if (absences[absKey] && !String(absences[absKey]).startsWith("half_")) {
      const absType = ABS.find(a => a.id === absences[absKey]);
      // For absence end date in all-day event, end must be next day
      const endDate = new Date(date + "T00:00:00"); endDate.setDate(endDate.getDate() + 1);
      const endStr = `${endDate.getFullYear()}-${String(endDate.getMonth() + 1).padStart(2, "0")}-${String(endDate.getDate()).padStart(2, "0")}`;
      events.push({
        summary: `${absType?.icon || "📋"} ${absType?.label || "Nepřítomnost"} — ShiftFlow`,
        description: `[ShiftFlow] ${absType?.label}`,
        start: { date },
        end: { date: endStr },
        colorId: "11",
        extendedProperties: { private: { shiftflow: "1", sfUser: userId } },
      });
      continue;
    }
    for (const shift of SHIFTS) {
      const entry = schedule?.[day]?.[shift]?.find(e => e.empId === userId);
      if (entry) {
        const endH = parseInt(shift.split(":")[0]) + 8;
        const hoLabel = entry.ho ? " 🏠 HO" : "";
        const hAbs = entry.halfAbs ? ABS.find(a => a.id === entry.halfAbs) : null;
        const hLabel = hAbs ? ` · ${hAbs.icon} ${entry.halfPart === "second" ? "2. půle" : "1. půle"}` : "";
        events.push({
          summary: `${shift} Směna${hoLabel}${hLabel} — ShiftFlow`,
          description: `[ShiftFlow] ${shift}${hoLabel}${hLabel}`,
          start: { dateTime: `${date}T${shift}:00`, timeZone: "Europe/Prague" },
          end: { dateTime: `${date}T${String(endH).padStart(2, "0")}:00:00`, timeZone: "Europe/Prague" },
          colorId: entry.ho ? "10" : "9",
          extendedProperties: { private: { shiftflow: "1", sfUser: userId } },
        });
        break;
      }
    }
  }
  return events;
}

// Generate week dates from Monday ISO string
function weekDatesFromMonday(mondayISO) {
  const start = new Date(mondayISO + "T00:00:00");
  const dates = [];
  for (let i = 0; i < 5; i++) {
    const d = new Date(start); d.setDate(start.getDate() + i);
    dates.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`);
  }
  return dates;
}

// Get all Monday ISOs for `weeks` weeks starting from offset relative to today
function getMondaysForRange(weeksAhead = 52, weeksBack = 0) {
  const today = new Date();
  const dy = today.getDay();
  const currentMon = new Date(today);
  currentMon.setDate(today.getDate() - dy + (dy === 0 ? -6 : 1));
  currentMon.setHours(0, 0, 0, 0);
  const mondays = [];
  for (let w = -weeksBack; w < weeksAhead; w++) {
    const m = new Date(currentMon);
    m.setDate(currentMon.getDate() + w * 7);
    mondays.push(`${m.getFullYear()}-${String(m.getMonth() + 1).padStart(2, "0")}-${String(m.getDate()).padStart(2, "0")}`);
  }
  return mondays;
}

// Sync ONE week (in-memory data already provided)
// Všechny GCal synchronizace jedou přes jednu frontu — dvě souběžné (např. dvě rychlé
// editace po sobě) by si jinak vzájemně proložily mazání a vytváření → duplicity.
let _gcalChain = Promise.resolve();
const gcalSerial = job => { const p = _gcalChain.then(job, job); _gcalChain = p.catch(() => { }); return p; };

// Spolehlivě smaže VŠECHNY ShiftFlow události v rozsahu — nezávisle na Google full-text indexu.
// Načte vše v okně (stránkovaně) a maže podle značky / textu / názvu → odstraní i staré a duplicitní.
async function clearShiftFlowEvents(timeMin, timeMax, userId) {
  let pageToken = null, deleted = 0, guard = 0;
  do {
    const url = `/calendars/primary/events?timeMin=${encodeURIComponent(timeMin)}&timeMax=${encodeURIComponent(timeMax)}&singleEvents=true&maxResults=2500&showDeleted=false${pageToken ? `&pageToken=${pageToken}` : ""}`;
    const res = await gcalRequest("GET", url);
    if (res?.items) {
      for (const ev of res.items) {
        const p = ev.extendedProperties?.private || {};
        const isSF = p.shiftflow === "1" || ev.description?.includes("[ShiftFlow]") || ev.summary?.includes("ShiftFlow");
        const mine = !userId || !p.sfUser || p.sfUser === userId; // starší události bez značky smažeme také
        if (isSF && mine) { try { await gcalRequest("DELETE", `/calendars/primary/events/${ev.id}`); deleted++; await new Promise(r => setTimeout(r, 60)); } catch { } }
      }
    }
    pageToken = res?.nextPageToken;
  } while (pageToken && ++guard < 30);
  return deleted;
}

function syncWeekToGCal(userId, weekDates, schedule, employees, absences, weekKey, rotations, intake, intakeAllow) {
  return gcalSerial(() => _syncWeekCore(userId, weekDates, withDefaults(schedule, absences, employees, weekKey || (weekDates && weekDates[0]), rotations, intake, intakeAllow), employees, absences));
}
async function _syncWeekCore(userId, weekDates, schedule, employees, absences) {
  const emp = employees.find(e => e.id === userId);
  if (!emp) return { ok: false, msg: "Profil nenalezen" };
  const timeMin = weekDates[0] + "T00:00:00+02:00";
  const timeMax = weekDates[4] + "T23:59:59+02:00";
  const deleted = await clearShiftFlowEvents(timeMin, timeMax, userId);
  const events = buildWeekEvents(userId, weekDates, schedule, employees, absences);
  for (const evt of events) await gcalRequest("POST", "/calendars/primary/events", evt);
  return { ok: true, msg: `Synchronizováno: ${events.length} událostí (smazáno ${deleted} starých)` };
}

// Sync FULL RANGE (default: 52 weeks ahead) — fetches each week from Firestore
function syncRangeToGCal(userId, employees, db, weeksAhead = 52, onProgress, rotations) {
  return gcalSerial(() => _syncRangeCore(userId, employees, db, weeksAhead, onProgress, rotations));
}
async function _syncRangeCore(userId, employees, db, weeksAhead = 52, onProgress, rotations) {
  const { doc, getDoc } = await import("firebase/firestore");
  const emp = employees.find(e => e.id === userId);
  if (!emp) return { ok: false, msg: "Profil nenalezen" };
  const mondays = getMondaysForRange(weeksAhead, 0);

  // Step 1: Delete ALL existing ShiftFlow events in the range (spolehlivě, bez závislosti na q-indexu)
  const startStr = mondays[0] + "T00:00:00+02:00";
  const endDate = weekDatesFromMonday(mondays[mondays.length - 1])[4];
  const endStr = endDate + "T23:59:59+02:00";
  const deleted = await clearShiftFlowEvents(startStr, endStr, userId);

  if (onProgress) onProgress(`Smazáno ${deleted} starých událostí, vytvářím nové...`);

  // Step 2: For each week, fetch from Firestore + create events
  let created = 0;
  for (let wi = 0; wi < mondays.length; wi++) {
    const monISO = mondays[wi];
    const weekDates = weekDatesFromMonday(monISO);
    let weekData = null;
    try {
      const snap = await getDoc(doc(db, "schedules", monISO));
      if (snap.exists()) weekData = snap.data();
    } catch { }
    // Efektivní rozvrh = přesně to, co vidí appka (stálý rozvrh + rotace + nový kolega)
    const absences = weekData?.absences || {};
    const schedule = withDefaults(weekData?.entries || null, absences, employees, monISO, rotations, weekData?.intake, weekData?.intakeAllow);
    const events = buildWeekEvents(userId, weekDates, schedule, employees, absences);
    for (const evt of events) {
      await gcalRequest("POST", "/calendars/primary/events", evt);
      created++;
    }
    if (onProgress && wi % 4 === 0) onProgress(`Týden ${wi + 1}/${mondays.length} — ${created} událostí`);
  }
  return { ok: true, msg: `Synchronizováno ${created} událostí v ${mondays.length} týdnech (smazáno ${deleted} starých)` };
}
// Firestore-safe key: no dots, slashes or special chars

/* ═══ CSS ═══ */
const CSS = `
@import url('https://fonts.googleapis.com/css2?family=Barlow+Condensed:wght@300;400;500;600;700&family=Barlow:wght@300;400;500;600&family=IBM+Plex+Mono:wght@400;500&display=swap');
:root{--pulse:rgba(212,120,32,.4);--font-body:'Barlow',sans-serif;--font-head:'Barlow Condensed',sans-serif;--font-mono:'IBM Plex Mono',monospace}
:root,[data-theme="light"]{
  --bg:#bec4d0;--bg2:rgba(210,215,225,.45);--bg3:rgba(200,208,222,.35);--bg4:rgba(190,198,215,.48);
  --panel:rgba(215,220,230,.65);--card:rgba(220,225,235,.42);--card-h:rgba(210,218,230,.6);
  --brd:rgba(50,60,85,.22);--brd2:rgba(40,50,75,.35);--bt:rgba(35,45,70,.45);
  --tx:#2e3440;--tx2:#555e70;--tx3:#7a8290;--w:#1a1e28;
  --acc:#3a4558;--acc2:#d47820;--acc3:#c05828;--adim:rgba(212,120,32,.1);--abrd:rgba(212,120,32,.32);
  --l1:#5050d0;--sd:#2878a8;--red:#b83030;--grn:#388040;--amb:#c87020;
  --sel:#2e3848;--stx:#e8eaf0;--blur:blur(24px);--glass:rgba(215,220,230,.65);
  --sheen:linear-gradient(135deg,rgba(255,255,255,.28) 0%,rgba(255,255,255,.02) 38%,rgba(255,255,255,.07) 65%,rgba(255,255,255,.20) 100%);
  --grid:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='200' height='200'%3E%3Cdefs%3E%3Cpattern id='g' width='40' height='40' patternUnits='userSpaceOnUse'%3E%3Cpath d='M40 0H0v40' fill='none' stroke='rgba(80,90,120,.06)' stroke-width='.5'/%3E%3Ccircle cx='0' cy='0' r='.8' fill='rgba(80,90,120,.05)'/%3E%3C/pattern%3E%3C/defs%3E%3Crect width='200' height='200' fill='url(%23g)'/%3E%3C/svg%3E");
  --moon:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='800' height='800'%3E%3Cfilter id='n'%3E%3CfeTurbulence baseFrequency='.012' numOctaves='8' seed='3' type='fractalNoise'/%3E%3CfeColorMatrix type='saturate' values='0'/%3E%3CfeComponentTransfer%3E%3CfeFuncR type='linear' slope='.18' intercept='.68'/%3E%3CfeFuncG type='linear' slope='.18' intercept='.7'/%3E%3CfeFuncB type='linear' slope='.18' intercept='.76'/%3E%3C/feComponentTransfer%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)'/%3E%3Ccircle cx='120' cy='180' r='45' fill='rgba(0,0,0,.06)'/%3E%3Ccircle cx='380' cy='100' r='70' fill='rgba(0,0,0,.05)'/%3E%3Ccircle cx='550' cy='300' r='85' fill='rgba(0,0,0,.045)'/%3E%3C/svg%3E");
}
[data-theme="dark"]{
  --bg:#0c0c12;--bg2:rgba(18,18,28,.85);--bg3:rgba(24,24,36,.8);--bg4:rgba(30,30,44,.8);
  --panel:rgba(16,16,26,.88);--card:rgba(20,20,32,.7);--card-h:rgba(28,28,42,.8);
  --brd:rgba(255,255,255,.08);--brd2:rgba(255,255,255,.12);--bt:rgba(255,255,255,.14);
  --tx:#c0c4d0;--tx2:#7880a0;--tx3:#4a5070;--w:#e8eaf0;
  --acc:#7b8fad;--acc2:#d47820;--acc3:#c05828;--adim:rgba(212,120,32,.12);--abrd:rgba(212,120,32,.3);
  --l1:#7c7cf5;--sd:#50a0d0;--red:#c04040;--grn:#50a060;--amb:#c87020;
  --sel:rgba(123,143,173,.15);--stx:#e8eaf0;--blur:blur(16px);--glass:rgba(16,16,26,.82);
  --sheen:linear-gradient(135deg,rgba(255,255,255,.06) 0%,transparent 50%,rgba(255,255,255,.03) 100%);
  --grid:none;--moon:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='800' height='800'%3E%3Crect width='800' height='800' fill='%23060610'/%3E%3Cdefs%3E%3CradialGradient id='n1' cx='.3' cy='.4' r='.5'%3E%3Cstop offset='0' stop-color='rgba(40,50,100,.12)'/%3E%3Cstop offset='1' stop-color='transparent'/%3E%3C/radialGradient%3E%3CradialGradient id='n2' cx='.7' cy='.6' r='.4'%3E%3Cstop offset='0' stop-color='rgba(80,40,60,.08)'/%3E%3Cstop offset='1' stop-color='transparent'/%3E%3C/radialGradient%3E%3C/defs%3E%3Crect width='800' height='800' fill='url(%23n1)'/%3E%3Crect width='800' height='800' fill='url(%23n2)'/%3E%3Ccircle cx='65' cy='90' r='1.2' fill='rgba(255,255,255,.6)'/%3E%3Ccircle cx='180' cy='40' r='.5' fill='rgba(255,255,255,.3)'/%3E%3Ccircle cx='310' cy='120' r='1.4' fill='rgba(255,255,255,.55)'/%3E%3Ccircle cx='450' cy='60' r='.7' fill='rgba(255,255,255,.4)'/%3E%3Ccircle cx='590' cy='130' r='1' fill='rgba(255,255,255,.45)'/%3E%3Ccircle cx='720' cy='50' r='.6' fill='rgba(255,255,255,.35)'/%3E%3Ccircle cx='100' cy='220' r='.8' fill='rgba(255,255,255,.5)'/%3E%3Ccircle cx='240' cy='190' r='1.1' fill='rgba(255,255,255,.4)'/%3E%3Ccircle cx='370' cy='250' r='.6' fill='rgba(255,255,255,.55)'/%3E%3Ccircle cx='520' cy='200' r='1.3' fill='rgba(255,255,255,.35)'/%3E%3Ccircle cx='660' cy='240' r='.9' fill='rgba(255,255,255,.45)'/%3E%3Ccircle cx='780' cy='180' r='.5' fill='rgba(255,255,255,.3)'/%3E%3Ccircle cx='50' cy='350' r='1' fill='rgba(255,255,255,.5)'/%3E%3Ccircle cx='150' cy='380' r='.7' fill='rgba(255,255,255,.35)'/%3E%3Ccircle cx='280' cy='330' r='1.2' fill='rgba(255,255,255,.45)'/%3E%3Ccircle cx='410' cy='370' r='.8' fill='rgba(255,255,255,.5)'/%3E%3Ccircle cx='550' cy='340' r='1.5' fill='rgba(255,255,255,.3)'/%3E%3Ccircle cx='680' cy='390' r='.6' fill='rgba(255,255,255,.4)'/%3E%3Ccircle cx='750' cy='320' r='1.1' fill='rgba(255,255,255,.35)'/%3E%3Ccircle cx='90' cy='480' r='.9' fill='rgba(255,255,255,.45)'/%3E%3Ccircle cx='210' cy='510' r='1.3' fill='rgba(255,255,255,.4)'/%3E%3Ccircle cx='340' cy='460' r='.7' fill='rgba(255,255,255,.5)'/%3E%3Ccircle cx='470' cy='520' r='1' fill='rgba(255,255,255,.35)'/%3E%3Ccircle cx='600' cy='480' r='.8' fill='rgba(255,255,255,.45)'/%3E%3Ccircle cx='730' cy='510' r='1.2' fill='rgba(255,255,255,.3)'/%3E%3Ccircle cx='130' cy='620' r='1.1' fill='rgba(255,255,255,.4)'/%3E%3Ccircle cx='260' cy='650' r='.6' fill='rgba(255,255,255,.5)'/%3E%3Ccircle cx='400' cy='600' r='1.4' fill='rgba(255,255,255,.35)'/%3E%3Ccircle cx='530' cy='660' r='.9' fill='rgba(255,255,255,.45)'/%3E%3Ccircle cx='670' cy='620' r='.7' fill='rgba(255,255,255,.4)'/%3E%3Ccircle cx='770' cy='680' r='1' fill='rgba(255,255,255,.3)'/%3E%3Ccircle cx='40' cy='740' r='.8' fill='rgba(255,255,255,.45)'/%3E%3Ccircle cx='190' cy='770' r='1.2' fill='rgba(255,255,255,.35)'/%3E%3Ccircle cx='350' cy='730' r='.5' fill='rgba(255,255,255,.5)'/%3E%3Ccircle cx='500' cy='760' r='1.1' fill='rgba(255,255,255,.4)'/%3E%3Ccircle cx='640' cy='750' r='.7' fill='rgba(255,255,255,.45)'/%3E%3Ccircle cx='760' cy='780' r='1.3' fill='rgba(255,255,255,.3)'/%3E%3C/svg%3E");
}
/* ═══ SKIN: SEVER ═══ kámen, dřevo, kůže, námraza; Ringbearer CE (svolení autora) + Cinzel. Soubory v public/skins/sever/ (načtou se jen při zapnutém skinu) */
/* Ringbearer CE má v bloku interpunkce (U+2000–206F: pomlčky, „“, …, •) nakreslená PÍSMENA (pomlčka vypadá jako Ň) →
   unicode-range ho pro tento blok vypne a znaky se vezmou z dalšího písma v pořadí (Cinzel). */
@font-face{font-family:'Ringbearer CE';src:url(/skins/sever/ringbearer-ce.woff2) format('woff2');font-display:swap;unicode-range:U+0000-1FFF,U+2070-FFFF}
[data-theme="sever"]{
  --font-head:'Ringbearer CE','Cinzel',Georgia,serif;--font-body:'Alegreya Sans','Segoe UI',sans-serif;--font-mono:'Cinzel',Georgia,serif;
  --bg:#161d25;--bg2:rgba(20,27,35,.86);--bg3:rgba(26,34,43,.82);--bg4:rgba(32,42,52,.82);
  --panel:rgba(16,22,29,.90);--card:rgba(22,29,37,.74);--card-h:rgba(44,58,72,.82);
  --brd:rgba(142,163,179,.22);--brd2:rgba(142,163,179,.36);--bt:rgba(142,163,179,.42);
  --tx:#dbe4eb;--tx2:#a9b8c4;--tx3:#7f909d;--w:#f2f6f9;
  --acc:#9fb2c1;--acc2:#8fc3e6;--acc3:#6fa6cc;--adim:rgba(143,195,230,.13);--abrd:rgba(143,195,230,.38);
  --l1:#9fb2c1;--sd:#6fa6cc;--red:#d0605a;--grn:#79b888;--amb:#d8a84e;
  --sel:rgba(143,195,230,.18);--stx:#f2f6f9;--blur:blur(6px);--glass:rgba(16,22,29,.88);
  --sheen:linear-gradient(135deg,rgba(255,255,255,.05) 0%,transparent 50%,rgba(255,255,255,.03) 100%);
  --grid:none;--moon:none;
}
html[data-theme="sever"] body{background-color:#161d25;background-image:linear-gradient(rgba(12,18,25,.60),rgba(12,18,25,.74)),url(/skins/sever/kamen.webp);background-size:auto,400px auto}
html[data-theme="sever"] body::before{content:"";position:fixed;inset:0;background:url(/skins/sever/namraza.webp) center/100% 100% no-repeat;mix-blend-mode:screen;opacity:.5;pointer-events:none;z-index:0}
/* Desktop: obrázek na výšku by se roztáhl ~3× do šířky (rozmazané, deformované) → jen levý a pravý okraj v plném rozlišení; levý hned za postranním menu (200 px) */
@media(min-width:900px){html[data-theme="sever"] body::before{background:url(/skins/sever/namraza-l.webp) 200px 0/auto 100% no-repeat,url(/skins/sever/namraza-r.webp) 100% 0/auto 100% no-repeat;opacity:.42}}
html[data-theme="sever"] body::after{content:"";position:fixed;right:-90px;bottom:70px;width:380px;height:380px;background:url(/skins/sever/vlk.webp) center/contain no-repeat;opacity:.06;pointer-events:none;z-index:0}
[data-theme="sever"] .pg{background-image:linear-gradient(rgba(20,30,40,.58),rgba(12,18,24,.76)),url(/skins/sever/drevo.webp)!important;background-size:auto,420px auto!important;backdrop-filter:none!important;-webkit-backdrop-filter:none!important}
[data-theme="sever"] header.pg{position:relative;box-shadow:inset 0 -4px 0 #4a5560,0 3px 8px rgba(0,0,0,.55)}
[data-theme="sever"] header.pg::after{content:"";position:absolute;left:0;right:0;bottom:-16px;height:20px;background-image:linear-gradient(rgba(10,14,18,.12),rgba(10,14,18,.12)),url(/skins/sever/kozesina.webp);background-size:auto,180px auto;-webkit-mask-image:linear-gradient(180deg,#000 0%,#000 40%,rgba(0,0,0,.6) 70%,transparent 100%);mask-image:linear-gradient(180deg,#000 0%,#000 40%,rgba(0,0,0,.6) 70%,transparent 100%);pointer-events:none;z-index:2}
[data-theme="sever"] .gl{background-image:linear-gradient(rgba(20,26,32,.10),rgba(8,10,12,.45)),url(/skins/sever/kuze.webp)!important;background-size:auto,400px auto!important;border-color:rgba(142,163,179,.42)!important;outline:1px dashed rgba(214,190,150,.36);outline-offset:-5px;box-shadow:0 2px 6px rgba(0,0,0,.45);backdrop-filter:none!important;-webkit-backdrop-filter:none!important}
[data-theme="sever"] .ent{background-color:rgba(0,0,0,.16)}
[data-theme="sever"] ::-webkit-scrollbar-thumb{background:#5c6d7b}
/* Čitelnost: text přímo na kameni a námraze */
html[data-theme="sever"] body{text-shadow:0 1px 2px rgba(0,0,0,.65)}
@media(max-width:899px){html[data-theme="sever"] body::before{opacity:.38}}
/* Spodní menu: textové písmo (Ringbearer má vysoké tvary a v pevné výšce se usekne) */
[data-theme="sever"] .pill-lbl{font-family:var(--font-body)!important;letter-spacing:.4px!important;line-height:1.35;padding:1px 0;max-width:96px}
/* Dny jako praporce na ocelové tyči; vybraný den z pergamenu */
[data-theme="sever"] .day-pills{position:relative;padding-top:9px;gap:5px!important}
[data-theme="sever"] .day-pills::before{content:"";position:absolute;left:-4px;right:-4px;top:0;height:5px;border-radius:3px;background:linear-gradient(180deg,#9aa9b5 0%,#4a5560 45%,#2b333b 55%,#6b7884 100%);box-shadow:0 2px 3px rgba(0,0,0,.6)}
[data-theme="sever"] .day-pill{clip-path:polygon(0 0,100% 0,100% 100%,50% 88%,0 100%);border:none!important;outline:none!important;background-image:linear-gradient(rgba(14,22,30,.60),rgba(14,22,30,.78)),url(/skins/sever/drevo.webp)!important;background-size:auto,300px auto!important;padding:6px 2px 15px!important;min-height:66px!important;line-height:1.2}
[data-theme="sever"] .day-pill>div:first-child{font-size:17px;line-height:1.25}
[data-theme="sever"] .day-pill[data-sel="1"]{background-image:linear-gradient(rgba(255,255,255,.10),rgba(90,60,25,.20)),url(/skins/sever/pergamen.webp)!important;background-size:auto,240px auto!important;color:#23180e!important;text-shadow:none}
/* Vlk v medailonu na začátku hlavičky */
[data-theme="sever"] header.pg{justify-content:flex-start!important;gap:10px}
[data-theme="sever"] header.pg>:last-child{margin-left:auto}
[data-theme="sever"] header.pg::before{content:"";flex-shrink:0;width:44px;height:44px;border-radius:50%;background:url(/skins/sever/vlk.webp) center/38px no-repeat,radial-gradient(circle at 50% 40%,#3a4855,#121820);box-shadow:0 0 0 3px #7d8a95,0 0 0 5px rgba(0,0,0,.5),0 3px 8px rgba(0,0,0,.6)}
/* Římské číslice ve štítech: ocelový štít (::before) + tmavé pole s číslicí (::after), zarovnané k prvnímu jménu */
[data-theme="sever"] .shift-sec{position:relative;padding-left:62px}
[data-theme="sever"] .shift-sec::before{content:"";position:absolute;left:0;top:24px;width:52px;height:60px;clip-path:polygon(0 0,100% 0,100% 62%,50% 100%,0 62%);background:linear-gradient(155deg,rgba(255,255,255,.55),rgba(255,255,255,.05) 45%,rgba(0,0,0,.40)),url(/skins/sever/ocel.webp);background-size:auto,200px auto}
[data-theme="sever"] .shift-sec::after{content:attr(data-roman);position:absolute;left:3px;top:27px;width:46px;height:54px;clip-path:polygon(0 0,100% 0,100% 62%,50% 100%,0 62%);background:radial-gradient(circle at 50% 30%,#2c3845,#121820);color:#e6edf2;font-family:'Cinzel',Georgia,serif;font-weight:700;font-size:17px;line-height:1;text-align:center;padding-top:11px;box-sizing:border-box;text-shadow:0 1px 2px rgba(0,0,0,.8);pointer-events:none}
/* Pergamenová deska s nadpisem dne (v ostatních vzhledech skrytá) */
.day-plaque{display:none}
[data-theme="sever"] .day-plaque{display:block;position:relative;width:min(280px,80%);margin:2px auto 16px;padding:14px 18px 12px;text-align:center;border:1px solid #7a6440;text-shadow:none;box-shadow:0 3px 8px rgba(0,0,0,.55),inset 0 0 18px rgba(90,60,25,.35);background:radial-gradient(circle,#eef3f6 0,#8c9ba7 2px,#2b333b 3.5px,transparent 4px) 5px 5px/10px 10px no-repeat,radial-gradient(circle,#eef3f6 0,#8c9ba7 2px,#2b333b 3.5px,transparent 4px) calc(100% - 5px) 5px/10px 10px no-repeat,radial-gradient(circle,#eef3f6 0,#8c9ba7 2px,#2b333b 3.5px,transparent 4px) 5px calc(100% - 5px)/10px 10px no-repeat,radial-gradient(circle,#eef3f6 0,#8c9ba7 2px,#2b333b 3.5px,transparent 4px) calc(100% - 5px) calc(100% - 5px)/10px 10px no-repeat,radial-gradient(ellipse at 50% 50%,rgba(255,250,235,.10),rgba(90,60,25,.28)),url(/skins/sever/pergamen.webp) 0 0/260px auto}
[data-theme="sever"] .dp-title{font-family:var(--font-head);font-size:32px;line-height:1.3;color:#23180e}
[data-theme="sever"] .dp-date{font-size:14px;color:#5a4533;margin-top:2px}
/* ═══ SKIN: VESMÍRNÁ NEBULA ═══ mlhovina, hvězdy, tmavé sklo, kosmická čísla směn; Exo 2 + Space Grotesk + Space Mono. Soubory v public/skins/nebula/ */
[data-theme="nebula"]{
  --font-head:'Exo 2','Segoe UI',sans-serif;--font-body:'Space Grotesk','Segoe UI',sans-serif;--font-mono:'Space Mono',ui-monospace,monospace;
  --bg:#060818;--bg2:rgba(14,16,42,.80);--bg3:rgba(20,24,56,.78);--bg4:rgba(28,32,70,.78);
  --panel:rgba(12,14,36,.86);--card:rgba(16,20,48,.55);--card-h:rgba(36,40,90,.70);
  --brd:rgba(140,160,255,.20);--brd2:rgba(140,160,255,.34);--bt:rgba(140,160,255,.40);
  --tx:#e6ebff;--tx2:#a9b2dd;--tx3:#7d86b8;--w:#ffffff;
  --acc:#8b6bff;--acc2:#5ef0ff;--acc3:#e04dff;--adim:rgba(94,240,255,.12);--abrd:rgba(94,240,255,.40);
  --l1:#8b6bff;--sd:#e04dff;--red:#ff5f8a;--grn:#5dffc0;--amb:#ffc46b;
  --sel:rgba(139,107,255,.22);--stx:#ffffff;--blur:blur(12px);--glass:rgba(12,14,36,.70);
  --sheen:linear-gradient(135deg,rgba(255,255,255,.06) 0%,transparent 50%,rgba(255,255,255,.03) 100%);
  --grid:none;--moon:none;--pulse:rgba(94,240,255,.45);
}
html[data-theme="nebula"] body{background-color:#060818;text-shadow:0 1px 2px rgba(0,0,0,.55)}
html[data-theme="nebula"] body::before{content:"";position:fixed;inset:0;background:url(/skins/nebula/nebula-mobil.webp) center/cover no-repeat;pointer-events:none;z-index:0}
html[data-theme="nebula"] body::after{content:"";position:fixed;inset:0;background:url(/skins/nebula/hvezdy.webp) 0 0/256px auto repeat;mix-blend-mode:screen;opacity:.45;pointer-events:none;z-index:0}
@media(min-width:900px){html[data-theme="nebula"] body::before{background-image:url(/skins/nebula/nebula-desktop.webp)}}
[data-theme="nebula"] .pg{background:rgba(14,16,42,.62)!important;-webkit-backdrop-filter:blur(14px)!important;backdrop-filter:blur(14px)!important;border-color:rgba(140,160,255,.25)!important}
[data-theme="nebula"] header.pg{position:relative;justify-content:flex-start!important;gap:10px}
[data-theme="nebula"] header.pg>:last-child{margin-left:auto}
[data-theme="nebula"] header.pg::before{content:"";flex-shrink:0;width:46px;height:46px;background:url(/skins/nebula/znak.webp) center/contain no-repeat;filter:drop-shadow(0 0 10px rgba(139,107,255,.55))}
[data-theme="nebula"] header.pg::after{content:"";position:absolute;left:0;right:0;bottom:-1px;height:1px;background:linear-gradient(90deg,#5ef0ff,#8b6bff 55%,#e04dff);box-shadow:0 0 10px rgba(224,77,255,.6);pointer-events:none}
[data-theme="nebula"] .gl{background:rgba(16,20,48,.55)!important;border:1px solid rgba(140,160,255,.22)!important;border-radius:12px;-webkit-backdrop-filter:blur(10px)!important;backdrop-filter:blur(10px)!important;box-shadow:inset 0 1px 0 rgba(255,255,255,.06),0 4px 16px rgba(0,0,0,.35)}
[data-theme="nebula"] .ent{background-color:transparent}
[data-theme="nebula"] .pill-lbl{font-family:var(--font-body)!important;letter-spacing:.3px!important;line-height:1.35;max-width:96px}
[data-theme="nebula"] .day-pills{gap:6px!important}
[data-theme="nebula"] .day-pill{border-radius:14px;border:1px solid rgba(140,160,255,.22)!important;background:rgba(16,20,48,.55)!important;-webkit-backdrop-filter:blur(10px);backdrop-filter:blur(10px);min-height:56px!important}
[data-theme="nebula"] .day-pill[data-sel="1"]{border:1px solid transparent!important;background:radial-gradient(ellipse at 50% 0%,rgba(224,77,255,.35),transparent 70%) padding-box,linear-gradient(#0c0e24,#0c0e24) padding-box,linear-gradient(90deg,#5ef0ff,#8b6bff 55%,#e04dff) border-box!important;box-shadow:0 0 18px rgba(224,77,255,.45);color:#ffffff!important}
[data-theme="nebula"] .shift-sec{position:relative;padding-left:82px}
[data-theme="nebula"] .shift-sec::before{content:"";position:absolute;left:0;top:26px;width:70px;height:44px;background:center/contain no-repeat}
[data-theme="nebula"] .shift-sec[data-roman="VIII"]::before{background-image:url(/skins/nebula/cislo-8.webp)}
[data-theme="nebula"] .shift-sec[data-roman="IX"]::before{background-image:url(/skins/nebula/cislo-9.webp)}
[data-theme="nebula"] .shift-sec[data-roman="X"]::before{background-image:url(/skins/nebula/cislo-10.webp)}
[data-theme="nebula"] .day-plaque{display:block;position:relative;width:min(270px,80%);margin:2px auto 16px;padding:12px 16px 10px;text-align:center;border-radius:6px;border:1px solid rgba(94,240,255,.35);text-shadow:none;
  background:linear-gradient(180deg,rgba(94,240,255,.10),rgba(139,107,255,.08)),repeating-linear-gradient(180deg,rgba(255,255,255,.045) 0,rgba(255,255,255,.045) 1px,transparent 1px,transparent 4px);
  box-shadow:0 0 24px rgba(94,240,255,.18),inset 0 0 18px rgba(94,240,255,.10)}
[data-theme="nebula"] .dp-title{font-family:var(--font-head);font-size:30px;font-weight:800;line-height:1.25;background:linear-gradient(90deg,#5ef0ff,#8b6bff 55%,#e04dff);-webkit-background-clip:text;background-clip:text;color:transparent;filter:drop-shadow(0 0 10px rgba(139,107,255,.45))}
[data-theme="nebula"] .dp-date{font-family:var(--font-mono);font-size:13px;letter-spacing:.06em;color:#a9b2dd;margin-top:2px}
[data-theme="nebula"] ::-webkit-scrollbar-thumb{background:#5b4bb0}
/* ═══ SKIN: TEMNÝ VĚK ═══ temná fantasy, inkoust a papír, mangové bubliny; MedievalSharp + Alegreya Sans + Courier Prime. Soubory v public/skins/temny/ */
[data-theme="temny"]{
  --font-head:'MedievalSharp',Georgia,serif;--font-body:'Alegreya Sans','Segoe UI',sans-serif;--font-mono:'Courier Prime','Courier New',monospace;
  --bg:#141210;--bg2:rgba(20,18,16,.88);--bg3:rgba(30,27,24,.85);--bg4:rgba(40,36,32,.85);
  --panel:rgba(16,14,12,.92);--card:rgba(20,18,16,.70);--card-h:rgba(40,34,30,.80);
  --brd:rgba(239,233,220,.18);--brd2:rgba(239,233,220,.30);--bt:rgba(239,233,220,.35);
  --tx:#efe9dc;--tx2:#c9bfae;--tx3:#9a9083;--w:#ffffff;
  --acc:#c22a22;--acc2:#e0574d;--acc3:#9c1b1b;--adim:rgba(194,42,34,.16);--abrd:rgba(224,87,77,.45);
  --l1:#e0574d;--sd:#9c1b1b;--red:#e0574d;--grn:#8fbf7a;--amb:#d9a441;
  --sel:rgba(194,42,34,.22);--stx:#ffffff;--blur:none;--glass:rgba(16,14,12,.90);
  --sheen:none;--grid:none;--moon:none;
}
html[data-theme="temny"] body{background-color:#141210;text-shadow:0 1px 2px rgba(0,0,0,.7)}
html[data-theme="temny"] body::before{content:"";position:fixed;inset:0;background:url(/skins/temny/pozadi-mobil.webp) center/cover no-repeat;pointer-events:none;z-index:0}
html[data-theme="temny"] body::after{content:"";position:fixed;inset:0;background:radial-gradient(ellipse 85% 60% at 50% 50%,rgba(10,8,6,.10) 0%,rgba(10,8,6,.55) 100%);pointer-events:none;z-index:0}
@media(min-width:900px){html[data-theme="temny"] body::before{background-image:url(/skins/temny/pozadi-desktop.webp)}}
[data-theme="temny"] .pg{background:#141210!important;-webkit-backdrop-filter:none!important;backdrop-filter:none!important;border-color:#141210!important}
[data-theme="temny"] header.pg{position:relative;justify-content:flex-start!important;gap:10px}
[data-theme="temny"] header.pg>:last-child{margin-left:auto}
[data-theme="temny"] header.pg::before{content:"";flex-shrink:0;width:44px;height:52px;background:url(/skins/temny/znak.webp) center/auto 42px no-repeat,url(/skins/temny/papir.webp) 0 0/300px auto;clip-path:polygon(3% 6%,18% 0,46% 4%,72% 1%,97% 5%,100% 32%,96% 61%,100% 94%,74% 100%,41% 96%,15% 100%,0 93%,4% 62%,0 30%)}
[data-theme="temny"] header.pg::after{content:"";position:absolute;left:-16px;right:-16px;bottom:-11px;height:18px;background:url(/skins/temny/tah.webp) center/100% 100% no-repeat;pointer-events:none;z-index:2}
/* Papírové karty: inkoustový rám + uvnitř tmavý text (proměnné se přepnou jen pro obsah karty) */
[data-theme="temny"] .gl{--bg:#f6f1e6;--panel:#ebe4d3;--sel:rgba(156,27,27,.16);--stx:#141210;--tx:#141210;--tx2:#4a4038;--tx3:#6b6158;--w:#141210;--brd:rgba(20,18,16,.25);--brd2:rgba(20,18,16,.40);--bt:rgba(20,18,16,.45);
  --bg3:rgba(20,18,16,.06);--bg4:rgba(20,18,16,.10);--card:rgba(20,18,16,.05);--card-h:rgba(20,18,16,.09);--acc2:#9c1b1b;--adim:rgba(156,27,27,.10);--abrd:rgba(156,27,27,.45);--red:#9c1b1b;--grn:#3f7a2e;
  background:url(/skins/temny/papir.webp) 0 0/300px auto!important;border:10px solid transparent!important;border-image:url(/skins/temny/ram.webp) 48 round!important;background-clip:padding-box!important;
  border-radius:0;-webkit-backdrop-filter:none!important;backdrop-filter:none!important;box-shadow:none;text-shadow:none;color:#141210}
/* Rozvrh: lidé ve směně jako mangové bubliny (karta směny bez papíru a rámu) */
[data-theme="temny"] .shift-sec .gl{background:none!important;border:0!important;border-image:none!important}
[data-theme="temny"] .ent{background:url(/skins/temny/bublina.webp) center/100% 100% no-repeat;min-height:64px;padding:10px 34px!important;border-bottom:none!important;margin-bottom:6px}
[data-theme="temny"] .ent[data-me="1"]{background-image:url(/skins/temny/bublina-rudy.webp)}
[data-theme="temny"] .ent>div:first-child{display:none}
[data-theme="temny"] .ent span{font-family:var(--font-head);font-size:17px}
/* Bublina má rozumnou šířku (na PC se nenatahuje přes celou kartu) a jméno je uprostřed */
[data-theme="temny"] .ent{max-width:440px;justify-content:center}
[data-theme="temny"] .ent>span{flex:0 1 auto!important}
/* Najetí myší: obecné pravidlo .ent:hover by bublinu přepsalo tmavým pozadím → zachovat bublinu, jen rozzářit */
[data-theme="temny"] .ent:hover,[data-theme="temny"] .ent:active{background:url(/skins/temny/bublina.webp) center/100% 100% no-repeat!important;filter:drop-shadow(0 0 6px rgba(224,87,77,.6))}
[data-theme="temny"] .ent[data-me="1"]:hover,[data-theme="temny"] .ent[data-me="1"]:active{background-image:url(/skins/temny/bublina-rudy.webp)!important}
[data-theme="temny"] .shift-sec{position:relative;padding-left:80px}
[data-theme="temny"] .shift-sec::before{content:"";position:absolute;left:4px;top:30px;width:62px;height:58px;background:center/auto 42px no-repeat,url(/skins/temny/papir.webp) 0 0/300px auto;clip-path:polygon(3% 6%,18% 0,46% 4%,72% 1%,97% 5%,100% 32%,96% 61%,100% 94%,74% 100%,41% 96%,15% 100%,0 93%,4% 62%,0 30%);transform:rotate(-3deg)}
[data-theme="temny"] .shift-sec[data-roman="VIII"]::before{background-image:url(/skins/temny/cislo-8.webp),url(/skins/temny/papir.webp)}
[data-theme="temny"] .shift-sec[data-roman="IX"]::before{background-image:url(/skins/temny/cislo-9.webp),url(/skins/temny/papir.webp)}
[data-theme="temny"] .shift-sec[data-roman="X"]::before{background-image:url(/skins/temny/cislo-10.webp),url(/skins/temny/papir.webp)}
/* Dny jako malé bubliny, vybraný den výbuch */
[data-theme="temny"] .day-pills{gap:4px!important}
[data-theme="temny"] .day-pill{background:url(/skins/temny/bublina-mala.webp) center/contain no-repeat!important;border:none!important;outline:none!important;color:#141210!important;text-shadow:none;min-height:66px!important}
/* Vybraný den: výbuch VĚTŠÍ než tlačítko (text se do něj vejde), vycentrovaný za textem a nad sousedními dny */
[data-theme="temny"] .day-pill{position:relative;isolation:isolate}
[data-theme="temny"] .day-pill[data-sel="1"]{background:none!important;color:#9c1b1b!important;z-index:1}
[data-theme="temny"] .day-pill[data-sel="1"]::before{content:"";position:absolute;left:50%;top:50%;width:100px;height:96px;transform:translate(-50%,-50%);background:url(/skins/temny/vybuch-maly.webp) center/contain no-repeat;z-index:-1;pointer-events:none}
/* Dnešní den: obdélníkový pulz (.atp) vypnout, pulzuje záře přímo kolem výbuchu */
[data-theme="temny"] .day-pill.atp{animation:none!important}
[data-theme="temny"] .day-pill.atp[data-sel="1"]::before{animation:tvPulse 2.5s ease-in-out infinite}
@keyframes tvPulse{0%,100%{filter:drop-shadow(0 0 1px rgba(224,87,77,.45))}50%{filter:drop-shadow(0 0 9px rgba(224,87,77,.95))}}
/* Nadpis dne ve výbuchové bublině */
[data-theme="temny"] .day-plaque{display:flex;flex-direction:column;align-items:center;justify-content:center;width:min(320px,92%);height:138px;margin:4px auto 16px;text-align:center;text-shadow:none;background:url(/skins/temny/vybuch.webp) center/100% 100% no-repeat}
[data-theme="temny"] .dp-title{font-family:var(--font-head);font-size:34px;line-height:1.15;color:#141210}
[data-theme="temny"] .dp-date{font-family:var(--font-mono);font-size:13px;letter-spacing:.04em;color:#4a4038}
[data-theme="temny"] .pill-lbl{font-family:var(--font-body)!important;letter-spacing:.3px!important;line-height:1.35;max-width:96px}
[data-theme="temny"] ::-webkit-scrollbar-thumb{background:#5a2a24}
/* ═══ SKIN: ARKÁNUM ═══ kouzelná škola: hrad v noci, pergamen, svitky, voskové pečeti, knihy. Písmo „Harry Potter" (Jenny Barck) se svolením autorky,
   česká diakritika dokreslena (tools/hp-pismo-cestina.py). Soubory v public/skins/arkanum/ */
@font-face{font-family:'HP Kouzla';src:url(/skins/arkanum/hp-cz.woff2) format('woff2');font-display:swap}
[data-theme="arkanum"]{
  --font-head:'HP Kouzla','Eagle Lake',Georgia,serif;--font-body:'EB Garamond',Georgia,serif;--font-mono:'EB Garamond',Georgia,serif;
  --bg:#0b0f1f;--bg2:rgba(12,14,30,.88);--bg3:rgba(20,22,40,.85);--bg4:rgba(30,30,50,.85);
  --panel:rgba(10,12,26,.92);--card:rgba(14,16,32,.72);--card-h:rgba(34,32,56,.80);
  --brd:rgba(227,194,106,.20);--brd2:rgba(227,194,106,.34);--bt:rgba(227,194,106,.40);
  --tx:#f1e6c8;--tx2:#c8b78f;--tx3:#9a8a6a;--w:#fff6dc;
  --acc:#e3c26a;--acc2:#e3c26a;--acc3:#7a1f2b;--adim:rgba(227,194,106,.14);--abrd:rgba(227,194,106,.45);
  --l1:#e3c26a;--sd:#8fd3ff;--red:#e06a5a;--grn:#8fbf7a;--amb:#e3c26a;
  --sel:rgba(143,211,255,.18);--stx:#ffffff;--blur:none;--glass:rgba(10,12,26,.90);--sheen:none;--grid:none;--moon:none;--pulse:rgba(143,211,255,.5);
}
html[data-theme="arkanum"] body{background-color:#0b0f1f;text-shadow:0 1px 2px rgba(0,0,0,.65)}
html[data-theme="arkanum"] body::before{content:"";position:fixed;inset:0;background:url(/skins/arkanum/hrad-mobil.webp) center/cover no-repeat;pointer-events:none;z-index:0}
html[data-theme="arkanum"] body::after{content:"";position:fixed;inset:0;background:linear-gradient(180deg,rgba(6,8,18,.20),rgba(6,8,18,.40));pointer-events:none;z-index:0}
@media(min-width:900px){html[data-theme="arkanum"] body::before{background-image:url(/skins/arkanum/hrad-desktop.webp)}}
[data-theme="arkanum"] .pg{background:linear-gradient(180deg,rgba(12,14,30,.94),rgba(20,14,10,.94))!important;-webkit-backdrop-filter:none!important;backdrop-filter:none!important;border-color:rgba(227,194,106,.6)!important}
[data-theme="arkanum"] header.pg{position:relative;justify-content:flex-start!important;gap:10px}
[data-theme="arkanum"] header.pg>:last-child{margin-left:auto}
[data-theme="arkanum"] header.pg::before{content:"";flex-shrink:0;width:42px;height:55px;background:url(/skins/arkanum/znak.webp) center/contain no-repeat;filter:drop-shadow(0 0 8px rgba(227,194,106,.55))}
[data-theme="arkanum"] header.pg::after{content:"";position:absolute;left:0;right:0;bottom:-1px;height:2px;background:linear-gradient(90deg,transparent,#e3c26a 20%,#f3dc93 50%,#e3c26a 80%,transparent);box-shadow:0 0 10px rgba(227,194,106,.6);pointer-events:none}
/* Pergamenové karty s tmavým inkoustem uvnitř (proměnné se přepnou jen pro obsah karty) */
[data-theme="arkanum"] .gl{--bg:#f7edd4;--panel:#ecdfbf;--sel:rgba(122,31,43,.14);--stx:#2a1a0c;--tx:#3a2614;--tx2:#5a4330;--tx3:#7a6248;--w:#2a1a0c;--brd:rgba(58,38,20,.25);--brd2:rgba(58,38,20,.40);--bt:rgba(58,38,20,.45);
  --bg3:rgba(58,38,20,.06);--bg4:rgba(58,38,20,.10);--card:rgba(58,38,20,.05);--card-h:rgba(58,38,20,.09);--acc2:#7a1f2b;--adim:rgba(122,31,43,.10);--abrd:rgba(122,31,43,.45);--red:#9c1b1b;--grn:#3f7a2e;
  background:url(/skins/arkanum/pergamen.webp) 0 0/300px auto!important;border:1px solid #8a6c42!important;border-radius:4px;box-shadow:0 3px 8px rgba(0,0,0,.5),inset 0 0 18px rgba(90,60,25,.25);
  -webkit-backdrop-filter:none!important;backdrop-filter:none!important;text-shadow:none;color:#3a2614}
/* Rozvrh: lidé na pergamenových svitcích, čísla směn ve voskových pečetích */
[data-theme="arkanum"] .shift-sec .gl{background:none!important;border:0!important;box-shadow:none!important}
[data-theme="arkanum"] .ent{background:url(/skins/arkanum/svitek.webp) center/100% 100% no-repeat;min-height:66px;max-width:460px;justify-content:center;padding:8px 42px!important;border-bottom:none!important;margin-bottom:8px}
[data-theme="arkanum"] .ent>span{flex:0 1 auto!important}
[data-theme="arkanum"] .ent>div:first-child{display:none}
[data-theme="arkanum"] .ent span{font-family:var(--font-head);font-weight:400;font-size:19px}
[data-theme="arkanum"] .ent[data-me="1"]{filter:drop-shadow(0 0 6px rgba(227,194,106,.85))}
[data-theme="arkanum"] .ent:hover,[data-theme="arkanum"] .ent:active{background:url(/skins/arkanum/svitek.webp) center/100% 100% no-repeat!important;filter:drop-shadow(0 0 6px rgba(143,211,255,.7))}
[data-theme="arkanum"] .shift-sec{position:relative;padding-left:76px}
[data-theme="arkanum"] .shift-sec::before{content:"";position:absolute;left:2px;top:30px;width:60px;height:60px;background:center/contain no-repeat;filter:drop-shadow(0 3px 4px rgba(0,0,0,.6))}
[data-theme="arkanum"] .shift-sec[data-roman="VIII"]::before{background-image:url(/skins/arkanum/pecet-8.webp)}
[data-theme="arkanum"] .shift-sec[data-roman="IX"]::before{background-image:url(/skins/arkanum/pecet-9.webp)}
[data-theme="arkanum"] .shift-sec[data-roman="X"]::before{background-image:url(/skins/arkanum/pecet-10.webp)}
/* Dny jako zavřené knihy (každý den jiná barva kůže), vybraný den otevřená kniha se září */
[data-theme="arkanum"] .day-pills{gap:4px!important}
[data-theme="arkanum"] .day-pill{position:relative;isolation:isolate;background:center/contain no-repeat!important;border:none!important;outline:none!important;color:#f3dc93!important;min-height:86px!important;padding:0 0 0 7px!important;text-transform:none!important;text-shadow:0 1px 1px #000}
[data-theme="arkanum"] .day-pill>div:nth-child(2){font-size:10px!important}
[data-theme="arkanum"] .day-pills>.day-pill:nth-child(1){background-image:url(/skins/arkanum/kniha-ruda.webp)!important}
[data-theme="arkanum"] .day-pills>.day-pill:nth-child(2){background-image:url(/skins/arkanum/kniha-zelena.webp)!important}
[data-theme="arkanum"] .day-pills>.day-pill:nth-child(3){background-image:url(/skins/arkanum/kniha-modra.webp)!important}
[data-theme="arkanum"] .day-pills>.day-pill:nth-child(4){background-image:url(/skins/arkanum/kniha-hneda.webp)!important}
[data-theme="arkanum"] .day-pills>.day-pill:nth-child(5){background-image:url(/skins/arkanum/kniha-cerna.webp)!important}
[data-theme="arkanum"] .day-pill>div:first-child{font-family:'HP Kouzla','Eagle Lake',Georgia,serif;font-size:16px!important;text-transform:none!important}
/* :nth-child(n) zvyšuje váhu nad pravidla barev knih podle pořadí — jinak zůstala zavřená kniha pod otevřenou */
[data-theme="arkanum"] .day-pills>.day-pill[data-sel="1"]:nth-child(n){background:none!important;color:#7a1f2b!important;text-shadow:none;z-index:1;padding:0!important}
[data-theme="arkanum"] .day-pill[data-sel="1"]::before{content:"";position:absolute;left:50%;top:50%;width:108px;height:72px;transform:translate(-50%,-46%);background:url(/skins/arkanum/kniha-otevrena.webp) center/contain no-repeat;z-index:-1;pointer-events:none;filter:drop-shadow(0 0 8px rgba(143,211,255,.55))}
[data-theme="arkanum"] .day-pill.atp{animation:none!important}
[data-theme="arkanum"] .day-pill.atp[data-sel="1"]::before{animation:arPulse 2.5s ease-in-out infinite}
@keyframes arPulse{0%,100%{filter:drop-shadow(0 0 4px rgba(143,211,255,.4))}50%{filter:drop-shadow(0 0 14px rgba(143,211,255,.95))}}
/* Nadpis dne na rozvinutém svitku */
[data-theme="arkanum"] .day-plaque{display:flex;flex-direction:column;align-items:center;justify-content:center;width:min(320px,92%);height:104px;margin:4px auto 16px;text-align:center;text-shadow:none;background:url(/skins/arkanum/svitek-nadpis.webp) center/100% 100% no-repeat}
[data-theme="arkanum"] .dp-title{font-family:'HP Kouzla','Eagle Lake',Georgia,serif;font-size:34px;line-height:1.15;color:#3a2614}
[data-theme="arkanum"] .dp-date{font-family:var(--font-body);font-style:italic;font-size:15px;color:#6b4f33}
[data-theme="arkanum"] .pill-lbl{font-family:var(--font-head)!important;letter-spacing:.3px!important;text-transform:none!important;font-size:14px!important;line-height:1.6;padding:1px 0 3px;max-width:110px}
[data-theme="arkanum"] ::-webkit-scrollbar-thumb{background:#8a6c42}
*{box-sizing:border-box;margin:0;padding:0;-webkit-tap-highlight-color:transparent}
body{background:var(--bg)}
::-webkit-scrollbar{width:4px;height:4px}::-webkit-scrollbar-thumb{background:var(--brd2)}
@keyframes fi{from{opacity:0}to{opacity:1}}
@keyframes su{from{opacity:0;transform:translateY(16px)}to{opacity:1;transform:translateY(0)}}
@keyframes vi{from{opacity:0;transform:translateX(30px)}to{opacity:1;transform:translateX(0)}}
@keyframes mu{from{opacity:0;transform:translateY(40px)}to{opacity:1;transform:translateY(0)}}
@keyframes sr{from{opacity:0;transform:translateX(24px)}to{opacity:1;transform:translateX(0)}}
@keyframes sl2{from{opacity:0;transform:translateX(-24px)}to{opacity:1;transform:translateX(0)}}
@keyframes tp{0%,100%{box-shadow:0 0 0 0 var(--pulse,rgba(212,120,32,.4))}50%{box-shadow:0 0 0 4px transparent}}
@keyframes pulse{0%,100%{opacity:1}50%{opacity:.3}}
@keyframes st{from{transform:translateY(-30px);opacity:0}to{transform:translateY(0);opacity:1}}
.avi{animation:vi .35s cubic-bezier(.22,.68,.36,1)}.asr{animation:sr .26s both}.asl{animation:sl2 .26s both}
.atp{animation:tp 2.5s ease-in-out infinite}
.chg{box-shadow:inset 3px 0 0 var(--acc2)}
.ent{transition:all .15s;cursor:pointer;min-height:48px;display:flex;align-items:center}.ent:hover,.ent:active{background:var(--card-h)!important}
.gl{background:var(--card);backdrop-filter:var(--blur);-webkit-backdrop-filter:var(--blur);border:1px solid var(--bt)}
.pg{background:var(--panel);backdrop-filter:var(--blur);-webkit-backdrop-filter:var(--blur)}
.dz{transition:background .15s}.dz.over{background:var(--adim)!important;outline:2px dashed var(--abrd)}
@media(max-width:768px){.gl,.pg{backdrop-filter:none!important;-webkit-backdrop-filter:none!important}}
`;

/* ═══ UI ═══ */

/* ═══ PWA INSTALACE ═══ */
let deferredInstall = null;
if (typeof window !== "undefined") {
  window.addEventListener("beforeinstallprompt", e => { e.preventDefault(); deferredInstall = e; window.dispatchEvent(new Event("sf-install")); });
  window.addEventListener("appinstalled", () => { deferredInstall = null; window.dispatchEvent(new Event("sf-install")); });
}
const isStandalone = () => typeof window !== "undefined" && (window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone === true);
const isIOS = () => typeof navigator !== "undefined" && /iphone|ipad|ipod/i.test(navigator.userAgent);

/* ═══ PARALLAX ═══ */
// KILL-SWITCH: přepni na false a mobil je zcela bez parallaxu (přesně chování před gyro experimentem).
// Jednořádkový revert — žádné další změny nejsou potřeba.
const MOBILE_GYRO_PARALLAX = false; // gyro experiment vypnut 22.7. — na reálných zařízeních trhal
const gyroPref = () => localStorage.getItem("sf_gyro") !== "0"; // uživatelský vypínač v Nastavení (výchozí: zapnuto)
function ParallaxBg() {
  const ref = useRef(null);
  const mob = typeof window !== 'undefined' && window.innerWidth < 900;
  const [gyro, setGyro] = useState(() => MOBILE_GYRO_PARALLAX && gyroPref());
  useEffect(() => { const f = () => setGyro(MOBILE_GYRO_PARALLAX && gyroPref()); window.addEventListener("sf-gyro", f); return () => window.removeEventListener("sf-gyro", f); }, []);
  useEffect(() => {
    const el = ref.current; if (!el) return;
    if (!mob) {
      const upd = (x, y) => { el.style.transform = `translate(${x * 20}px,${y * 14}px) scale(1.08)`; };
      const onM = e => requestAnimationFrame(() => upd(e.clientX / window.innerWidth - .5, e.clientY / window.innerHeight - .5));
      window.addEventListener('mousemove', onM, { passive: true });
      return () => window.removeEventListener('mousemove', onM);
    }
    // ── Mobil: gyroskop. Zásady plynulosti: žádný React state, jediná rAF smyčka s lerpem,
    // zápis jen composited transformu (translate3d) a jen když se hodnota reálně změní.
    if (!gyro || matchMedia("(prefers-reduced-motion: reduce)").matches) { el.style.transform = ""; return; }
    let tx = 0, ty = 0, cx = 0, cy = 0, raf = 0, base = null, running = false, lastW = "";
    const loop = () => {
      cx += (tx - cx) * .08; cy += (ty - cy) * .08;
      const s = `translate3d(${(cx * 14).toFixed(1)}px,${(cy * 10).toFixed(1)}px,0)`;
      if (s !== lastW) { el.style.transform = s; lastW = s; } // kvantizace na 0.1px → identické snímky se nezapisují
      raf = requestAnimationFrame(loop);
    };
    const start = () => { if (!running) { running = true; raf = requestAnimationFrame(loop); } };
    const stop = () => { running = false; cancelAnimationFrame(raf); };
    const onO = e => {
      if (e.gamma == null || e.beta == null) return;
      if (base === null) base = { g: e.gamma, b: e.beta }; // kalibrace na výchozí držení telefonu
      base.g += (e.gamma - base.g) * .003; base.b += (e.beta - base.b) * .003; // pomalé překalibrování (~10 s) při změně úchopu
      tx = Math.max(-1, Math.min(1, (e.gamma - base.g) / 25));
      ty = Math.max(-1, Math.min(1, (e.beta - base.b) / 25));
      start(); // smyčka běží až od první gyro události → zařízení bez senzoru má nulovou režii
    };
    const onVis = () => document.hidden ? stop() : (base = null); // na pozadí nic nepočítáme; po návratu rekalibrace
    window.addEventListener("deviceorientation", onO, { passive: true });
    document.addEventListener("visibilitychange", onVis);
    return () => { stop(); window.removeEventListener("deviceorientation", onO); document.removeEventListener("visibilitychange", onVis); el.style.transform = ""; };
  }, [mob, gyro]);
  return <div ref={ref} style={{ position: 'fixed', inset: mob ? (gyro ? '-24px' : '0') : '-60px', zIndex: 0, pointerEvents: 'none', backgroundImage: 'var(--moon)', backgroundSize: mob ? '400px' : 'cover', willChange: (mob && !gyro) ? 'auto' : 'transform' }} />;
}

/* ═══ NAV ═══ */
function SideNav({ view, setView, NAV, theme, onPickTheme }) {
  return <aside className="pg" style={{ width: 200, height: "100vh", position: "fixed", left: 0, top: 0, zIndex: 50, display: "flex", flexDirection: "column", borderRight: "1px solid var(--bt)" }}>
    <div style={{ padding: "20px 20px 16px", fontSize: 20, fontWeight: 700, color: "var(--w)", letterSpacing: 4, fontFamily: "var(--font-head)", borderBottom: "1px solid var(--brd)" }}>SHIFTFLOW</div>
    <div style={{ flex: 1, padding: "12px 0", overflowY: "auto" }}>
      {NAV.map(n => <button key={n.id} onClick={() => setView(n.id)} style={{ display: "flex", alignItems: "center", gap: 10, width: "100%", padding: "12px 20px", border: "none", background: view === n.id ? "var(--adim)" : "transparent", borderLeft: view === n.id ? "3px solid var(--acc2)" : "3px solid transparent", color: view === n.id ? "var(--acc2)" : "var(--tx2)", cursor: "pointer", fontSize: 14, fontWeight: 600, fontFamily: "var(--font-head)", textTransform: "uppercase", letterSpacing: 1, transition: "all .2s", minHeight: 44, textAlign: "left", position: "relative" }}>
        <span style={{ fontSize: 16, fontFamily: "var(--font-mono)", width: 20, textAlign: "center", opacity: .8 }}>{n.ic}</span>{n.l}
        {n.b > 0 && <span style={{ background: "var(--red)", color: "#fff", fontSize: 10, fontWeight: 700, width: 18, height: 18, borderRadius: "50%", display: "flex", alignItems: "center", justifyContent: "center", marginLeft: "auto" }}>{n.b}</span>}
      </button>)}
    </div>
    <div style={{ padding: "12px 20px", borderTop: "1px solid var(--brd)" }}>
      <button onClick={onPickTheme} aria-haspopup="dialog" title={`Vzhled: ${skinOf(theme).name} — vybrat jiný`} style={{ background: "none", border: "1px solid var(--brd2)", width: "100%", height: 38, cursor: "pointer", fontSize: 14, color: "var(--tx2)", fontFamily: "var(--font-head)", textTransform: "uppercase", letterSpacing: 1 }}>{skinOf(theme).icon} {skinOf(theme).name}</button>
    </div>
  </aside>;
}
function PillNav({ view, setView, NAV }) {
  return <nav className="pg" style={{ position: 'fixed', bottom: 16, left: '50%', transform: 'translateX(-50%)', zIndex: 100, display: 'flex', gap: 2, padding: 4, border: '1px solid var(--bt)', boxShadow: '0 8px 32px rgba(0,0,0,.22)' }}>
    {NAV.map(n => <button key={n.id} onClick={() => setView(n.id)} style={{ display: 'flex', alignItems: 'center', gap: view === n.id ? 7 : 0, padding: view === n.id ? '10px 16px' : '10px 13px', border: 'none', background: view === n.id ? 'var(--adim)' : 'transparent', outline: view === n.id ? '1px solid var(--abrd)' : 'none', cursor: 'pointer', color: view === n.id ? 'var(--acc2)' : 'var(--tx3)', transition: 'all .28s', minHeight: 44, position: 'relative' }}>
      <span style={{ fontSize: 16, fontFamily: "var(--font-mono)" }}>{n.ic}</span>
      <span className="pill-lbl" style={{ fontFamily: "var(--font-head)", fontSize: 12, fontWeight: 700, textTransform: 'uppercase', letterSpacing: 1, overflow: 'hidden', maxWidth: view === n.id ? 80 : 0, whiteSpace: 'nowrap', transition: 'max-width .28s' }}>{n.l}</span>
      {n.b > 0 && view !== n.id && <span style={{ position: 'absolute', top: 2, right: 2, background: 'var(--red)', color: '#fff', fontSize: 8, fontWeight: 700, width: 14, height: 14, borderRadius: '50%', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>{n.b}</span>}
    </button>)}
  </nav>;
}

/* ═══ COMPONENTS (before App) ═══ */
function Setup({ profile, onDone }) {
  const [sched, setSched] = useState(() => { const s = {}; DAYS.forEach(d => { s[d] = "09:00"; s[`${d}_ho`] = false; }); return s; });
  const [saving, setSaving] = useState(false);
  return <div style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center", background: "var(--bg)", padding: 16 }}><style>{CSS}</style><ParallaxBg />
    <div className="gl" style={{ width: "100%", maxWidth: 520, padding: "36px 24px", animation: "mu .5s", position: "relative", zIndex: 1 }}>
      <div style={{ textAlign: "center", marginBottom: 32, borderBottom: "1px solid var(--brd)", paddingBottom: 24 }}>
        <h2 style={{ fontSize: 24, fontWeight: 600, color: "var(--w)", fontFamily: "var(--font-head)", textTransform: "uppercase", letterSpacing: 2 }}>Stálý rozvrh</h2>
      </div>
      {DAYS.map(day => <div key={day} style={{ display: "flex", alignItems: "center", gap: 10, padding: "10px 12px", background: "var(--bg3)", border: "1px solid var(--brd)", marginBottom: 4 }}>
        <span style={{ fontWeight: 600, fontSize: 16, minWidth: 50, color: "var(--w)", fontFamily: "var(--font-head)" }}>{day}</span>
        <div style={{ display: "flex", gap: 2, flex: 1 }}>{SHIFTS.map(sh => <button key={sh} onClick={() => setSched(s => ({ ...s, [day]: sh }))} style={{ flex: 1, padding: "10px 0", border: `1px solid ${sched[day] === sh ? "var(--acc2)" : "var(--brd)"}`, fontSize: 15, fontFamily: "var(--font-mono)", cursor: "pointer", background: sched[day] === sh ? "var(--adim)" : "transparent", color: sched[day] === sh ? "var(--w)" : "var(--tx3)", minHeight: 44 }}>{sh}</button>)}</div>
        <label style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 13, color: "var(--tx3)", cursor: "pointer" }}><input type="checkbox" checked={sched[`${day}_ho`] || false} onChange={e => setSched(s => ({ ...s, [`${day}_ho`]: e.target.checked }))} style={{ width: 18, height: 18 }} />HO</label>
      </div>)}
      <Btn warm disabled={saving} onClick={async () => { setSaving(true); await updateDoc(doc(db, "users", profile.id), { defaultSchedule: sched, setupDone: true }); onDone(); }} style={{ width: "100%", marginTop: 20, padding: "14px 0", fontSize: 17 }}>{saving ? "..." : "POTVRDIT"}</Btn>
    </div>
  </div>;
}

function AuthScreen() {
  const [mode, setMode] = useState("login"); const [login, setLogin] = useState(""); const [pass, setPass] = useState("");
  const [err, setErr] = useState(""); const [loading, setLoading] = useState(false);
  const [rn, setRn] = useState(""); const [rEmail, setREmail] = useState(""); const [rp, setRp] = useState(""); const [rp2, setRp2] = useState("");
  const [rNotify, setRNotify] = useState(false); const [rNotifEmail, setRNotifEmail] = useState("");
  const doLogin = async () => {
    setErr(""); setLoading(true);
    try {
      const id = login.trim();
      const email = id.toLowerCase() === "admin" ? AE : id; // zkratka "Admin" → admin účet, heslo VŽDY to zadané
      await signInWithEmailAndPassword(auth, email, pass);
    } catch (e) { setErr(e.code === "auth/invalid-credential" || e.code === "auth/wrong-password" ? "Neplatné údaje" : e.message); }
    setLoading(false);
  };
  const doReg = async () => { setErr(""); setLoading(true); try { if (!rn.trim() || !rEmail || !rp) { setErr("Vyplňte pole"); setLoading(false); return; } if (rp !== rp2) { setErr("Hesla neshodují"); setLoading(false); return; } if (rp.length < 6) { setErr("Min. 6 znaků"); setLoading(false); return; } const c = await createUserWithEmailAndPassword(auth, rEmail, rp); await updateProfile(c.user, { displayName: rn.trim() }); await setDoc(doc(db, "users", c.user.uid), { name: rn.trim(), email: rEmail, role: "pending", notify: rNotify, notifyEmail: rNotify ? rNotifEmail : "", fcmToken: null, defaultSchedule: null, setupDone: false, vacationTotal: 20, sickTotal: 5, whateverTotal: 3, vacationUsed: 0, sickUsed: 0, whateverUsed: 0, createdAt: new Date().toISOString() }); } catch (e) { setErr(e.message); } setLoading(false); };
  return <div style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center", background: "var(--bg)", padding: 16 }}><style>{CSS}</style><ParallaxBg />
    <div className="gl" style={{ width: "100%", maxWidth: 440, padding: "40px 28px", animation: "mu .5s", position: "relative", zIndex: 1 }}>
      <div style={{ textAlign: "center", marginBottom: 36, borderBottom: "1px solid var(--brd)", paddingBottom: 28 }}>
        <div style={{ fontSize: 36, letterSpacing: 8, fontFamily: "var(--font-head)", fontWeight: 300, color: "var(--w)" }}>SHIFTFLOW</div>
        <div style={{ width: 40, height: 2, background: "var(--acc2)", margin: "8px auto" }} />
      </div>
      <div style={{ display: "flex", marginBottom: 28, border: "1px solid var(--brd)" }}>{["login", "register"].map(m => <button key={m} onClick={() => { setMode(m); setErr(""); }} style={{ flex: 1, padding: "12px 0", border: "none", fontSize: 14, fontFamily: "var(--font-head)", cursor: "pointer", background: mode === m ? "var(--sel)" : "transparent", color: mode === m ? "var(--stx)" : "var(--tx3)", textTransform: "uppercase", letterSpacing: 1.5, minHeight: 48 }}>{m === "login" ? "Přihlášení" : "Registrace"}</button>)}</div>
      {mode === "login" ? <>
        <Input label="Email" value={login} onChange={e => setLogin(e.target.value)} />
        <Input label="Heslo" type="password" value={pass} onChange={e => setPass(e.target.value)} onKeyDown={e => e.key === "Enter" && doLogin()} />
        <div style={{ display: "flex", gap: 8 }}><Btn warm disabled={loading} onClick={doLogin} style={{ flex: 1 }}>{loading ? "..." : "Přihlásit"}</Btn><Btn ghost onClick={async () => { try { const s = localStorage.getItem("sf_bio_email"), p = localStorage.getItem("sf_bio_token"); if (!s || !p) return setErr("Přihlaste se heslem a povolte biometrii"); await signInWithEmailAndPassword(auth, s, p); } catch (e) { setErr("Bio: " + e.message); } }} style={{ fontSize: 20 }}>🔐</Btn></div>
        <button onClick={async () => { if (!login || !login.includes("@")) return setErr("Zadejte email"); try { await sendPasswordResetEmail(auth, login); setErr(""); alert("Odkaz pro reset hesla odeslán na " + login); } catch (e) { setErr(e.message); } }} style={{ background: "none", border: "none", color: "var(--acc2)", cursor: "pointer", fontSize: 13, fontFamily: "var(--font-head)", textTransform: "uppercase", letterSpacing: 1, marginTop: 12, width: "100%", textAlign: "center" }}>Zapomenuté heslo?</button>
      </> : <>
        <Input label="Jméno" value={rn} onChange={e => setRn(e.target.value)} />
        <Input label="Email" value={rEmail} onChange={e => setREmail(e.target.value)} />
        <Input label="Heslo (min. 6)" type="password" value={rp} onChange={e => setRp(e.target.value)} />
        <Input label="Heslo znovu" type="password" value={rp2} onChange={e => setRp2(e.target.value)} />
        <Btn warm disabled={loading} onClick={doReg} style={{ width: "100%" }}>{loading ? "..." : "Zaregistrovat"}</Btn>
      </>}
      {err && <p style={{ color: "var(--red)", fontSize: 14, marginTop: 12, padding: "10px 14px", border: "1px solid var(--red)" }}>{err}</p>}
    </div>
  </div>;
}


function AbsF({ emps, wd, onSubmit }) { const [eid, setEid] = useState(emps[0]?.id || ""); const [dayIdx, setDayIdx] = useState(0); const [t, setT] = useState(ABS[0].id); return <div><Sel label="Zaměstnanec" value={eid} onChange={e => setEid(e.target.value)} options={emps.map(e => ({ value: e.id, label: e.name }))} /><Sel label="Den" value={dayIdx} onChange={e => setDayIdx(+e.target.value)} options={DAYS.map((d, i) => ({ value: i, label: `${DAYS_F[i]} ${fmtDate(wd[i])}` }))} /><Sel label="Typ" value={t} onChange={e => setT(e.target.value)} options={ABS.filter(a => !a.hidden).map(a => ({ value: a.id, label: `${a.icon} ${a.label}` }))} /><Btn warm onClick={() => onSubmit(eid, DAYS[dayIdx], t)} style={{ width: "100%", marginTop: 8 }}>Přidat</Btn></div>; }
function DoctorF({ onPick }) {
  const [od, setOd] = useState("08:00"); const [doo, setDoo] = useState("10:00"); const ok = !!od && !!doo && od < doo;
  return <div style={{ display: "grid", gap: 12 }}>
    <Btn warm onClick={() => onPick(null)} style={{ width: "100%" }}>🏥 Celý den</Btn>
    <div style={{ borderTop: "1px solid var(--brd)", paddingTop: 12 }}>
      <div style={{ fontSize: 13, color: "var(--tx2)", marginBottom: 8 }}>Jen část dne — zůstává ve směně s označením času</div>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}><Input label="Od" type="time" value={od} onChange={e => setOd(e.target.value)} /><Input label="Do" type="time" value={doo} onChange={e => setDoo(e.target.value)} /></div>
      {!ok && <p style={{ fontSize: 13, color: "var(--red)", margin: "0 0 8px" }}>Konec musí být později než začátek.</p>}
      <Btn disabled={!ok} onClick={() => onPick(`${od}–${doo}`)} style={{ width: "100%" }}>⏱ Uložit část dne</Btn>
    </div>
  </div>;
}
function EvF({ onSubmit }) { const [day, setDay] = useState(DAYS[0]); const [t, setT] = useState(EVTS[0].id); const [n, setN] = useState(""); return <div><Sel label="Den" value={day} onChange={e => setDay(e.target.value)} options={DAYS.map((d, i) => ({ value: d, label: DAYS_F[i] }))} /><Sel label="Typ" value={t} onChange={e => setT(e.target.value)} options={EVTS.map(e => ({ value: e.id, label: `${e.icon} ${e.label}` }))} /><Input label="Poznámka" value={n} onChange={e => setN(e.target.value)} /><Btn warm onClick={() => onSubmit(day, t, n)} style={{ width: "100%", marginTop: 8 }}>Přidat</Btn></div>; }
function SwF({ dDay, dShift, wd, onSubmit }) {
  const [dateISO, setDateISO] = useState(() => { const idx = dDay ? DAYS.indexOf(dDay) : 0; return wd?.[idx >= 0 ? idx : 0] || ""; });
  const [sh, setSh] = useState(dShift || SHIFTS[0]);
  const [comment, setComment] = useState("");
  const isWeekend = (() => { if (!dateISO) return false; const d = new Date(dateISO + "T00:00:00"); const dow = d.getDay(); return dow === 0 || dow === 6; })();
  const isPast = (() => { if (!dateISO) return false; const d = new Date(dateISO + "T00:00:00"); const today = new Date(); today.setHours(0, 0, 0, 0); return d < today; })();
  return <div>
    <Input label="Datum směny" type="date" value={dateISO} onChange={e => setDateISO(e.target.value)} />
    {dateISO && <p style={{ fontSize: 13, color: isWeekend || isPast ? "var(--red)" : "var(--tx2)", marginTop: -10, marginBottom: 14 }}>{(() => {
      const d = new Date(dateISO + "T00:00:00"); const dow = d.getDay();
      if (isPast) return "⚠️ Minulé datum";
      if (isWeekend) return "⚠️ Víkend - směna není";
      return DAYS_F[dow - 1];
    })()}</p>}
    <Sel label="Směna" value={sh} onChange={e => setSh(e.target.value)} options={SHIFTS.map(s => ({ value: s, label: s }))} />
    <Input label="Důvod (volitelné)" value={comment} onChange={e => setComment(e.target.value)} placeholder="Např. rodinná záležitost" />
    <Btn warm disabled={!dateISO || isWeekend || isPast} onClick={() => onSubmit(dateISO, sh, comment)} style={{ width: "100%", marginTop: 8 }}>Odeslat</Btn>
  </div>;
}
function MyAbsF({ profile, wd, onSubmit }) { const [dayIdx, setDayIdx] = useState(Math.max(0, todayIdx)); const [t, setT] = useState(ABS[0].id); const r = { sick: (profile.sickTotal || 5) - (profile.sickUsed || 0), vacation: (profile.vacationTotal || 20) - (profile.vacationUsed || 0), whatever: (profile.whateverTotal || 3) - (profile.whateverUsed || 0) }; return <div><div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 10, marginBottom: 20 }}>{[{ l: "Dovol.", v: r.vacation, c: "var(--sd)" }, { l: "Sick", v: r.sick, c: "var(--red)" }, { l: "What.", v: r.whatever, c: "var(--amb)" }].map(b => <div key={b.l} style={{ textAlign: "center", padding: 12, border: "1px solid var(--brd)", background: "var(--bg3)" }}><div style={{ fontSize: 28, fontWeight: 600, color: b.c, fontFamily: "var(--font-mono)" }}>{b.v}</div><div style={{ fontSize: 11, color: "var(--tx3)", textTransform: "uppercase" }}>{b.l}</div></div>)}</div><Sel label="Den" value={dayIdx} onChange={e => setDayIdx(+e.target.value)} options={DAYS.map((d, i) => ({ value: i, label: `${DAYS_F[i]} ${fmtDate(wd[i])}` }))} /><Sel label="Typ" value={t} onChange={e => setT(e.target.value)} options={ABS.filter(a => !a.hidden).map(a => ({ value: a.id, label: `${a.icon} ${a.label}` }))} /><Btn warm onClick={() => onSubmit(DAYS[dayIdx], t)} style={{ width: "100%", marginTop: 8 }}>Zadat</Btn></div>; }
function EditDF({ emp, onDone }) { const [vac, setVac] = useState(emp?.vacationTotal || 20); const [sick, setSick] = useState(emp?.sickTotal || 5); const [what, setWhat] = useState(emp?.whateverTotal || 3); const [l, setL] = useState(false); if (!emp) return null; return <div><Input label="Dovolená" type="number" value={vac} onChange={e => setVac(+e.target.value)} /><Input label="Sick Days" type="number" value={sick} onChange={e => setSick(+e.target.value)} /><Input label="Whatever Days" type="number" value={what} onChange={e => setWhat(+e.target.value)} /><Btn warm disabled={l} onClick={async () => { setL(true); await updateDoc(doc(db, "users", emp.id), { vacationTotal: vac, sickTotal: sick, whateverTotal: what }); setL(false); onDone(); }} style={{ width: "100%", marginTop: 8 }}>Uložit</Btn></div>; }
function AddF({ onDone }) { const [name, setName] = useState(""); const [email, setEmail] = useState(""); const [pass, setPass] = useState(""); const [l, setL] = useState(false); const [err, setErr] = useState(""); return <div><Input label="Jméno" value={name} onChange={e => setName(e.target.value)} /><Input label="Email" value={email} onChange={e => setEmail(e.target.value)} /><Input label="Heslo (min. 6)" type="password" value={pass} onChange={e => setPass(e.target.value)} />{err && <p style={{ color: "var(--red)", fontSize: 14, marginBottom: 8, padding: 10, border: "1px solid var(--red)" }}>{err}</p>}<Btn warm disabled={l} onClick={async () => { setErr(""); if (!name.trim() || !email || !pass) return setErr("Vyplňte vše"); if (pass.length < 6) return setErr("Min. 6 znaků"); setL(true); try { const r = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=${import.meta.env.VITE_FIREBASE_API_KEY}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password: pass, displayName: name.trim(), returnSecureToken: false }) }); const d = await r.json(); if (d.error) { setErr(d.error.message); setL(false); return; } await setDoc(doc(db, "users", d.localId), { name: name.trim(), email, role: "employee", notify: false, notifyEmail: "", fcmToken: null, defaultSchedule: null, setupDone: false, vacationTotal: 20, sickTotal: 5, whateverTotal: 3, vacationUsed: 0, sickUsed: 0, whateverUsed: 0, createdAt: new Date().toISOString() }); onDone(`Přidán: ${name.trim()}`); } catch (e) { setErr(e.message); } setL(false); }} style={{ width: "100%" }}>Přidat</Btn></div>; }
function MoveForm({ curDay, curShift, onMove }) {
  const [day, setDay] = useState(curDay);
  const [shift, setShift] = useState(SHIFTS.find(s => s !== curShift) || curShift);
  const same = day === curDay && shift === curShift;
  return <div>
    <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
      <Sel label="Den" value={day} onChange={e => setDay(e.target.value)} options={DAYS.map(d => ({ value: d, label: d }))} />
      <Sel label="Směna" value={shift} onChange={e => setShift(e.target.value)} options={SHIFTS.map(s => ({ value: s, label: s }))} />
    </div>
    <Btn warm disabled={same} onClick={() => onMove(day, shift)} style={{ width: "100%", marginTop: 4, opacity: same ? .5 : 1 }}>Přesunout sem</Btn>
  </div>;
}

function NoteInput({ onSubmit }) { const [n, setN] = useState(""); return <div><Input value={n} onChange={e => setN(e.target.value)} placeholder="Přijdu o 20 min později" /><Btn warm onClick={() => onSubmit(n)} style={{ width: "100%", marginTop: 4 }}>Uložit poznámku</Btn></div>; }


function VacRangeF({ onSubmit }) {
  const [from, setFrom] = useState(""); const [to, setTo] = useState(""); const [type, setType] = useState("vacation");
  return <div>
    <Sel label="Typ" value={type} onChange={e => setType(e.target.value)} options={[{ value: "vacation", label: "🏖️ Dovolená" }, { value: "sick", label: "🤒 Sick Day" }, { value: "training", label: "📚 Školení" }, { value: "business_trip", label: "🚗 Služební cesta" }]} />
    <Input label="Od" type="date" value={from} onChange={e => setFrom(e.target.value)} />
    <Input label="Do" type="date" value={to} onChange={e => setTo(e.target.value)} />
    <Btn warm onClick={() => { if (!from || !to) return; onSubmit(from, to, type); }} style={{ width: "100%", marginTop: 8 }}>Zadat rozsah</Btn>
  </div>;
}

function ChangePassF({ onDone }) {
  const [np, setNp] = useState(""); const [np2, setNp2] = useState(""); const [l, setL] = useState(false); const [err, setErr] = useState("");
  return <div>
    <Input label="Nové heslo (min. 6)" type="password" value={np} onChange={e => setNp(e.target.value)} />
    <Input label="Nové heslo znovu" type="password" value={np2} onChange={e => setNp2(e.target.value)} />
    {err && <p style={{ color: "var(--red)", fontSize: 14, marginBottom: 8, padding: 10, border: "1px solid var(--red)" }}>{err}</p>}
    <Btn warm disabled={l} onClick={async () => {
      setErr(""); if (np.length < 6) return setErr("Min. 6 znaků"); if (np !== np2) return setErr("Hesla se neshodují");
      setL(true); try { await updatePassword(auth.currentUser, np); onDone(); } catch (e) { setErr(e.code === "auth/requires-recent-login" ? "Odhlaste se a přihlaste znovu" : e.message); } setL(false);
    }} style={{ width: "100%", marginTop: 8 }}>Změnit heslo</Btn>
  </div>;
}

function ChangeNotifF({ profile, onDone }) {
  const [email, setEmail] = useState(profile?.notifyEmail || profile?.email || "");
  const [en, setEn] = useState(profile?.notify || false);
  const [l, setL] = useState(false);
  return <div>
    <Toggle checked={en} onChange={setEn} label="Dostávat email notifikace" />
    {en && <Input label="Email pro notifikace" type="email" value={email} onChange={e => setEmail(e.target.value)} />}
    <Btn warm disabled={l} onClick={async () => {
      setL(true); await updateDoc(doc(db, "users", profile.id), { notify: en, notifyEmail: email }); setL(false); onDone();
    }} style={{ width: "100%", marginTop: 8 }}>Uložit</Btn>
  </div>;
}

function ChangeNameF({ profile, onDone }) {
  const [name, setName] = useState(profile?.name || "");
  const [l, setL] = useState(false); const [err, setErr] = useState("");
  return <div>
    <Input label="Celé jméno" value={name} onChange={e => setName(e.target.value)} />
    {err && <p style={{ color: "var(--red)", fontSize: 14, marginBottom: 8, padding: 10, border: "1px solid var(--red)" }}>{err}</p>}
    <Btn warm disabled={l} onClick={async () => {
      setErr(""); if (!name.trim()) return setErr("Jméno nesmí být prázdné");
      setL(true); try { await updateDoc(doc(db, "users", profile.id), { name: name.trim() }); if (auth.currentUser) await updateProfile(auth.currentUser, { displayName: name.trim() }); onDone(); } catch (e) { setErr(e.message); } setL(false);
    }} style={{ width: "100%", marginTop: 8 }}>Uložit jméno</Btn>
  </div>;
}

function DirectSwapF({ targetEmp, dateLabel, dateISO, targetDay, targetShift, onSubmit }) {
  const [comment, setComment] = useState("");
  return <div>
    <div style={{ padding: 16, background: "var(--bg3)", border: "1px solid var(--brd)", marginBottom: 16 }}>
      <div style={{ fontSize: 13, color: "var(--tx3)", textTransform: "uppercase", letterSpacing: 1, marginBottom: 8, fontFamily: "var(--font-head)" }}>Požádat o výměnu</div>
      <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
        <div style={{ width: 40, height: 40, background: "var(--acc2)", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 17, fontWeight: 600, color: "#fff" }}>{targetEmp.name.charAt(0)}</div>
        <div>
          <div style={{ fontWeight: 600, fontSize: 17, color: "var(--w)" }}>{targetEmp.name}</div>
          <div style={{ fontSize: 14, color: "var(--acc2)", fontFamily: "var(--font-mono)" }}>{dateLabel} · {targetShift}</div>
        </div>
      </div>
    </div>
    <Input label="Komentář (volitelné)" value={comment} onChange={e => setComment(e.target.value)} placeholder="Např. potřebuji ten den volno" />
    <Btn warm onClick={() => onSubmit(comment)} style={{ width: "100%", marginTop: 8 }}>⇄ Odeslat žádost</Btn>
  </div>;
}

/* ═══ MAIN APP ═══ */
// ═══ RANKY za vyřešené problémy (fixCount) ═══

export default function App() {
  const [authUser, setAuthUser] = useState(undefined); const [profile, setProfile] = useState(null);
  const [view, setView] = useState("schedule"); const [schedView, setSchedView] = useState("day");
  const [employees, setEmployees] = useState([]);
  const [intake, setIntake] = useState({}); const [intakeAllow, setIntakeAllow] = useState({}); const [schedMeta, setSchedMeta] = useState({});
  const [wo, setWo] = useState(0); const [schedule, setSchedule] = useState(null);
  const [absences, setAbsences] = useState({}); const [events, setEvents] = useState({});
  const [swaps, setSwaps] = useState([]); const [selCell, setSelCell] = useState(null); const [noteView, setNoteView] = useState(null);
  const [proposals, setProposals] = useState([]);
  const [allSchedules, setAllSchedules] = useState({}); const [pendingUsers, setPendingUsers] = useState([]); const [observers, setObservers] = useState([]); const [resolveTarget, setResolveTarget] = useState(null);
  const [showPerma, setShowPerma] = useState(false); const [showCompare, setShowCompare] = useState(false);
  const [modal, setModal] = useState(null); const [notifs, setNotifs] = useState([]);
  const [logs, setLogs] = useState([]); const [notes, setNotes] = useState({});
  const [rules, setRules] = useState({ ...RULE_DEFAULTS, allowAllDnD: false });
  const [theme, setTheme] = useState(() => localStorage.getItem("sf_theme") || "light");
  const [themePicker, setThemePicker] = useState(false);
  const [isMobile, setIsMobile] = useState(typeof window !== 'undefined' && window.innerWidth < 900);
  const [gyroOn, setGyroOn] = useState(gyroPref());
  const [installable, setInstallable] = useState(() => !!deferredInstall);
  useEffect(() => { const f = () => setInstallable(!!deferredInstall); window.addEventListener("sf-install", f); return () => window.removeEventListener("sf-install", f); }, []);
  const [selDay, setSelDay] = useState(Math.max(0, todayIdx));
  const [slideDir, setSlideDir] = useState('right');
  const viewKey = useRef(0);

  const goDay = i => { setSlideDir(i > selDay ? 'right' : 'left'); setSelDay(i); };
  const switchV = v => { viewKey.current++; setView(v); };

  useEffect(() => { document.documentElement.setAttribute("data-theme", theme); localStorage.setItem("sf_theme", theme); }, [theme]);
  // Skiny s vlastními písmy (pole fonts v src/skins.js) — Google Fonts přidat až při prvním zapnutí skinu
  useEffect(() => {
    const href = skinOf(theme).fonts; const id = `sf-fonts-${theme}`;
    if (!href || document.getElementById(id)) return;
    const l = document.createElement("link"); l.id = id; l.rel = "stylesheet"; l.href = href; document.head.appendChild(l);
  }, [theme]);
  useEffect(() => { const fn = () => setIsMobile(window.innerWidth < 900); window.addEventListener('resize', fn); return () => window.removeEventListener('resize', fn); }, []);

  const cw = useMemo(() => { const d = new Date(); d.setDate(d.getDate() + wo * 7); return d; }, [wo]);
  const wk = wKey(cw); const isA = profile?.role === "admin";
  // Člen = schválený účet. „pending" (čeká na schválení) nevidí žádná data — pravidla databáze ho nepustí.
  const isMember = profile?.role === "employee" || profile?.role === "admin";
  const ge = id => employees.find(e => e.id === id);
  // půldenní absence se nejdřív zeptá, která polovina směny
  // ── základní pomocníci komponenty (definovat PŘED prvním použitím) ──
  const notify = msg => { const n = { id: uid(), msg, time: new Date().toLocaleTimeString("cs") }; setNotifs(p => [n, ...p]); setTimeout(() => setNotifs(p => p.filter(x => x.id !== n.id)), 5000); };
  const log = async msg => { try { await addDoc(collection(db, "auditLog"), { msg, time: new Date().toISOString(), week: wk, userId: profile?.id }); } catch { } };
  const eN = (emp, msg) => { if (emp?.notify) callGAS("sendEmail", { to: emp.notifyEmail || emp.email, employeeName: emp.name, changeDescription: msg, weekLabel: fmtW(cw) }); };
  const [halfSel, setHalfSel] = useState(null); // výběr poloviny směny u půldne
  const [docSel, setDocSel] = useState(null); // Lékař: celý den, nebo část dne (od–do)
  // run(část, náhradníTyp, čas): u lékaře po části dne → typ half_doctor s časem
  const withHalf = (type, run) => type === "doctor" ? setDocSel({ run }) : String(type).startsWith("half_") ? setHalfSel({ type, run }) : run(null);
  // Merge saved schedule with default schedule for any new employees not yet in saved data
  const cs = useMemo(() => withDefaults(schedule, absences, employees, wk, rules.rotations, intake, intakeAllow), [schedule, employees, absences, wk, rules.rotations, intake, intakeAllow]);
  const wd = useMemo(() => getWeekDates(wo), [wo]);
  const wh = wd.map(d => HMAP[d] || null);
  // Analýza pravidel nového modelu (jen pracovní dny bez svátku)
  const analysis = useMemo(() => {
    const res = analyzeWeek(cs, absences, employees, rules, intake, intakeAllow);
    const isHol = day => !!wh[DAYS.indexOf(day)];
    return {
      violations: res.violations.filter(v => !v.day || !isHol(v.day)),
      problems: res.problems.filter(p => !isHol(p.day)),
      weeklyHO: res.weeklyHO,
    };
  }, [cs, absences, employees, rules, wh.join("|"), intake, intakeAllow]);

  // ═══ CELOROČNÍ NÁVRHY: problémy napříč všemi týdny ode dneška dál ═══
  const yearProblems = useMemo(() => {
    const todayISO = localISO(new Date());
    const curMon = wKey(new Date());
    const out = [];
    Object.keys(allSchedules).filter(k => k >= curMon).sort().slice(0, 60).forEach(wkKey => {
      const data = allSchedules[wkKey] || {};
      const abs = data.absences || {};
      const intk = data.intake || {}, intkA = data.intakeAllow || {};
      const entries = withDefaults(data.entries, abs, employees, wkKey, rules.rotations, intk, intkA); // doplní nové kolegy + rotace dvojic
      const monday = new Date(wkKey + "T00:00:00");
      const res = analyzeWeek(entries, abs, employees, rules, intk, intkA);
      res.problems.forEach(p => {
        const di = DAYS.indexOf(p.day); if (di < 0) return;
        const dd = new Date(monday); dd.setDate(monday.getDate() + di);
        const dISO = localISO(dd);
        if (dISO < todayISO || HMAP[dISO]) return; // jen ode dneška, bez svátků
        out.push({ ...p, weekKey: wkKey, dISO, dLabel: dd.toLocaleDateString("cs", { weekday: "short", day: "numeric", month: "numeric" }) });
      });
    });
    return out.sort((a, b) => a.dISO.localeCompare(b.dISO));
  }, [allSchedules, employees, rules]);

  // Přímá aplikace návrhu — transakce znovu ověří, že problém pořád trvá (žádné dvojí řešení)
  const applyProblemFix = async (weekKey, problemKey, alt) => {
    try {
      let status = "", remaining = 0, worseMsg = "";
      await runTransaction(db, async t => {
        const ref = doc(db, "schedules", weekKey);
        const snap = await t.get(ref);
        const data = snap.exists() ? snap.data() : {};
        const abs = data.absences || {};
        const intk = data.intake || {}, intkA = data.intakeAllow || {};
        const entries = withDefaults(data.entries, abs, employees, weekKey, rules.rotations, intk, intkA);
        const before = analyzeWeek(entries, abs, employees, rules, intk, intkA);
        const pBefore = before.problems.find(p => p.key === problemKey);
        if (!pBefore) { status = "gone"; return; }
        const trial = dc(entries); applyAlt(trial, alt);
        const after = analyzeWeek(trial, abs, employees, rules, intk, intkA);
        // Nové kritické porušení jinde v týdnu (porovnáváme konkrétní hlášky, ne jen počty)
        // Porovnáváme DRUH kritického porušení, ne přesné znění — čísla v hlášce se po částečné opravě mění
        const critSet = r => new Set(r.violations.filter(v => v.sev === "crit").map(v => `${v.day}|${v.msg.replace(/\d+/g, "#")}`));
        const cb = critSet(before), ca = critSet(after);
        const newCrit = [...ca].filter(x => !cb.has(x));
        if (newCrit.length) { status = "worse"; worseMsg = newCrit[0].split("|")[1]; return; }
        const pAfter = after.problems.find(p => p.key === problemKey);
        // Úpravu bereme i tehdy, když problém jen zmenší (chybí-li víc lidí, řeší se po krocích)
        const dB = pBefore.deficit ?? 1, dA = pAfter ? (pAfter.deficit ?? 1) : 0;
        if (pAfter && dA >= dB) { status = "nohelp"; return; }
        remaining = dA;
        t.set(ref, { entries: trial, weekStart: weekKey, modifiedAt: new Date().toISOString(), modifiedBy: profile?.id }, { mergeFields: ["entries", "weekStart", "modifiedAt", "modifiedBy"] });
        status = "ok";
      });
      if (status === "ok") {
        notify(remaining > 0 ? `Úprava provedena ✓ — ještě chybí ${remaining}, vyber další možnost` : "Úprava provedena ✓"); log(`Vyřešeno: ${altLabel(alt, ge)} (${weekKey})`);
        if (alt.empId) updateDoc(doc(db, "users", alt.empId), { fixCount: increment(1) }).catch(() => { });
        const e = ge(alt.empId); if (e && e.id !== profile.id) eN(e, `Úprava tvé směny: ${altLabel(alt, ge)} (${weekKey})`);
      } else if (status === "gone") notify("Tento problém už někdo vyřešil");
      else if (status === "worse") notify(`Nelze — vzniklo by: ${worseMsg}`);
      else if (status === "nohelp") notify("Tahle možnost problém nezlepší — zkus jinou");
    } catch (err) { console.error("applyProblemFix:", err); notify("Nepodařilo se uložit"); }
  };

  // Férovost: výpočet v schedule.js (computeFairness), tady jen napojení na živá data
  const fairness = useMemo(() => computeFairness(allSchedules, employees, rules.rotations), [allSchedules, employees, rules.rotations]);

  useEffect(() => { const u = onAuthStateChanged(auth, async u => { if (u) { setAuthUser(u); const s = await getDoc(doc(db, "users", u.uid)); if (s.exists()) setProfile({ id: u.uid, ...s.data() }); else setProfile({ id: u.uid, name: u.displayName || u.email, email: u.email, role: "pending", noDoc: true, setupDone: false }); initPush(u.uid); } else { setAuthUser(null); setProfile(null); } }); return u; }, []);
  useEffect(() => { if (!authUser || !isMember) return; const u = onSnapshot(collection(db, "users"), s => { noteListen("users", null); const e = s.docs.map(d => ({ id: d.id, ...d.data() })); setEmployees(e.filter(x => x.role !== "pending" && !x.bot && !x.observer)); setObservers(e.filter(x => x.role !== "pending" && !x.bot && x.observer)); setPendingUsers(e.filter(x => x.role === "pending")); /* bot (páteční snímek) do týmu nepatří; čekající bot se ale ukáže ke schválení. „Jen náhled" (observer): rozvrh vidí, ale do směn ani pravidel se nepočítá — employees = jen plánovaní členové */ if (profile) { const m = e.find(x => x.id === profile.id); if (m) setProfile(p => ({ ...p, ...m })); } }, e => noteListen("users", e)); return u; }, [authUser?.uid, profile?.id, isMember]);
  useEffect(() => { if (!authUser || !isMember) return; const u = onSnapshot(doc(db, "schedules", wk), s => { noteListen("schedule", null); if (s.exists()) { const d = s.data(); setSchedule(d.entries || null); setAbsences(d.absences || {}); setEvents(d.events || {}); setNotes(d.notes || {}); setIntake(d.intake || {}); setIntakeAllow(d.intakeAllow || {}); setSchedMeta({ at: d.modifiedAt, by: d.modifiedBy }); } else { setSchedule(null); setAbsences({}); setEvents({}); setNotes({}); setIntake({}); setIntakeAllow({}); setSchedMeta({}); } }, e => noteListen("schedule", e)); return u; }, [wk, authUser?.uid, isMember]);

  // Auto-sync GCal when ANY week's schedule changes affecting current user
  // Listens to schedules collection and syncs the affected week if user has events there
  const lastSyncRef = useRef({});
  const empRef = useRef(employees); useEffect(() => { empRef.current = employees; }, [employees]);
  const rulesRef = useRef(rules); useEffect(() => { rulesRef.current = rules; }, [rules]);
  useEffect(() => {
    if (!profile?.gcalEnabled || !profile?.id || !isMember) return;
    // POZOR: první snapshot doručí CELOU kolekci jako "added". Bez tohoto přeskočení
    // by se při každém načtení appky (a při každém obnovení listeneru) rozjel sync všech ~52 týdnů.
    let primed = false;
    const u = onSnapshot(collection(db, "schedules"), s => {
      if (!primed) { primed = true; return; }
      s.docChanges().forEach(change => {
        if (change.type !== "modified" && change.type !== "added") return;
        const data = change.doc.data();
        const weekId = change.doc.id;
        // Skip if our own change (avoid loop) or modified by us recently
        const userInvolved = (data.entries && Object.values(data.entries).some(day => Object.values(day).some(arr => arr.some(e => e.empId === profile.id)))) ||
          (data.absences && Object.keys(data.absences).some(k => k.startsWith(`${profile.id}__`)));
        if (!userInvolved) return;
        // Throttle: max once per 10s per week
        const now = Date.now();
        if (lastSyncRef.current[weekId] && now - lastSyncRef.current[weekId] < 10000) return;
        lastSyncRef.current[weekId] = now;
        // Only sync if token is available — silent
        if (!getGcalToken()) return;
        const weekDates = weekDatesFromMonday(weekId);
        setTimeout(() => {
          syncWeekToGCal(profile.id, weekDates, data.entries || null, empRef.current, data.absences || {}, weekDates[0], rulesRef.current?.rotations, data.intake, data.intakeAllow).catch(() => { });
        }, 2000);
      });
    });
    return u;
  }, [profile?.id, profile?.gcalEnabled, isMember]);
  useEffect(() => { if (!authUser || !isMember) return; const u = onSnapshot(collection(db, "swapRequests"), s => { noteListen("swapRequests", null); setSwaps(s.docs.map(d => ({ id: d.id, ...d.data() }))); }, e => noteListen("swapRequests", e)); return u; }, [authUser?.uid, isMember]);
  useEffect(() => { if (!authUser || !isMember) return; const ref = profile.role === "admin" ? collection(db, "changeProposals") : query(collection(db, "changeProposals"), where("affected", "array-contains", authUser.uid));
    const u = onSnapshot(ref, s => { noteListen("changeProposals", null); setProposals(s.docs.map(d => ({ id: d.id, ...d.data() }))); }, e => noteListen("changeProposals", e)); return u; }, [authUser?.uid, profile?.role, isMember]);
  // Všechny rozvrhy pro férovostní počítadla (malý tým → pár desítek dokumentů)
  useEffect(() => { if (!authUser || !isMember) return; const u = onSnapshot(collection(db, "schedules"), s => { noteListen("allSchedules", null); const m = {}; s.docs.forEach(d => m[d.id] = d.data()); setAllSchedules(m); }, e => noteListen("allSchedules", e)); return u; }, [authUser?.uid, isMember]);
  // Čekající účet sleduje JEN vlastní profil — jakmile ho admin schválí, appka se sama odemkne.
  useEffect(() => { if (!authUser || !profile || isMember) return; const u = onSnapshot(doc(db, "users", authUser.uid), s => { noteListen("me", null); if (s.exists()) setProfile({ id: authUser.uid, ...s.data() }); else setProfile(p => ({ ...p, role: "pending", noDoc: true })); }, e => noteListen("me", e)); return u; }, [authUser?.uid, isMember]);
  // Pravidla (vč. rotací). Stav načtení se zapisuje do <html data-rules>, aby ho viděl páteční bot;
  // chyba se už neztratí potichu (dřív chybějící oprávnění = tichý návrat k výchozím pravidlům bez rotací).
  useEffect(() => {
    if (!authUser || !isMember) return;
    const mark = v => { try { document.documentElement.dataset.rules = v; } catch { } };
    const u = onSnapshot(doc(db, "rules", "global"),
      s => { noteListen("rules", null); if (s.exists()) setRules(s.data()); mark(s.exists() ? `ok:${(s.data().rotations || []).length}` : "missing"); },
      err => { noteListen("rules", err); mark(`error:${err.code || err.message}`); });
    return u;
  }, [authUser?.uid, isMember]);
  useEffect(() => { if (!authUser || !isMember) return; const u = onSnapshot(collection(db, "auditLog"), s => { noteListen("auditLog", null); const a = s.docs.map(d => ({ id: d.id, ...d.data() })); a.sort((a, b) => (b.time || "").localeCompare(a.time || "")); setLogs(a.slice(0, 100)); }, e => noteListen("auditLog", e)); return u; }, [authUser?.uid, isMember]);

  const hardSync = async () => {
    notify("Synchronizuji…");
    try {
      if ("caches" in window) { const ks = await caches.keys(); await Promise.all(ks.map(k => caches.delete(k))); }
      if (navigator.serviceWorker) { const rs = await navigator.serviceWorker.getRegistrations(); await Promise.all(rs.map(r => r.unregister())); }
    } catch { }
    // cache-busting reload
    const u = new URL(window.location.href); u.searchParams.set("_sync", Date.now()); window.location.replace(u.toString());
  };

  /* ═══ TRANSAKČNÍ ZÁPIS — čte čerstvá data uvnitř transakce, aplikuje jen svou změnu.
     Tím se dva souběžné zásahy nepřepíšou (konec lost-update). ═══ */
  const txSchedule = (mutate, weekKey = wk) => {
    const ref = doc(db, "schedules", weekKey);
    return runTransaction(db, async t => {
      const snap = await t.get(ref);
      const data = snap.exists() ? snap.data() : {};
      const absences = data.absences ? { ...data.absences } : {};
      const entries = withDefaults(data.entries, absences, employees, weekKey, rules.rotations, data.intake, data.intakeAllow);
      const res = mutate({ entries, absences, intake: data.intake || {}, intakeAllow: data.intakeAllow || {} }) || {};
      const payload = { entries: res.entries || entries, weekStart: weekKey, modifiedAt: new Date().toISOString(), modifiedBy: profile?.id };
      const fields = ["entries", "weekStart", "modifiedAt", "modifiedBy"];
      if (res.absences) { payload.absences = res.absences; fields.push("absences"); }
      // mergeFields: vyjmenovaná pole se NAHRADÍ celá (smazané klíče absencí opravdu zmizí),
      // nevyjmenovaná (intake, intakeAllow, events, notes) zůstávají nedotčená.
      t.set(ref, payload, { mergeFields: fields });
    });
  };
  // Optimistické zobrazení pro autora + autoritativní transakce; onSnapshot pak sladí všechny
  const editSchedule = (mutate, msg) => {
    const opt = mutate({ entries: dc(cs), absences: { ...absences } }) || {};
    if (opt.entries) setSchedule(opt.entries);
    if (opt.absences) setAbsences(opt.absences);
    txSchedule(mutate)
      .then(() => { if (msg) notify(msg); if (profile?.gcalEnabled && getGcalToken()) setTimeout(() => syncWeekToGCal(profile.id, wd, opt.entries || cs, employees, opt.absences || absences, wk, rules.rotations, intake, intakeAllow).catch(() => {}), 1500); })
      .catch(err => { console.error("editSchedule:", err); notify("Změna se neuložila — zkuste to znovu"); });
  };

  // D&D: admin can move anyone, employee can move self within own team
  const canDrag = eid => isA || eid === profile?.id || rules?.allowAllDnD === true;
  const handleDrop = (targetDay, targetShift, e) => {
    e.preventDefault(); e.currentTarget.classList.remove("over");
    try {
      const d = JSON.parse(e.dataTransfer.getData("text/plain"));
      if (d.day === targetDay && d.shift === targetShift) return;
      // Permission: admin OR self OR global flag (jeden tým — bez týmového omezení)
      const allowedAll = rules?.allowAllDnD === true;
      if (!isA && !allowedAll && d.empId !== profile?.id) return;
      editSchedule(({ entries: s }) => {
        const f = s[d.day]?.[d.shift]; if (!f) return {};
        const i = f.findIndex(x => x.empId === d.empId); if (i === -1) return {};
        const [en] = f.splice(i, 1); en.isDefault = false;
        if (!s[targetDay]) s[targetDay] = {}; if (!s[targetDay][targetShift]) s[targetDay][targetShift] = [];
        s[targetDay][targetShift].push(en); return { entries: s };
      }, `Přesun: ${ge(d.empId)?.name}`);
    } catch { }
  };

  const moveE = (eid, fd, fs, td, ts) => editSchedule(({ entries: s }) => {
    const f = s[fd]?.[fs]; if (!f) return {};
    const i = f.findIndex(e => e.empId === eid); if (i === -1) return {};
    const [en] = f.splice(i, 1); en.isDefault = false;
    if (!s[td]) s[td] = {}; if (!s[td][ts]) s[td][ts] = []; s[td][ts].push(en); return { entries: s };
  }, `Přesun: ${ge(eid)?.name}`);
  const togHO = (day, sh, eid) => editSchedule(({ entries: s }) => {
    const en = s[day]?.[sh]?.find(e => e.empId === eid); if (en) { en.ho = !en.ho; en.isDefault = false; } return { entries: s };
  }, "HO přepnuto");

  // ABSENCE: transakční zápis (řeší souběh) + increment počítadla
  const addAbs = async (eid, day, type, part, time) => {
    if (!isA && eid !== profile.id) return;
    const absKey = fsKey(eid, day);
    const emp = ge(eid);
    const half = String(type).startsWith("half_");
    try {
      await txSchedule(({ entries: s, absences: a }) => {
        if (half) {
          // půlden = člověk zůstává ve směně, jen se označí která polovina chybí
          let found = false;
          SHIFTS.forEach(sh => (s[day]?.[sh] || []).forEach(e => { if (e.empId === eid) { e.halfAbs = type; e.halfPart = part || "first"; if (time) e.halfTime = time; else delete e.halfTime; found = true; } }));
          const dsh = emp?.defaultSchedule?.[day];
          if (!found && SHIFTS.includes(dsh)) {
            if (!s[day]) s[day] = {}; if (!s[day][dsh]) s[day][dsh] = [];
            s[day][dsh].push({ empId: eid, ho: emp.defaultSchedule[`${day}_ho`] || false, isDefault: true, halfAbs: type, halfPart: part || "first", ...(time ? { halfTime: time } : {}) });
          }
        } else {
          SHIFTS.forEach(sh => { if (s[day]?.[sh]) s[day][sh] = s[day][sh].filter(e => e.empId !== eid); });
        }
        return { entries: s, absences: { ...a, [absKey]: type } };
      });
      // optimistické lokální sladění
      setAbsences(prev => ({ ...prev, [absKey]: type }));
      if (emp && !["doctor", "half_doctor", "training", "half_ho", "business_trip"].includes(type)) {
        const f = type === "sick" ? "sickUsed" : type === "vacation" || type === "half_vacation" ? "vacationUsed" : type === "whatever" ? "whateverUsed" : null;
        if (f) await updateDoc(doc(db, "users", eid), { [f]: increment(type.startsWith("half_") ? 0.5 : 1) });
      }
      const al = (ABS.find(a => a.id === type)?.label || type) + (time ? ` ${time}` : "");
      notify(`${emp?.name}: ${al}`); log(`${emp?.name}: ${al} ${day}`);
      if (profile?.gcalEnabled && getGcalToken() && eid === profile.id) {
        setTimeout(() => syncWeekToGCal(profile.id, wd, cs, employees, { ...absences, [absKey]: type }, wk, rules.rotations, intake, intakeAllow).catch(() => {}), 1500);
      }
    } catch (err) { console.error("addAbs:", err); notify("Chyba: " + err.message); }
  };

  // Absence for a date range (vacation etc)
  const addAbsRange = async (fromISO, toISO, type, forId, part, time) => {
    const eid = forId || profile.id;
    const half = String(type).startsWith("half_");
    const emp0 = ge(eid);
    let current = new Date(fromISO + "T00:00:00");
    const end = new Date(toISO + "T00:00:00");
    let count = 0;
    while (current <= end) {
      const dow = current.getDay();
      if (dow >= 1 && dow <= 5) { // skip weekends
        const dayName = DAYS[dow - 1];
        const weekStart = wKey(current);
        const ak = fsKey(eid, dayName);
        await txSchedule(({ entries: s, absences: a }) => {
          if (half) {
            let found = false;
            SHIFTS.forEach(sh => (s[dayName]?.[sh] || []).forEach(e => { if (e.empId === eid) { e.halfAbs = type; e.halfPart = part || "first"; if (time) e.halfTime = time; else delete e.halfTime; found = true; } }));
            const dsh = emp0?.defaultSchedule?.[dayName];
            if (!found && SHIFTS.includes(dsh)) {
              if (!s[dayName]) s[dayName] = {}; if (!s[dayName][dsh]) s[dayName][dsh] = [];
              s[dayName][dsh].push({ empId: eid, ho: emp0.defaultSchedule[`${dayName}_ho`] || false, isDefault: true, halfAbs: type, halfPart: part || "first", ...(time ? { halfTime: time } : {}) });
            }
          } else {
            SHIFTS.forEach(sh => { if (s[dayName]?.[sh]) s[dayName][sh] = s[dayName][sh].filter(e => e.empId !== eid); });
          }
          return { entries: s, absences: { ...a, [ak]: type } };
        }, weekStart);
        if (weekStart === wk) setAbsences(prev => ({ ...prev, [ak]: type }));
        count++;
      }
      current.setDate(current.getDate() + 1);
    }
    // Update day counter
    const emp = ge(eid);
    if (emp && !["doctor", "half_doctor", "training", "half_ho", "business_trip"].includes(type)) {
      const f = type === "sick" ? "sickUsed" : (type === "vacation" || type === "half_vacation") ? "vacationUsed" : type === "whatever" ? "whateverUsed" : null;
      if (f) await updateDoc(doc(db, "users", eid), { [f]: increment(half ? count * 0.5 : count) });
    }
    notify(`${ABS.find(a => a.id === type)?.label}: ${count} dní zadáno`);
    log(`Rozsah: ${type} ${fromISO} — ${toISO}`);
  };

  const removeAbs = async (eid, day, weekKey, knownType) => {
    const k = fsKey(eid, day);
    const emp = ge(eid);
    const prevType = knownType !== undefined ? knownType : absences[k];
    try {
      await txSchedule(({ entries: s, absences: a }) => {
        // Půlden: člověk ve směně zůstal → stačí sundat označení, umístění (i ruční) se zachová
        if (!isFullAbs(a[k] ?? prevType)) {
          SHIFTS.forEach(sh => (s[day]?.[sh] || []).forEach(e => { if (e.empId === eid) { delete e.halfAbs; delete e.halfPart; } }));
          const na = { ...a }; delete na[k];
          return { entries: s, absences: na };
        }
        SHIFTS.forEach(sh => { if (s[day]?.[sh]) s[day][sh] = s[day][sh].filter(e => e.empId !== eid); });
        if (emp?.defaultSchedule?.[day]) {
          const shift = emp.defaultSchedule[day];
          if (SHIFTS.includes(shift)) { if (!s[day]) s[day] = {}; if (!s[day][shift]) s[day][shift] = []; s[day][shift].push({ empId: eid, ho: emp.defaultSchedule[`${day}_ho`] || false, isDefault: true }); }
        }
        const na = { ...a }; delete na[k];
        return { entries: s, absences: na };
      }, weekKey);
      if (!weekKey || weekKey === wk) setAbsences(prev => { const n = { ...prev }; delete n[k]; return n; });
      // refundace počítadla (dřív se nevracelo)
      if (emp && prevType && !["doctor", "training", "half_ho", "business_trip"].includes(prevType)) {
        const f = prevType === "sick" ? "sickUsed" : prevType === "vacation" || prevType === "half_vacation" ? "vacationUsed" : prevType === "whatever" ? "whateverUsed" : null;
        if (f) await updateDoc(doc(db, "users", eid), { [f]: increment(prevType.startsWith("half_") ? -0.5 : -1) });
      }
      notify("Nepřítomnost odebrána, směna obnovena");
      if (profile?.gcalEnabled && getGcalToken() && eid === profile.id) {
        setTimeout(() => syncWeekToGCal(profile.id, wd, cs, employees, absences, wk, rules.rotations, intake, intakeAllow).catch(() => {}), 1500);
      }
    } catch (err) { console.error("removeAbs:", err); notify("Chyba"); }
  };

  const saveNote = async (eid, day, shift, note) => {
    const key = fsKey(eid, day, shift.replace(":", ""));
    const newNotes = { ...notes, [key]: note };
    setNotes(newNotes);
    try {
      await setDoc(doc(db, "schedules", wk), { notes: newNotes }, { merge: true });
      notify("Poznámka uložena");
    } catch (err) { console.error("saveNote:", err); notify("Chyba poznámky"); }
  };

  const addEv = async (day, et, note) => { await setDoc(doc(db, "schedules", wk), { [`events.${day}`]: { type: et, note, title: EVTS.find(e => e.id === et)?.label } }, { merge: true }); notify("Událost přidána"); };
  const mkSwap = async (rid, dateISO, sh, comment) => {
    // Compute correct week and day from picked date
    const date = new Date(dateISO + "T00:00:00");
    const dow = date.getDay();
    if (dow === 0 || dow === 6) { notify("Víkend nelze"); return; }
    const day = DAYS[dow - 1];
    const swWk = wKey(date);
    await addDoc(collection(db, "swapRequests"), { rid, day, sh, week: swWk, dateISO, status: "open", comment: comment || "", created: new Date().toISOString() });
    // Notify same-team members
    const requester = ge(rid);
    if (requester) {
      const teamMembers = employees.filter(e => e.id !== rid && e.role !== "admin" && e.notify);
      const msg = `${requester.name} žádá o výměnu: ${day} ${dateISO} ${sh}${comment ? ` — "${comment}"` : ""}`;
      teamMembers.forEach(m => callGAS("sendEmail", { to: m.notifyEmail || m.email, employeeName: m.name, changeDescription: msg, weekLabel: dateISO }));
    }
    notify("Žádost odeslána");
  };

  const doSwap = async (swId, aid) => {
    const sw = swaps.find(s => s.id === swId);
    if (!sw) { console.error("[SWAP] Žádost nenalezena", swId); notify("Žádost nenalezena"); return; }
    console.log("[SWAP] Start:", { swapId: swId, week: sw.week, day: sw.day, shift: sw.sh, requesterId: sw.rid, acceptorId: aid, currentViewWeek: wk });
    try {
      let weekSched, weekAbs;
      if (sw.week === wk) {
        weekSched = dc(cs); weekAbs = absences;
        console.log("[SWAP] Using current view schedule");
      } else {
        console.log("[SWAP] Loading schedule from Firestore for week:", sw.week);
        const snap = await getDoc(doc(db, "schedules", sw.week));
        if (snap.exists()) {
          const d = snap.data();
          weekAbs = d.absences || {};
          weekSched = withDefaults(d.entries, weekAbs, employees, sw.week, rules.rotations, d.intake, d.intakeAllow);
          console.log("[SWAP] Loaded existing doc, has entries:", !!d.entries);
        } else {
          weekAbs = {};
          weekSched = withDefaults(null, weekAbs, employees, sw.week, rules.rotations, {}, {});
          console.log("[SWAP] Doc doesnt exist, using buildDef");
        }
      }
      // Print who's where on requested day
      const dayState = {};
      SHIFTS.forEach(sh => { dayState[sh] = (weekSched[sw.day]?.[sh] || []).map(e => e.empId); });
      console.log("[SWAP] Day state for", sw.day, ":", dayState);

      let aSh = null;
      SHIFTS.forEach(sh => { if (!aSh && weekSched[sw.day]?.[sh]?.some(e => e.empId === aid)) aSh = sh; });
      console.log("[SWAP] Acceptor shift on this day:", aSh || "(none)");

      const reqShiftEntries = weekSched[sw.day]?.[sw.sh] || [];
      const re = reqShiftEntries.find(e => e.empId === sw.rid);
      console.log("[SWAP] Requester in expected shift:", !!re);

      if (!re) {
        console.warn("[SWAP] Requester not in expected shift - cancelling");
        notify("Žadatel již není v této směně");
        await updateDoc(doc(db, 'swapRequests', swId), { status: 'cancelled', reason: 'requester not in shift', resolvedAt: new Date().toISOString() });
        return;
      }
      if (aSh && aSh !== sw.sh) {
        console.log("[SWAP] Performing swap between shifts:", aSh, "<->", sw.sh);
        const ae = weekSched[sw.day][aSh].find(e => e.empId === aid);
        weekSched[sw.day][sw.sh] = weekSched[sw.day][sw.sh].filter(e => e.empId !== sw.rid);
        weekSched[sw.day][aSh] = weekSched[sw.day][aSh].filter(e => e.empId !== aid);
        weekSched[sw.day][sw.sh].push({ ...ae, empId: aid, isDefault: false });
        weekSched[sw.day][aSh].push({ ...re, empId: sw.rid, isDefault: false });
      } else if (aSh === sw.sh) {
        console.warn("[SWAP] Both already on same shift");
        notify("Jste již na stejné směně");
        return;
      } else {
        console.log("[SWAP] Acceptor has no shift this day, taking requester's place");
        weekSched[sw.day][sw.sh] = weekSched[sw.day][sw.sh].filter(e => e.empId !== sw.rid);
        weekSched[sw.day][sw.sh].push({ empId: aid, ho: re.ho || false, isDefault: false });
      }
      console.log("[SWAP] Writing to Firestore week:", sw.week);
      await setDoc(doc(db, "schedules", sw.week), { entries: weekSched, weekStart: sw.week, modifiedAt: new Date().toISOString(), modifiedBy: profile?.id }, { mergeFields: ["entries", "weekStart", "modifiedAt", "modifiedBy"] });
      console.log("[SWAP] Schedule write OK");
      if (sw.week === wk) setSchedule(weekSched);
      await updateDoc(doc(db, 'swapRequests', swId), { status: 'done', aid, resolvedAt: new Date().toISOString() });
      console.log("[SWAP] Request marked done");
      const reqEmp = ge(sw.rid); const accEmp = ge(aid);
      const msg = `Výměna: ${reqEmp?.name} ↔ ${accEmp?.name} (${sw.day} ${sw.sh})`;
      notify('Výměna OK ✓'); log(msg);
      [reqEmp, accEmp].forEach(e => { if (e?.notify) callGAS("sendEmail", { to: e.notifyEmail || e.email, employeeName: e.name, changeDescription: msg, weekLabel: sw.dateISO || sw.week }); });
    } catch (err) {
      console.error("[SWAP] FAILED:", err);
      notify('Chyba výměny: ' + err.message);
    }
  };
  // ═══ SCHVALOVÁNÍ NOVÝCH ÚČTŮ (admin) ═══
  // Jen náhled: člen vidí rozvrh, ale není ve směnách a nepočítá se do pravidel, férovosti ani statistik (smí měnit jen admin — viz firestore.rules)
  const setObserver = async (emp, on) => {
    if (on && !confirm(`${emp.name}: přepnout na „jen náhled"?\n\nRozvrh dál uvidí, ale nebude ve směnách a nezapočítá se do pravidel ani statistik.`)) return;
    try { await updateDoc(doc(db, "users", emp.id), { observer: on }); notify(on ? `${emp.name}: jen náhled ✓` : `${emp.name}: zpět ve směnách ✓`); log(on ? `Jen náhled (bez směn): ${emp.name}` : `Zpět ve směnách: ${emp.name}`); }
    catch (err) { notify("Chyba: " + err.message); }
  };
  const approveUser = async u => {
    try { await updateDoc(doc(db, "users", u.id), { role: "employee", approvedAt: new Date().toISOString(), approvedBy: profile?.id }); notify(`${u.name} schválen ✓`); log(`Schválen nový člen: ${u.name}`); }
    catch (err) { notify("Chyba: " + err.message); }
  };
  const rejectUser = async u => {
    if (!confirm(`Zamítnout žádost ${u.name} (${u.email || ""})?\n\nÚčet nezíská přístup k datům. Může požádat znovu.`)) return;
    try { await deleteDoc(doc(db, "users", u.id)); notify("Žádost zamítnuta"); log(`Zamítnuta žádost: ${u.name}`); }
    catch (err) { notify("Chyba: " + err.message); }
  };
  // Čekající bez profilu (zamítnutý) může požádat znovu
  const requestAccess = async () => {
    try {
      await setDoc(doc(db, "users", authUser.uid), { name: profile?.name || authUser.email, email: authUser.email, role: "pending", notify: false, notifyEmail: "", fcmToken: null, defaultSchedule: null, setupDone: false, vacationTotal: 20, sickTotal: 5, whateverTotal: 3, vacationUsed: 0, sickUsed: 0, whateverUsed: 0, createdAt: new Date().toISOString() });
      setProfile(p => ({ ...p, noDoc: false }));
    } catch (err) { alert("Chyba: " + err.message); }
  };
  const delUser = async eid => { if (!confirm(`Smazat ${ge(eid)?.name}?`)) return; await deleteDoc(doc(db, "users", eid)); notify("Smazán"); };

  /* ═══ NÁVRHY ZMĚN (admin + dotčení) ═══ */
  const createProposal = async (alt, why, extraConsents = {}) => {
    const label = altLabel(alt, ge);
    await addDoc(collection(db, "changeProposals"), {
      week: wk, alt, label, why: why || "", affected: [alt.empId],
      consents: { ...(isA ? { admin: true } : {}), ...extraConsents },
      status: "open", created: new Date().toISOString(), createdBy: profile.id,
    });
    const emp = ge(alt.empId);
    if (emp && emp.id !== profile.id) eN(emp, `Nový návrh ke schválení: ${label}${why ? ` (${why})` : ""}`);
    notify("Návrh odeslán ke schválení"); log(`Návrh: ${label}`);
  };

  const applyProposal = async p => {
    let entries, weekAbs;
    if (p.week === wk) { entries = dc(cs); weekAbs = absences; }
    else {
      const snap = await getDoc(doc(db, "schedules", p.week));
      const d = snap.exists() ? snap.data() : {};
      weekAbs = d.absences || {};
      entries = withDefaults(d.entries, weekAbs, employees, p.week, rules.rotations, d.intake, d.intakeAllow);
    }
    applyAlt(entries, p.alt);
    await setDoc(doc(db, "schedules", p.week), { entries, weekStart: p.week, modifiedAt: new Date().toISOString(), modifiedBy: profile?.id }, { mergeFields: ["entries", "weekStart", "modifiedAt", "modifiedBy"] });
    if (p.week === wk) setSchedule(entries);
    await updateDoc(doc(db, "changeProposals", p.id), { status: "done", resolvedAt: new Date().toISOString() });
    notify("Změna provedena ✓"); log(`Schváleno: ${p.label}`);
    p.affected.forEach(eid => { const e = ge(eid); if (e) eN(e, `Schválená změna rozvrhu: ${p.label}`); });
  };

  const consentProposal = async p => {
    const who = isA ? "admin" : profile.id;
    if (who !== "admin" && !p.affected.includes(profile.id)) return;
    const consents = { ...(p.consents || {}), [who]: true };
    const required = ["admin", ...p.affected];
    const complete = required.every(r => consents[r]);
    await updateDoc(doc(db, "changeProposals", p.id), { [`consents.${who}`]: true });
    if (complete) await applyProposal({ ...p, consents });
    else notify("Souhlas zaznamenán");
  };

  const rejectProposal = async p => {
    if (!isA && !p.affected.includes(profile.id)) return;
    await updateDoc(doc(db, "changeProposals", p.id), { status: "rejected", rejectedBy: profile.id, resolvedAt: new Date().toISOString() });
    notify("Návrh zamítnut"); log(`Zamítnuto: ${p.label}`);
  };

  // Žádost zaměstnance o (zrušení) HO — validace proti pravidlům, pak návrh adminovi
  const requestHO = async (day, grant) => {
    const alt = { kind: grant ? "grantHO" : "dropHO", empId: profile.id, day };
    if (grant) {
      if (intake[day] && !(intakeAllow[day] || []).includes(profile.id)) { notify(`${day} je den Nástupů — HO jen s výjimkou od admina`); return; }
      if ((analysis.weeklyHO[profile.id] || 0) >= (rules.hoPerWeek ?? 2)) { notify(`Strop ${rules.hoPerWeek ?? 2}× HO týdně je vyčerpán`); return; }
      const sim = applyAlt(dc(cs), alt);
      const res = analyzeWeek(sim, absences, employees, rules, intake, intakeAllow);
      const crit = res.violations.find(v => v.sev === "crit" && v.day === day);
      if (crit) { notify(`Nelze: ${crit.msg}`); return; }
      if (res.violations.some(v => v.sev === "warn" && v.day === day && v.msg.includes("na HO"))) { notify(`Nelze: ${day} je HO kapacita plná`); return; }
    }
    await createProposal(alt, grant ? "žádost o home office" : "žádost o zrušení home office", { [profile.id]: true });
  };

  // ═══ NASTAVENÍ: akce volané z obrazovky Nastavení (obsah beze změny, jen pojmenováno) ═══
  const installApp = async () => { const p = deferredInstall; if (!p) return; p.prompt(); const { outcome } = await p.userChoice; deferredInstall = null; setInstallable(false); notify(outcome === "accepted" ? "Aplikace se instaluje ✓" : "Instalace zrušena"); };
  const changeGyro = async v => {
    if (v && typeof DeviceOrientationEvent !== "undefined" && typeof DeviceOrientationEvent.requestPermission === "function") {
      try { if (await DeviceOrientationEvent.requestPermission() !== "granted") { notify("Přístup ke gyroskopu zamítnut"); return; } }
      catch { notify("Gyroskop není dostupný"); return; }
    }
    localStorage.setItem("sf_gyro", v ? "1" : "0"); setGyroOn(v); window.dispatchEvent(new Event("sf-gyro"));
  };
  const toggleGcal = async v => {
    if (v && !getGcalToken()) {
      const t = await gcalAuth();
      if (!t) { notify("Autorizace selhala"); return; }
    }
    await updateDoc(doc(db, "users", profile.id), { gcalEnabled: v });
    setProfile(p => ({ ...p, gcalEnabled: v }));
    notify(v ? "Google Calendar zapnut" : "Google Calendar vypnut");
  };
  const gcalSyncWeek = async () => {
    notify("Synchronizuji aktuální týden...");
    const res = await syncWeekToGCal(profile.id, wd, cs, employees, absences, wk, rules.rotations, intake, intakeAllow);
    notify(res.msg);
  };
  const gcalSyncYear = async () => {
    if (!confirm("Synchronizovat příštích 52 týdnů? Může trvat 1-3 minuty.")) return;
    notify("Spouštím sync celého roku...");
    const res = await syncRangeToGCal(profile.id, employees, db, 52, msg => notify(msg), rules.rotations);
    notify(res.msg);
  };
  const gcalClearAll = async () => {
    if (!confirm("Smazat VŠECHNY události [ShiftFlow] z tvého Google kalendáře?\n\nProjde 2 roky zpět a 3 roky dopředu. Rozvrh v aplikaci zůstane nedotčený — smažou se jen události v kalendáři.")) return;
    notify("Mažu události z kalendáře…");
    const now = new Date();
    const from = new Date(now.getFullYear() - 2, 0, 1).toISOString();
    const to = new Date(now.getFullYear() + 3, 0, 1).toISOString();
    try {
      const n = await gcalSerial(() => clearShiftFlowEvents(from, to));
      notify(n > 0 ? `Smazáno ${n} událostí z kalendáře` : "Žádné události ShiftFlow nenalezeny");
    } catch { notify("Mazání selhalo — zkus to znovu"); }
  };
  const gcalDisconnect = () => { localStorage.removeItem("sf_gcal_token"); notify("Token odstraněn — při dalším sync budete znovu autorizovat"); };
  const saveRules = async newRules => { await setDoc(doc(db, "rules", "global"), newRules); notify("Uloženo"); };
  const resetWeek = async () => {
    if (!confirm(`Resetovat týden ${fmtW(cw)}?\n\nSmaže VŠECHNO v tomto týdnu — ruční úpravy, zadané dovolené a nemoci, Nástupy i poznámky. Rozvrh se vrátí ke stálému. Nelze vrátit zpět.`)) return;
    await deleteDoc(doc(db, "schedules", wk)); notify("Týden resetován");
  };

  // ═══ TÝM: ruční úprava počtu vyřešených problémů (nikdy pod nulu) ═══
  const adjustFixCount = (emp, delta) => {
    if (delta < 0 && (emp.fixCount || 0) <= 0) return;
    updateDoc(doc(db, "users", emp.id), { fixCount: increment(delta) }).catch(() => notify("Chyba"));
  };

  // ═══ STÁLÝ ROZVRH: uložení výchozího rozvrhu člena (volá DefaultsView) ═══
  const saveDefaultSchedule = async (empId, schedule) => {
    try { await updateDoc(doc(db, "users", empId), { defaultSchedule: schedule, setupDone: true }); notify("Stálý rozvrh uložen"); }
    catch (err) { notify("Chyba: " + err.message); throw err; }
  };

  // ═══ VÝMĚNY: zrušení vlastní žádosti / smazání adminem ═══
  const cancelSwap = async (sw, dateLabel) => { if (!confirm("Zrušit žádost?")) return; try { await deleteDoc(doc(db, "swapRequests", sw.id)); notify("Zrušeno"); log(`Zrušena žádost: ${dateLabel}`); } catch (err) { notify("Chyba: " + err.message); } };
  const deleteSwap = async sw => { if (!confirm("Smazat žádost?")) return; try { await deleteDoc(doc(db, "swapRequests", sw.id)); notify("Smazáno"); } catch { notify("Chyba"); } };

  // ═══ NÁSTUPY (admin) ═══
  const toggleIntake = async day => {
    const on = !intake[day];
    setIntake(p => ({ ...p, [day]: on })); // optimistické
    try {
      await runTransaction(db, async t => {
        const ref = doc(db, "schedules", wk); const snap = await t.get(ref);
        const cur = (snap.exists() && snap.data().intake) || {};
        t.set(ref, { intake: { ...cur, [day]: on }, weekStart: wk, modifiedAt: new Date().toISOString(), modifiedBy: profile?.id }, { merge: true });
      });
      notify(on ? `${day} označen jako Nástupy` : `${day} už není Nástupy`); log(`Nástupy ${day}: ${on ? "zapnuto" : "vypnuto"}`);
    } catch (e) { setIntake(p => ({ ...p, [day]: !on })); notify("Nepodařilo se uložit"); }
  };
  const allowIntakeException = async (day, eid) => {
    if ((intakeAllow[day] || []).includes(eid)) return;
    setIntakeAllow(p => ({ ...p, [day]: [...(p[day] || []), eid] }));
    try {
      await runTransaction(db, async t => {
        const ref = doc(db, "schedules", wk); const snap = await t.get(ref);
        const cur = (snap.exists() && snap.data().intakeAllow) || {};
        const list = cur[day] || [];
        if (!list.includes(eid)) t.set(ref, { intakeAllow: { ...cur, [day]: [...list, eid] }, weekStart: wk, modifiedAt: new Date().toISOString() }, { merge: true });
      });
      notify(`Výjimka pro ${ge(eid)?.name} v ${day}`); log(`Nástupy výjimka: ${ge(eid)?.name} ${day}`);
    } catch (e) { notify("Nepodařilo se uložit"); }
  };


  // Aplikace stálého rozvrhu na týden — přepíše entries, ale zachová absence (vyřadí nepřítomné)
  const applyDefaultToWeek = (weekKey = wk) => txSchedule(({ entries: prev, absences, intake: intk, intakeAllow: intkA }) => {
    const def = applyRotations(buildDef(employees), weekKey, rules.rotations, absences, intk, intkA);
    Object.entries(absences || {}).forEach(([k, t]) => {
      const parts = k.split("__"); const day = parts[parts.length - 1]; const eid = parts.slice(0, -1).join("__");
      if (isFullAbs(t)) { SHIFTS.forEach(sh => { if (def[day]?.[sh]) def[day][sh] = def[day][sh].filter(e => e.empId !== eid); }); return; }
      // půlden: zůstává ve směně, jen nese označení (a zachová zvolenou polovinu dne)
      let part = "first"; SHIFTS.forEach(sh => (prev?.[day]?.[sh] || []).forEach(e => { if (e.empId === eid && e.halfPart) part = e.halfPart; }));
      SHIFTS.forEach(sh => (def[day]?.[sh] || []).forEach(e => { if (e.empId === eid) { e.halfAbs = t; e.halfPart = part; } }));
    });
    return { entries: def };
  }, weekKey);
  const applyDefaultCurrentWeek = async () => {
    if (!confirm(`Aplikovat stálý rozvrh na týden ${fmtW(cw)}? Přepíše ruční úpravy tohoto týdne (absence zůstanou zohledněné).`)) return;
    await applyDefaultToWeek(wk); notify("Stálý rozvrh aplikován na týden"); log(`Stálý rozvrh → ${wk}`);
  };
  const applyDefaultYear = async (skipConfirm = false) => {
    if (!skipConfirm && !confirm("Aplikovat stálý rozvrh na příštích 52 týdnů od zobrazeného? Přepíše rozvrhy těchto týdnů. Může chvíli trvat.")) return;
    const start = new Date(wk + "T00:00:00"); let done = 0;
    for (let i = 0; i < 52; i++) { const d = new Date(start); d.setDate(d.getDate() + i * 7); await applyDefaultToWeek(wKey(d)); done++; if (i % 10 === 0) notify(`Aplikuji… ${done}/52`); }
    notify(`Stálý rozvrh aplikován na ${done} týdnů`); log(`Stálý rozvrh → 52 týdnů od ${wk}`);
  };
  const exportCSV = () => { let csv = "\ufeffDen,Směna,Jméno,HO\n"; DAYS.forEach(d => SHIFTS.forEach(sh => (cs[d]?.[sh] || []).forEach(en => { const e = ge(en.empId); if (e) csv += `${d},${sh},${e.name},${en.ho ? "Ano" : "Ne"}\n`; }))); const b = new Blob([csv], { type: "text/csv;charset=utf-8;" }); const u = URL.createObjectURL(b); Object.assign(document.createElement("a"), { href: u, download: `rozvrh_${wk}.csv` }).click(); };

  // ── Pohotovost a výpomoc L2 (dočasná sekce): standby/{YYYY-MM}, zapisovat smí každý člen, admin sekci skryje v Nastavení ──
  const [sbMonth, setSbMonth] = useState(() => sbMonthKey());
  const [sbDays, setSbDays] = useState({});
  const [sbBusy, setSbBusy] = useState(false);
  const [sbDenied, setSbDenied] = useState(false); // databáze sekci odmítá (v konzoli Firebase nejsou publikovaná aktuální pravidla)
  useEffect(() => {
    if (!authUser || !isMember || view !== "standby") return;
    const u = onSnapshot(doc(db, "standby", sbMonth), s => { setSbDenied(false); setSbDays(s.exists() ? (s.data().days || {}) : {}); }, err => err.code === "permission-denied" ? setSbDenied(true) : notify("Pohotovost: " + err.message));
    return () => { u(); setSbDays({}); };
  }, [authUser, isMember, view, sbMonth]);
  useEffect(() => { if (rules.standbyHidden && view === "standby") setView("schedule"); }, [rules.standbyHidden, view]);
  const sbTeam = useMemo(() => employees.filter(e => e.setupDone && !e.bot && e.role !== "admin").map(e => ({ id: e.id, name: e.name })).sort((a, b) => a.name.localeCompare(b.name, "cs")), [employees]);
  const sbAssign = async (iso, slot, uid) => {
    try {
      // merge vnořené mapy: souběžné úpravy různých políček se nepřepíšou; prázdné políčko = null
      await setDoc(doc(db, "standby", iso.slice(0, 7)), { days: { [iso]: { [slot]: uid || null } }, modifiedAt: new Date().toISOString(), modifiedBy: profile?.id || null }, { merge: true });
      const who = uid ? (ge(uid)?.name || "?") : "—"; const [, m, d] = iso.split("-").map(Number);
      log(`Pohotovost/L2 ${d}.${m}.: ${{ l2Day: "L2 den", l2Night: "L2 noc", oncall: "Pohotovost" }[slot]} → ${who}`);
    } catch (err) { notify("Chyba: " + err.message); }
  };
  const sbExport = async scope => {
    setSbBusy(true);
    try {
      const keys = scope === "year" ? Array.from({ length: 12 }, (_, i) => `${sbMonth.slice(0, 4)}-${String(i + 1).padStart(2, "0")}`) : [sbMonth];
      const months = [];
      for (const key of keys) {
        if (key === sbMonth) { months.push({ key, days: sbDays }); continue; }
        const snap = await getDoc(doc(db, "standby", key)); months.push({ key, days: snap.exists() ? (snap.data().days || {}) : {} });
      }
      const { downloadStandby } = await import("./standby-export.js");    // exceljs se načte až teď
      await downloadStandby(months, id => ge(id)?.name || "?", `pohotovost-L2-${scope === "year" ? sbMonth.slice(0, 4) : sbMonth}.xlsx`);
      notify("Export do Excelu hotový ✓");
    } catch (err) { notify("Export selhal: " + err.message); } finally { setSbBusy(false); }
  };
  const sbHide = async () => { if (!confirm("Skrýt sekci Pohotovost a L2 pro všechny?\n\nData zůstanou uložená, znovu ji zapneš v Nastavení → Pravidla směn.")) return; await saveRules({ ...rules, standbyHidden: true }); };

  // ── Přehled dovolených: mapa empId → { "YYYY-MM-DD": typ } pro zvolený rok ──
  const [vacYear, setVacYear] = useState(new Date().getFullYear());
  const [vacSel, setVacSel] = useState(null); // klik na buňku v přehledu dovolených
  const [nahledInfo, setNahledInfo] = useState(null); // stav pátečního snímku rozvrhu
  useEffect(() => {
    if (view !== "settings" || !isA) return;
    let dead = false;
    (async () => {
      try {
        const [d, h] = await Promise.all([
          fetch("/nahled/last.txt?c=" + Date.now()).then(r => r.ok ? r.text() : ""),
          fetch("/nahled/?c=" + Date.now()).then(r => r.ok ? r.text() : ""),
        ]);
        if (dead) return;
        setNahledInfo({ date: (d || "").trim(), week: (h.match(/og:title" content="Rozvrh na týden od ([^"]+)"/) || [])[1] || "" });
      } catch { if (!dead) setNahledInfo({ date: "", week: "" }); }
    })();
    return () => { dead = true; };
  }, [view, isA]);
  const vacMap = useMemo(() => {
    const m = {};
    Object.entries(allSchedules).forEach(([mon, data]) => {
      if (!data?.absences) return;
      const monday = new Date(mon + "T00:00:00");
      if (isNaN(monday)) return;
      Object.entries(data.absences).forEach(([k, type]) => {
        if (type === "half_ho" || !ABS.some(a => a.id === type)) return;   // všechny nepřítomnosti kromě ½ HO (to není nepřítomnost)
        const idx = k.lastIndexOf("__"); if (idx < 0) return;
        const empId = k.slice(0, idx), day = k.slice(idx + 2);
        const di = DAYS.indexOf(day); if (di < 0) return;
        const d = new Date(monday); d.setDate(monday.getDate() + di);
        if (d.getFullYear() !== vacYear) return;
        let part = null, time = null;
        if (String(type).startsWith("half_")) {
          const dd = data.entries?.[day] || {};
          Object.values(dd).forEach(arr => (arr || []).forEach(en => { if (en.empId === empId) { if (en.halfPart) part = en.halfPart; if (en.halfTime) time = en.halfTime; } }));
        }
        (m[empId] || (m[empId] = {}))[localISO(d)] = { type, part, time };
      });
    });
    return m;
  }, [allSchedules, vacYear]);

  if (authUser === undefined) return <div style={{ minHeight: "100vh", background: "var(--bg)", display: "flex", alignItems: "center", justifyContent: "center" }}><style>{CSS}</style><div style={{ color: "var(--tx3)", fontSize: 14, letterSpacing: 4, fontFamily: "var(--font-head)", animation: "pulse 1.5s infinite" }}>SHIFTFLOW</div></div>;
  if (!authUser) return <AuthScreen />;
  if (profile && !isMember) return <><style>{CSS}</style><PendingView profile={profile} onRequest={requestAccess} onSignOut={() => signOut(auth)} /></>;
  if (!profile) return <div style={{ minHeight: "100vh", background: "var(--bg)", display: "flex", alignItems: "center", justifyContent: "center", color: "var(--tx3)" }}><style>{CSS}</style>Načítání…</div>;
  if (!isA && !profile.setupDone) return <Setup profile={profile} onDone={() => setProfile(p => ({ ...p, setupDone: true }))} />;

  const openSw = swaps.filter(s => s.status === "open").sort((a, b) => (a.dateISO || a.week || "").localeCompare(b.dateISO || b.week || ""));
  const openProps = proposals.filter(p => p.status === "open").sort((a, b) => (a.created || "").localeCompare(b.created || ""));
  const visibleProps = openProps.filter(p => isA || p.affected?.includes(profile.id));
  const myPendingProps = openProps.filter(p => isA ? !p.consents?.admin : (p.affected?.includes(profile.id) && !p.consents?.[profile.id]));
  const probBadge = isA ? yearProblems.length : yearProblems.filter(pr => pr.alts.some(a => a.empId === profile.id)).length;
  const NAV = [{ id: "schedule", l: "Rozvrh", ic: "▦", b: 0 }, { id: "proposals", l: "Návrhy", ic: "⚑", b: myPendingProps.length + probBadge }, { id: "swaps", l: "Výměny", ic: "⇄", b: openSw.length }, ...(isA ? [{ id: "people", l: "Tým", ic: "◉", b: pendingUsers.length }] : []), { id: "stats", l: "Stats", ic: "◫", b: 0 }, { id: "vacation", l: "Dovolená", ic: "🏖", b: 0 }, ...(rules.standbyHidden ? [] : [{ id: "standby", l: "Pohotovost", ic: "☎", b: 0 }]), { id: "log", l: "Log", ic: "≡", b: 0 }, ...(isA ? [{ id: "defaults", l: "Stálý rozvrh", ic: "✎", b: 0 }] : []), { id: "settings", l: "Nastavení", ic: "⚙", b: 0 }];
  const dayHol = wh[selDay];
  const getEntries = (day, shift) => (cs[day]?.[shift] || []).filter(e => ge(e.empId));
  const getDayAbs = day => Object.entries(absences).filter(([k]) => k.endsWith(`__${day}`)).map(([k, t]) => ({ empId: k.split("__")[0], type: t })).filter(a => ge(a.empId));

  // Shift card renderer (reused in day + week views)

  return <div style={{ minHeight: "100vh", fontFamily: "var(--font-body)", color: "var(--tx)", display: "flex" }} data-theme={theme}>
    <style>{CSS}</style>
    <ParallaxBg />

    {/* TOASTS */}
    <div style={{ position: "fixed", top: 0, left: 0, right: 0, zIndex: 9999, padding: "8px 12px" }}>{notifs.map(n => <div key={n.id} className="gl" style={{ padding: "14px 16px", fontSize: 15, color: "var(--acc2)", display: "flex", gap: 10, alignItems: "center", marginBottom: 6, animation: "st .3s" }}><span style={{ flex: 1 }}>{n.msg}</span></div>)}</div>

    {/* SIDEBAR (desktop) */}
    {!isMobile && <SideNav view={view} setView={switchV} NAV={NAV} theme={theme} onPickTheme={() => setThemePicker(true)} />}

    {/* MAIN */}
    <div style={{ flex: 1, marginLeft: isMobile ? 0 : 200, paddingBottom: isMobile ? 80 : 20, position: "relative", zIndex: 1 }}>
      <header className="pg" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "12px 16px", borderBottom: "1px solid var(--bt)" }}>
        <div style={{ fontSize: 14, color: "var(--tx2)", fontFamily: "var(--font-head)" }}>{profile.name} · <Badge small color={isA ? "var(--amb)" : "var(--acc)"}>{isA ? "ADM" : "CREW"}</Badge></div>
        <div style={{ display: "flex", gap: 6 }}>
          <button onClick={hardSync} title="Sync — načíst čerstvý stav" style={{ background: "none", border: "1px solid var(--brd2)", color: "var(--acc2)", width: 38, height: 38, cursor: "pointer", fontSize: 15, display: "flex", alignItems: "center", justifyContent: "center" }}>⟳</button>
          {isMobile && <button onClick={() => setThemePicker(true)} aria-haspopup="dialog" aria-label={`Vzhled: ${skinOf(theme).name}, vybrat jiný`} style={{ background: "none", border: "1px solid var(--brd2)", width: 38, height: 38, cursor: "pointer", color: "var(--tx2)", fontSize: 14 }}>{skinOf(theme).icon}</button>}
          <button onClick={() => signOut(auth)} style={{ background: "none", border: "1px solid var(--brd2)", color: "var(--tx3)", width: 38, height: 38, cursor: "pointer", fontSize: 13 }}>↪</button>
        </div>
      </header>

      <main style={{ padding: 16, maxWidth: 1000, margin: "0 auto" }}>
        <div key={viewKey.current} className="avi">

          {/* ═══ SCHEDULE ═══ */}
          {view === "schedule" && <ScheduleView
            analysis={analysis} cs={cs} cw={cw} dayHol={dayHol} intake={intake} intakeAllow={intakeAllow} isA={isA} isMobile={isMobile} notes={notes} profile={profile} rules={rules} schedMeta={schedMeta} schedView={schedView} selDay={selDay} slideDir={slideDir} wd={wd} wh={wh} wo={wo}
            allowIntakeException={allowIntakeException} canDrag={canDrag} exportCSV={exportCSV} ge={ge} getDayAbs={getDayAbs} getEntries={getEntries} goDay={goDay} handleDrop={handleDrop} removeAbs={removeAbs} setModal={setModal} setNoteView={setNoteView} setSchedView={setSchedView} setSelCell={setSelCell} setShowCompare={setShowCompare} setShowPerma={setShowPerma} setWo={setWo} switchV={switchV} toggleIntake={toggleIntake} />}

          {/* ═══ OTHER VIEWS ═══ */}
          {view === "proposals" && <ProposalsView isA={isA} profile={profile} yearProblems={yearProblems} visibleProps={visibleProps} myPendingProps={myPendingProps} ge={ge}
            onApplyFix={applyProblemFix} onConsent={consentProposal} onReject={rejectProposal} />}

          {view === "swaps" && <SwapsView isA={isA} profile={profile} swaps={openSw} ge={ge}
            onAccept={sw => doSwap(sw.id, profile.id)} onCancel={cancelSwap} onDelete={deleteSwap}
            onNewRequest={() => setModal({ type: "swap", day: DAYS[selDay], shift: SHIFTS[0] })} />}

          {view === "people" && isA && <PeopleView employees={employees} observers={observers} onSetObserver={setObserver} pendingUsers={pendingUsers} onApprove={approveUser} onReject={rejectUser} onAdd={() => setModal("addMember")}
            onEditDays={emp => setModal({ type: "editDays", emp })} onDelete={delUser} onAdjustFixes={adjustFixCount} />}

          {view === "vacation" && <div>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, marginBottom: 20, borderBottom: "1px solid var(--brd)", paddingBottom: 12, flexWrap: "wrap" }}>
              <div style={{ fontSize: 20, fontWeight: 600, color: "var(--w)", fontFamily: "var(--font-head)", textTransform: "uppercase", letterSpacing: 2 }}>Dovolená {vacYear}</div>
              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <button aria-label="Předchozí rok" onClick={() => setVacYear(y => y - 1)} style={{ background: "none", border: "1px solid var(--brd2)", color: "var(--tx2)", width: 32, height: 32, cursor: "pointer" }}>‹</button>
                <span style={{ fontFamily: "var(--font-mono)", color: "var(--w)", minWidth: 46, textAlign: "center" }}>{vacYear}</span>
                <button aria-label="Další rok" onClick={() => setVacYear(y => y + 1)} style={{ background: "none", border: "1px solid var(--brd2)", color: "var(--tx2)", width: 32, height: 32, cursor: "pointer" }}>›</button>
              </div>
            </div>
            <div style={{ display: "flex", gap: 16, flexWrap: "wrap", alignItems: "center", marginBottom: 16, fontSize: 12, color: "var(--tx3)" }}>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}><span style={{ width: 14, height: 14, background: "var(--sd)", display: "inline-block" }} /> Dovolená</span>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}><span style={{ width: 14, height: 14, background: "linear-gradient(135deg,var(--sd) 50%,transparent 50%)", border: "1px solid var(--brd2)", display: "inline-block" }} /> ½ Dovolená (◤ 1. půle / ◢ 2. půle)</span>
              {ABS.filter(a => !["vacation", "half_vacation", "half_ho", "half_doctor"].includes(a.id)).map(a => <span key={a.id} style={{ display: "inline-flex", alignItems: "center", gap: 6 }}><span style={{ width: 14, height: 14, background: a.color, display: "inline-block" }} /> {a.label}</span>)}
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}><span style={{ width: 14, height: 14, background: "var(--brd)", display: "inline-block" }} /> Víkend / svátek</span>
            </div>
            {(() => {
              const team = employees.filter(e => e.setupDone && e.name !== "📸 Bot").sort((a, b) => a.name.localeCompare(b.name, "cs"));
              if (!team.length) return <Card>Žádní členové týmu.</Card>;
              const MES = ["Leden", "Únor", "Březen", "Duben", "Květen", "Červen", "Červenec", "Srpen", "Září", "Říjen", "Listopad", "Prosinec"];
              return <div style={{ display: "grid", gap: 16 }}>{MES.map((mName, mi) => {
                const dim = new Date(vacYear, mi + 1, 0).getDate();
                const days = Array.from({ length: dim }, (_, i) => i + 1);
                const total = team.reduce((n, e) => n + days.filter(d => ["vacation", "half_vacation"].includes(vacMap[e.id]?.[`${vacYear}-${String(mi + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`]?.type)).length, 0);   // počet dní = jen dovolená
                return <Card key={mi} style={{ padding: 0, overflow: "hidden" }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "10px 14px", borderBottom: "1px solid var(--brd)" }}>
                    <span style={{ fontFamily: "var(--font-head)", textTransform: "uppercase", letterSpacing: 1, color: "var(--w)", fontWeight: 600 }}>{mName}</span>
                    <span style={{ fontFamily: "var(--font-mono)", fontSize: 12, color: total ? "var(--sd)" : "var(--tx3)" }}>{total} dní</span>
                  </div>
                  <div style={{ overflowX: "auto" }}>
                    <table style={{ borderCollapse: "collapse", fontSize: 11, minWidth: "100%" }}>
                      <thead><tr>
                        <th style={{ position: "sticky", left: 0, background: "var(--bg)", zIndex: 1, textAlign: "left", padding: "4px 10px", color: "var(--tx3)", fontWeight: 500, borderBottom: "1px solid var(--brd)", minWidth: 92 }}>Člen</th>
                        {days.map(d => {
                          const dt = new Date(vacYear, mi, d); const wd = dt.getDay(); const iso = localISO(dt);
                          const off = wd === 0 || wd === 6 || HMAP[iso];
                          return <th key={d} title={HMAP[iso] || undefined} style={{ padding: "4px 0", width: 22, minWidth: 22, textAlign: "center", fontWeight: 500, color: off ? "var(--tx3)" : "var(--tx2)", background: off ? "var(--brd)" : "transparent", borderBottom: "1px solid var(--brd)", fontFamily: "var(--font-mono)" }}>{d}</th>;
                        })}
                      </tr></thead>
                      <tbody>{team.map(e => <tr key={e.id}>
                        <td style={{ position: "sticky", left: 0, background: "var(--bg)", zIndex: 1, padding: "4px 10px", color: "var(--w)", fontWeight: 500, whiteSpace: "nowrap", borderBottom: "1px solid var(--brd)" }}>{e.name}</td>
                        {days.map(d => {
                          const dt = new Date(vacYear, mi, d); const wd = dt.getDay(); const iso = localISO(dt);
                          const off = wd === 0 || wd === 6 || HMAP[iso];
                          const t = vacMap[e.id]?.[iso];
                          const ac = !t ? null : t.type === "vacation" || t.type === "half_vacation" ? "var(--sd)" : (ABS.find(a => a.id === t.type)?.color || "var(--tx3)");
                          const bg = !t ? (off ? "var(--brd)" : "transparent") : String(t.type).startsWith("half_") ? `linear-gradient(${t.part === "second" ? 315 : 135}deg,${ac} 50%,transparent 50%)` : ac;
                          const can = !off && (isA || e.id === profile.id);
                          return <td key={d} onClick={can ? () => setVacSel({ empId: e.id, name: e.name, iso, type: t?.type, part: t?.part, label: `${d}.${mi + 1}.${vacYear}` }) : undefined}
                            title={t ? `${e.name} — ${ABS.find(a => a.id === t.type)?.label || t.type}${t.time ? ` ${t.time}` : String(t.type).startsWith("half_") ? ` (${t.part === "second" ? "2." : "1."} půle směny)` : ""} ${d}.${mi + 1}.${vacYear}` : can ? `Zadat nepřítomnost — ${d}.${mi + 1}.` : undefined}
                            style={{ width: 22, minWidth: 22, height: 22, background: bg, borderBottom: "1px solid var(--brd)", borderRight: "1px solid var(--brd)", cursor: can ? "pointer" : "default" }} />;
                        })}
                      </tr>)}</tbody>
                    </table>
                  </div>
                </Card>;
              })}</div>;
            })()}
          </div>}
          {view === "stats" && <StatsView isA={isA} profile={profile} employees={employees} openSwapsCount={openSw.length} fairness={fairness}
            onEditDays={() => setModal({ type: "editDays", emp: profile })} />}

          {view === "standby" && !rules.standbyHidden && <StandbyView monthKey={sbMonth} days={sbDays} team={sbTeam} isA={isA} busy={sbBusy} denied={sbDenied}
            onPrev={() => setSbMonth(m => shiftMonth(m, -1))} onNext={() => setSbMonth(m => shiftMonth(m, 1))} onToday={() => setSbMonth(sbMonthKey())}
            onAssign={sbAssign} onExport={sbExport} onHide={sbHide} />}
          {view === "log" && <LogView logs={logs} />}
          {view === "defaults" && isA && <DefaultsView employees={employees} onSaveDefault={saveDefaultSchedule} />}
          {view === "settings" && <SettingsView theme={theme} onThemeChange={setTheme} isA={isA} profile={profile} employees={employees} wk={wk} rules={rules} nahledInfo={nahledInfo}
            installState={isStandalone() ? "standalone" : installable ? "installable" : isIOS() ? "ios" : "other"}
            showGyro={isMobile && MOBILE_GYRO_PARALLAX} gyroOn={gyroOn} gcalConfigured={!!GCAL_CLIENT_ID}
            onOpenModal={name => setModal(name)} onInstall={installApp} onGyroChange={changeGyro}
            onGcalToggle={toggleGcal} onGcalSyncWeek={gcalSyncWeek} onGcalSyncYear={gcalSyncYear} onGcalClear={gcalClearAll}
            onGcalDisconnect={gcalDisconnect} onSaveRules={saveRules} onResetWeek={resetWeek} onExportCSV={exportCSV} />}
        </div>
      </main>
    </div>

    {isMobile && <PillNav view={view} setView={switchV} NAV={NAV} />}

    {/* MODALS */}
    <Modal open={themePicker} onClose={() => setThemePicker(false)} title="Vzhled"><SkinList skins={SKINS} theme={theme} onPick={id => { setTheme(id); setThemePicker(false); }} /></Modal>
    <Modal open={!!noteView} onClose={() => setNoteView(null)} title="Poznámka">{noteView && <div>
      <div style={{ fontSize: 13, color: "var(--tx3)", marginBottom: 8 }}>{noteView.name} · {noteView.day} · {noteView.shift}</div>
      <div style={{ padding: "14px 16px", background: "var(--bg3)", border: "1px solid var(--brd)", fontSize: 15, color: "var(--w)", lineHeight: 1.5, whiteSpace: "pre-wrap" }}>{noteView.text}</div>
      <Btn ghost onClick={() => setNoteView(null)} style={{ width: "100%", marginTop: 12 }}>Zavřít</Btn>
    </div>}</Modal>

    <Modal open={!!selCell} onClose={() => setSelCell(null)} title="Akce">{selCell && (() => { const emp = ge(selCell.empId); if (!emp) return null; return <div>
      <div style={{ padding: 14, background: "var(--bg3)", marginBottom: 16, display: "flex", alignItems: "center", gap: 12 }}><div style={{ width: 40, height: 40, background: "var(--acc2)", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 17, fontWeight: 600, color: "#fff" }}>{emp.name.charAt(0)}</div><div><div style={{ fontWeight: 600, fontSize: 17, color: "var(--w)" }}>{emp.name}</div><div style={{ fontSize: 14, color: "var(--tx2)" }}>{selCell.day} · {selCell.shift}</div></div></div>
      <Btn onClick={() => { togHO(selCell.day, selCell.shift, selCell.empId); setSelCell(null); }} style={{ width: "100%", marginBottom: 8 }}>Toggle HO</Btn>
      <div style={{ fontSize: 12, color: "var(--tx3)", margin: "14px 0 6px", textTransform: "uppercase", letterSpacing: 1 }}>Přesunout (i na jiný den)</div>
      <div style={{ display: "flex", gap: 8, marginBottom: 8 }}>{SHIFTS.filter(s => s !== selCell.shift).map(s => <Btn key={s} small style={{ flex: 1 }} onClick={() => { moveE(selCell.empId, selCell.day, selCell.shift, selCell.day, s); setSelCell(null); }}>→ {s}</Btn>)}</div>
      <MoveForm curDay={selCell.day} curShift={selCell.shift} onMove={(d, sh) => { moveE(selCell.empId, selCell.day, selCell.shift, d, sh); setSelCell(null); }} />
      <div style={{ fontSize: 12, color: "var(--tx3)", margin: "14px 0 6px", textTransform: "uppercase", letterSpacing: 1 }}>Nepřítomnost</div>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>{ABS.filter(a => !a.hidden).map(a => <Btn key={a.id} small onClick={() => { const c = selCell; setSelCell(null); withHalf(a.id, (p, tt, tm) => addAbs(c.empId, c.day, tt || a.id, p, tm)); }}>{a.icon} {a.label}</Btn>)}</div>
      <div style={{ fontSize: 12, color: "var(--tx3)", margin: "14px 0 6px", textTransform: "uppercase", letterSpacing: 1 }}>Poznámka</div>
      <NoteInput onSubmit={n => { saveNote(selCell.empId, selCell.day, selCell.shift, n); setSelCell(null); }} />
    </div>; })()}</Modal>

    <Modal open={modal === "absence"} onClose={() => setModal(null)} title="Nepřítomnost"><AbsF emps={employees.filter(e => e.role !== "admin")} wd={wd} onSubmit={(e, d, t) => { setModal(null); withHalf(t, (p, tt, tm) => addAbs(e, d, tt || t, p, tm)); }} /></Modal>
    <Modal open={modal === "event"} onClose={() => setModal(null)} title="Událost"><EvF onSubmit={(d, t, n) => { addEv(d, t, n); setModal(null); }} /></Modal>
    <Modal open={modal?.type === "swap"} onClose={() => setModal(null)} title="Výměna"><SwF dDay={modal?.day} dShift={modal?.shift} wd={wd} onSubmit={(d, s, c) => { mkSwap(profile.id, d, s, c); setModal(null); }} /></Modal>
    <Modal open={modal?.type === "myshift"} onClose={() => setModal(null)} title="Moje směna"><div>
      <p style={{ fontSize: 15, color: "var(--tx2)", marginBottom: 16 }}>{modal?.day} · {modal?.shift}</p>
      {(() => { const myEntry = cs[modal?.day]?.[modal?.shift]?.find(e => e.empId === profile.id); const isHO = myEntry?.ho || false;
        const pendingHO = openProps.some(p => p.affected?.includes(profile.id) && p.week === wk && p.alt?.day === modal?.day && (p.alt?.kind === "grantHO" || p.alt?.kind === "dropHO"));
        if (pendingHO) return <div style={{ padding: "12px 14px", border: "1px solid var(--amb)", color: "var(--amb)", fontSize: 14, marginBottom: 12 }}>⚑ Žádost o HO na tento den čeká na schválení.</div>;
        return <Btn warm={!isHO} primary={isHO} onClick={() => { requestHO(modal.day, !isHO); setModal(null); }} style={{ width: "100%", marginBottom: 12 }}>{isHO ? "🏠 Požádat o zrušení Home Office" : "🏠 Požádat o Home Office"}</Btn>; })()}
      <div style={{ fontSize: 12, color: "var(--tx3)", margin: "8px 0 6px", textTransform: "uppercase", letterSpacing: 1 }}>Nepřítomnost</div>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, marginBottom: 16 }}>{ABS.filter(a => !a.hidden).map(a => <Btn key={a.id} onClick={() => { const d = modal.day; setModal(null); withHalf(a.id, (p, tt, tm) => addAbs(profile.id, d, tt || a.id, p, tm)); setResolveTarget({ day: d, kind: "absence", empId: profile.id }); }}>{a.icon} {a.label}</Btn>)}</div>
      {(() => { const me = cs[modal?.day]?.[modal?.shift]?.find(e => e.empId === profile.id); if (!me || me.ho) return null;
        return <><div style={{ fontSize: 12, color: "var(--tx3)", margin: "8px 0 6px", textTransform: "uppercase", letterSpacing: 1 }}>Změnit hodinu</div>
        <div style={{ display: "flex", gap: 8, marginBottom: 16 }}>{SHIFTS.filter(s => s !== modal.shift).map(s => <Btn key={s} onClick={() => { setResolveTarget({ day: modal.day, kind: "shift", empId: profile.id, fromShift: modal.shift, toShift: s }); setModal(null); }} style={{ flex: 1 }}>{s}</Btn>)}</div></>; })()}
      <Btn warm onClick={() => setModal({ type: "swap", day: modal?.day, shift: modal?.shift })} style={{ width: "100%", marginBottom: 10 }}>Požádat o výměnu</Btn>
      <div style={{ fontSize: 12, color: "var(--tx3)", margin: "8px 0 6px", textTransform: "uppercase" }}>Poznámka</div>
      <NoteInput onSubmit={n => { saveNote(profile.id, modal.day, modal.shift, n); setModal(null); }} />
    </div></Modal>
    <Modal open={modal === "myabsence"} onClose={() => setModal(null)} title="Nepřítomnost">
      <MyAbsF profile={profile} wd={wd} onSubmit={(d, t) => { setModal(null); withHalf(t, (p, tt, tm) => addAbs(profile.id, d, tt || t, p, tm)); setResolveTarget({ day: d, kind: "absence", empId: profile.id }); }} />
      <div style={{ borderTop: "1px solid var(--brd)", marginTop: 16, paddingTop: 16 }}>
        <Btn ghost onClick={() => setModal("vacrange")} style={{ width: "100%", fontSize: 14 }}>🗓 Dovolená od — do (rozsah)</Btn>
      </div>
    </Modal>
    <Modal open={!!docSel} onClose={() => setDocSel(null)} title="Lékař — celý den, nebo část?">{docSel && <DoctorF onPick={time => { const d = docSel; setDocSel(null); time ? d.run("time", "half_doctor", time) : d.run(null); }} />}</Modal>
    <Modal open={!!halfSel} onClose={() => setHalfSel(null)} title={halfSel ? `${ABS.find(a => a.id === halfSel.type)?.label} — která polovina?` : ""}>
      {halfSel && <div style={{ display: "grid", gap: 8 }}>
        <p style={{ fontSize: 13, color: "var(--tx2)", margin: "0 0 4px" }}>Člověk v rozvrhu zůstane a zároveň se objeví mezi nepřítomnými — s označením, kterou část dne chybí.</p>
        <Btn onClick={() => { const h = halfSel; setHalfSel(null); h.run("first"); }}>🌅 Chybí dopoledne <span style={{ opacity: .6, fontSize: 12 }}>(1. polovina směny)</span></Btn>
        <Btn onClick={() => { const h = halfSel; setHalfSel(null); h.run("second"); }}>🌇 Chybí odpoledne <span style={{ opacity: .6, fontSize: 12 }}>(2. polovina směny)</span></Btn>
      </div>}
    </Modal>
    <Modal open={!!vacSel} onClose={() => setVacSel(null)} title={vacSel ? `${vacSel.name} — ${vacSel.label}` : ""}>
      {vacSel && <>
        {vacSel.type ? <>
          <p style={{ fontSize: 13, color: "var(--tx2)", marginTop: 0 }}>Zadáno: <b>{ABS.find(a => a.id === vacSel.type)?.label || vacSel.type}</b>{vacSel.part ? ` — chybí ${HALF_LBL[vacSel.part] || "dopoledne"}` : ""}</p>
          <Btn ghost onClick={async () => { const d = new Date(vacSel.iso + "T00:00:00"); await removeAbs(vacSel.empId, DAYS[d.getDay() - 1], wKey(d), vacSel.type); setVacSel(null); }} style={{ width: "100%", color: "var(--red)", borderColor: "var(--red)" }}>Odebrat nepřítomnost</Btn>
        </> : <>
          <p style={{ fontSize: 13, color: "var(--tx2)", marginTop: 0 }}>Vyber typ nepřítomnosti:</p>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
            {ABS.filter(a => a.id !== "half_ho" && !a.hidden).map(a => <Btn key={a.id} ghost onClick={() => { const sel = vacSel; setVacSel(null); withHalf(a.id, (p, tt, tm) => addAbsRange(sel.iso, sel.iso, tt || a.id, sel.empId, p, tm)); }} style={{ borderColor: a.color, color: a.color }}>{a.icon} {a.label}</Btn>)}
          </div>
        </>}
      </>}
    </Modal>
    <Modal open={modal === "vacrange"} onClose={() => setModal(null)} title="Nepřítomnost — rozsah"><VacRangeF onSubmit={(f, t, type) => { addAbsRange(f, t, type); setModal(null); }} /></Modal>

    {/* ═══ STÁLÝ ROZVRH (read-only, pro všechny) ═══ */}
    <Modal open={showPerma} onClose={() => setShowPerma(false)} title="Stálý rozvrh" wide>
      <div style={{ fontSize: 12, color: "var(--tx3)", marginBottom: 10 }}>Trvalý týdenní rozpis dle výchozích rozvrhů členů. Bez zohlednění dovolených a úprav konkrétního týdne.</div>
      <div style={{ overflow: "auto" }}>
        <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13, minWidth: 460 }}>
          <thead><tr><th style={{ padding: "8px 10px", textAlign: "left", color: "var(--tx3)", borderBottom: "1px solid var(--brd)", fontFamily: "var(--font-head)", letterSpacing: 1 }}>Člen</th>{DAYS.map(d => <th key={d} style={{ padding: "8px 6px", textAlign: "center", color: "var(--tx3)", borderBottom: "1px solid var(--brd)", fontFamily: "var(--font-mono)" }}>{d}</th>)}</tr></thead>
          <tbody>{employees.filter(e => e.role !== "admin").map(emp => <tr key={emp.id} style={{ borderBottom: "1px solid var(--brd)" }}>
            <td style={{ padding: "8px 10px", fontWeight: 600, color: "var(--w)" }}><span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>{emp.name}<RankBadge fixes={emp.fixCount} size={18} /></span></td>
            {DAYS.map(d => { const t = emp.setupDone ? emp.defaultSchedule?.[d] : null; const ho = emp.defaultSchedule?.[`${d}_ho`]; return <td key={d} style={{ padding: "6px", textAlign: "center" }}>{t ? <span style={{ fontFamily: "var(--font-mono)", fontSize: 12, color: ho ? "var(--grn)" : "var(--acc2)", border: `1px solid ${ho ? "var(--grn)" : "var(--brd)"}`, padding: "2px 6px" }}>{ho ? "HO" + t.slice(0, 2) : t.slice(0, 2)}</span> : <span style={{ color: "var(--tx3)" }}>—</span>}</td>; })}
          </tr>)}</tbody>
        </table>
      </div>
      <Btn ghost onClick={() => setShowPerma(false)} style={{ width: "100%", marginTop: 12 }}>Zavřít</Btn>
    </Modal>

    {/* ═══ APLIKOVAT STÁLÝ ROZVRH (admin) ═══ */}
    <Modal open={modal === "applydefault"} onClose={() => setModal(null)} title="Aplikovat stálý rozvrh">
      <p style={{ fontSize: 13, color: "var(--tx2)", marginBottom: 14 }}>Přepíše ručně upravený rozvrh trvalým rozpisem. Nepřítomnosti (dovolené, nemoci) zůstanou zohledněné — nepřítomní se do rozvrhu nevrátí.</p>
      <Btn warm onClick={() => { setModal(null); applyDefaultCurrentWeek(); }} style={{ width: "100%", marginBottom: 8 }}>Na tento týden ({fmtW(cw)})</Btn>
      <Btn onClick={() => { setModal(null); applyDefaultYear(); }} style={{ width: "100%", marginBottom: 8 }}>Na příštích 52 týdnů (rok)</Btn>
      <Btn ghost onClick={() => setModal(null)} style={{ width: "100%" }}>Zrušit</Btn>
    </Modal>

    {/* ═══ POROVNÁNÍ SE STÁLÝM — dva rozvrhy vedle sebe, změny pulzují ═══ */}
    {showCompare && (() => {
      const defAll = applyRotations(buildDef(employees), wk, rules.rotations, {}, intake, intakeAllow);
      const daysToShow = schedView === "day" ? [DAYS[selDay]] : DAYS;
      const buildDay = day => {
        const side = src => { const m = {}; SHIFTS.forEach(sh => m[sh] = (src[day]?.[sh] || []).filter(en => ge(en.empId)).map(en => ({ empId: en.empId, ho: !!en.ho }))); return m; };
        const def = side(defAll), cur = side(cs);
        const stateOf = m => { const o = {}; SHIFTS.forEach(sh => m[sh].forEach(en => o[en.empId] = sh + (en.ho ? "H" : ""))); return o; };
        const sd = stateOf(def), sc = stateOf(cur);
        const absent = employees.filter(e => e.role !== "admin" && absences[fsKey(e.id, day)]).map(e => ({ empId: e.id, reason: absences[fsKey(e.id, day)] }));
        const changed = new Set();
        employees.filter(e => e.role !== "admin").forEach(e => { const a = sd[e.id] || "—"; const b = absences[fsKey(e.id, day)] ? "ABS" : (sc[e.id] || "—"); if (a !== b) changed.add(e.id); });
        const origin = eid => { const st = sd[eid]; if (!st) return "nově"; return st.endsWith("H") ? "z HO " + st.slice(0, 2) : "z " + st.slice(0, 2) + ":00"; };
        return { def, cur, absent, changed, origin };
      };
      const CmpChip = ({ en, changed, tag }) => <div className={changed ? "cmp-blink" : ""} style={{ display: "flex", alignItems: "center", gap: 6, padding: "5px 8px", border: "1px solid var(--brd)", marginBottom: 3, fontSize: 12.5 }}>
        <span style={{ width: 3, height: 14, background: en.ho ? "var(--grn)" : "var(--acc2)", flexShrink: 0 }} />
        <span style={{ fontWeight: 600, color: "var(--w)", flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{ge(en.empId)?.name}</span>
        {en.ho && <span style={{ fontFamily: "var(--font-mono)", fontSize: 9.5, color: "var(--grn)", border: "1px solid var(--grn)", padding: "0 4px" }}>HO</span>}
        {tag && <span style={{ fontFamily: "var(--font-mono)", fontSize: 9.5, color: "var(--amb)" }}>{tag}</span>}
      </div>;
      return <Modal open={true} onClose={() => setShowCompare(false)} title={`Stálý rozvrh vs. tento týden${schedView === "day" ? ` — ${DAYS[selDay]}` : ""}`} wide>
        <style>{`@keyframes cmpPulse { 0%,100% { background: transparent; border-color: var(--brd); } 50% { background: rgba(200,140,40,.22); border-color: var(--amb); } } .cmp-blink { animation: cmpPulse 1.2s ease-in-out infinite; }`}</style>
        <div style={{ display: "flex", gap: 10, alignItems: "center", marginBottom: 12, fontSize: 11.5, color: "var(--tx3)", flexWrap: "wrap" }}>
          <span><span style={{ color: "var(--tx2)", fontWeight: 600 }}>vlevo</span> stálý rozvrh</span>
          <span><span style={{ color: "var(--tx2)", fontWeight: 600 }}>vpravo</span> tento týden</span>
          <span className="cmp-blink" style={{ padding: "2px 8px", border: "1px solid var(--brd)" }}>blikající = změna</span>
        </div>
        {daysToShow.map(day => {
          const d = buildDay(day);
          const anyChange = d.changed.size > 0;
          return <div key={day} style={{ marginBottom: 18 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6 }}>
              <span style={{ fontFamily: "var(--font-head)", fontSize: 15, letterSpacing: 1.5, color: "var(--acc2)", textTransform: "uppercase" }}>{day}</span>
              {!anyChange && <span style={{ fontSize: 11, color: "var(--grn)" }}>✓ beze změn</span>}
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
              {["def", "cur"].map(sideKey => <div key={sideKey} style={{ border: "1px solid var(--brd)", padding: 8, background: sideKey === "cur" ? "var(--bg3)" : "transparent" }}>
                <div style={{ fontFamily: "var(--font-head)", fontSize: 11, letterSpacing: 1, color: "var(--tx3)", textTransform: "uppercase", marginBottom: 6 }}>{sideKey === "def" ? "Stálý" : "Tento týden"}</div>
                {SHIFTS.map(sh => { const list = d[sideKey][sh]; return <div key={sh} style={{ marginBottom: 6 }}>
                  <div style={{ fontFamily: "var(--font-mono)", fontSize: 10.5, color: "var(--tx3)", marginBottom: 3 }}>{sh}</div>
                  {list.length ? list.map((en, ci) => <CmpChip key={en.empId + ci} en={en} changed={d.changed.has(en.empId)} tag={sideKey === "cur" && d.changed.has(en.empId) ? d.origin(en.empId) : null} />) : <div style={{ fontSize: 11, color: "var(--tx3)", padding: "3px 0 6px" }}>—</div>}
                </div>; })}
                {sideKey === "cur" && d.absent.length > 0 && <div>
                  <div style={{ fontFamily: "var(--font-mono)", fontSize: 10.5, color: "var(--tx3)", marginBottom: 3 }}>nepřítomni</div>
                  {d.absent.map(a => <div key={a.empId} className="cmp-blink" style={{ display: "flex", justifyContent: "space-between", gap: 6, padding: "5px 8px", border: "1px solid var(--brd)", marginBottom: 3, fontSize: 12.5 }}>
                    <span style={{ textDecoration: "line-through", color: "var(--tx3)" }}>{ge(a.empId)?.name}</span>
                    <span style={{ fontFamily: "var(--font-mono)", fontSize: 10, color: "var(--amb)" }}>{ABS.find(x => x.id === a.reason)?.label || a.reason}</span>
                  </div>)}
                </div>}
              </div>)}
            </div>
          </div>;
        })}
        <Btn ghost onClick={() => setShowCompare(false)} style={{ width: "100%", marginTop: 6 }}>Zavřít</Btn>
      </Modal>;
    })()}

    {/* ═══ RESOLVE: možnosti krytí + koho oslovit ═══ */}
    {(() => {
      if (!resolveTarget) return null;
      const { day, kind, empId, fromShift, toShift } = resolveTarget;
      const sim = dc(cs);
      if (kind === "absence") SHIFTS.forEach(sh => { if (sim[day]?.[sh]) sim[day][sh] = sim[day][sh].filter(e => e.empId !== empId); });
      if (kind === "shift") { const arr = sim[day]?.[fromShift] || []; const i = arr.findIndex(e => e.empId === empId); if (i >= 0) { const [en] = arr.splice(i, 1); if (!sim[day][toShift]) sim[day][toShift] = []; sim[day][toShift].push(en); } }
      const simAbs = kind === "absence" ? { ...absences, [fsKey(empId, day)]: "vacation" } : absences;
      const probs = analyzeWeek(sim, simAbs, employees, rules, intake, intakeAllow).problems.filter(p => p.day === day);
      const title = kind === "absence" ? `Krytí nepřítomnosti — ${day}` : `Změna hodiny — ${day}`;
      return <Modal open={true} onClose={() => setResolveTarget(null)} title={title}>
        <div>
          {kind === "shift" && <div style={{ marginBottom: 14 }}>
            <p style={{ fontSize: 14, color: "var(--tx2)", marginBottom: 10 }}>Chceš přejít z {fromShift} na {toShift}. Odešli změnu ke schválení a níže domluv případné krytí.</p>
            <Btn warm onClick={() => { createProposal({ kind: "shift", empId, day, fromShift, toShift }, "změna hodiny", { [empId]: true }); notify("Změna hodiny odeslána ke schválení"); }} style={{ width: "100%" }}>Odeslat změnu {fromShift} → {toShift} ke schválení</Btn>
          </div>}
          {probs.length === 0
            ? <div style={{ padding: "12px 14px", border: "1px solid var(--grn)", color: "var(--grn)", fontSize: 14 }}>✓ {kind === "absence" ? "Tvoje nepřítomnost" : "Tato změna"} nezpůsobí podstav — není třeba nikoho shánět.</div>
            : <>
              <p style={{ fontSize: 13, color: "var(--tx2)", marginBottom: 12 }}>Tahle změna něco rozbije. Vyber jednu z možností a oslov kolegu — po jeho i adminově souhlasu se to provede.</p>
              {probs.map(pr => <div key={pr.key} style={{ border: "1px solid var(--brd)", borderLeft: "3px solid var(--red)", padding: "10px 12px", marginBottom: 10 }}>
                <div style={{ fontWeight: 600, fontSize: 14, color: "var(--w)", marginBottom: 8 }}>{pr.title}</div>
                {pr.alts.length === 0 && <p style={{ fontSize: 13, color: "var(--tx3)", margin: 0 }}>Žádné automatické řešení — domluv se s adminem.</p>}
                {pr.alts.slice(0, 5).map((alt, i) => { const colleague = ge(alt.empId); const mail = colleague?.notifyEmail || colleague?.email;
                  return <div key={i} style={{ display: "flex", alignItems: "center", gap: 8, padding: "8px 10px", background: "var(--bg3)", border: "1px solid var(--brd)", marginBottom: 4, flexWrap: "wrap" }}>
                    {i === 0 && <Badge small color="var(--grn)">TIP</Badge>}
                    <span style={{ flex: 1, fontSize: 13, minWidth: 140 }}>{altLabel(alt, ge)}</span>
                    {mail && <a href={`mailto:${mail}?subject=${encodeURIComponent("Krytí směny " + day)}&body=${encodeURIComponent(`Ahoj ${colleague.name}, potřeboval bych domluvit: ${altLabel(alt, ge)}. Šlo by?`)}`} style={{ fontSize: 12, color: "var(--tx3)", textDecoration: "none", border: "1px solid var(--brd2)", padding: "5px 8px" }}>✉ napsat</a>}
                    <Btn small warm onClick={() => { createProposal(alt, kind === "absence" ? `krytí nepřítomnosti ${day}` : `krytí změny hodiny ${day}`); notify(`Požádán/a: ${colleague?.name}`); }}>Požádat {colleague?.name?.split(" ")[0]}</Btn>
                  </div>; })}
              </div>)}
            </>}
          <Btn ghost onClick={() => setResolveTarget(null)} style={{ width: "100%", marginTop: 6 }}>Zavřít</Btn>
        </div>
      </Modal>;
    })()}
    <Modal open={modal === "addMember"} onClose={() => setModal(null)} title="Nový člen"><AddF onDone={m => { notify(m); log(m); setModal(null); }} /></Modal>
    <Modal open={modal?.type === "editDays"} onClose={() => setModal(null)} title="Upravit dny"><EditDF emp={modal?.emp} onDone={() => { notify("Uloženo"); setModal(null); }} /></Modal>
    <Modal open={modal === "changePass"} onClose={() => setModal(null)} title="Změna hesla"><ChangePassF onDone={() => { notify("Heslo změněno"); setModal(null); }} /></Modal>
    <Modal open={modal === "changeName"} onClose={() => setModal(null)} title="Změna jména"><ChangeNameF profile={profile} onDone={() => { notify("Jméno změněno"); setModal(null); }} /></Modal>
    <Modal open={modal === "changeNotif"} onClose={() => setModal(null)} title="Notifikace"><ChangeNotifF profile={profile} onDone={() => { notify("Nastavení uloženo"); setModal(null); }} /></Modal>

    <Modal open={modal?.type === "directSwap"} onClose={() => setModal(null)} title="Žádost o výměnu">{modal?.type === "directSwap" && (() => {
      const { targetEmp, targetDay, targetShift } = modal;
      const dayIdx = DAYS.indexOf(targetDay);
      const dateISO = dayIdx >= 0 ? wd[dayIdx] : "";
      const dateLabel = dateISO ? new Date(dateISO + "T00:00:00").toLocaleDateString("cs", { weekday: "long", day: "numeric", month: "long" }) : targetDay;
      return <DirectSwapF targetEmp={targetEmp} dateLabel={dateLabel} dateISO={dateISO} targetDay={targetDay} targetShift={targetShift} onSubmit={async (comment) => {
        const date = new Date(dateISO + "T00:00:00");
        const swWk = wKey(date);
        await addDoc(collection(db, "swapRequests"), {
          rid: profile.id, day: targetDay, sh: targetShift, week: swWk, dateISO,
          targetId: targetEmp.id, status: "open", comment: comment || "",
          created: new Date().toISOString()
        });
        // Email target
        if (targetEmp.notify) {
          callGAS("sendEmail", {
            to: targetEmp.notifyEmail || targetEmp.email,
            employeeName: targetEmp.name,
            changeDescription: `${profile.name} vás žádá o výměnu směny: ${dateLabel} ${targetShift}${comment ? ` — "${comment}"` : ""}`,
            weekLabel: dateISO
          });
        }
        notify(`Žádost odeslána: ${targetEmp.name}`); log(`Žádost o výměnu: ${targetEmp.name} ${dateLabel} ${targetShift}`);
        setModal(null);
      }} />;
    })()}</Modal>
  </div>;
}
