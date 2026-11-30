"use client";
import { useState, useEffect, useRef, Fragment } from "react";
import { useRouter } from "next/navigation";
import { supabase } from "@/lib/supabase";
import { parseProductivity, parseAttendanceAuto, deriveLateShort, parseWeeklyKPI, parsePastedCSV, parsePeopleLifecycle } from "@/lib/parser";
import * as XLSX from "xlsx";

const TEAMS = ["Design","Video","Content","Social","CSE","Sales","Knowledge","Finance","HR","Performance Management","Tech Team"];
function normMonth(m) {
  const s = String(m || "").trim().toLowerCase();
  const map = {january:"Jan",february:"Feb",march:"Mar",april:"Apr",may:"May",june:"Jun",july:"Jul",august:"Aug",september:"Sep",sept:"Sep",october:"Oct",november:"Nov",december:"Dec",jan:"Jan",feb:"Feb",mar:"Mar",apr:"Apr",jun:"Jun",jul:"Jul",aug:"Aug",sep:"Sep",oct:"Oct",nov:"Nov",dec:"Dec"};
  return map[s] || m;
}
const TEAM_COLORS = {Design:"#6366f1",Video:"#3b82f6",Content:"#10b981",Social:"#f59e0b",CSE:"#ef4444",Sales:"#8b5cf6",Knowledge:"#06b6d4",Finance:"#ec4899","HR":"#d946ef","Performance Management":"#65a30d","Tech Team":"#475569"};
const TEAM_ICONS = {Design:"🎨",Video:"🎬",Content:"✍️",Social:"📱",CSE:"🛠️",Sales:"💼",Knowledge:"📚",Finance:"💰","HR":"🧑‍🤝‍🧑","Performance Management":"📈","Tech Team":"💻"};
const TEAM_GRADIENTS = {Design:"from-indigo-500 to-purple-600",Video:"from-blue-500 to-cyan-500",Content:"from-emerald-500 to-teal-500",Social:"from-amber-400 to-orange-500",CSE:"from-red-500 to-rose-500",Sales:"from-violet-500 to-purple-500",Knowledge:"from-cyan-500 to-blue-500",Finance:"from-pink-500 to-rose-500","HR":"from-fuchsia-500 to-pink-500","Performance Management":"from-lime-500 to-green-600","Tech Team":"from-slate-500 to-slate-700"};

// Pulls links out of a KPI entry's raw "links" text — handles both a plain URL on its own
// line, and Markdown-style "[Label](url)" links (which the sheet also uses, with a
// descriptive label instead of a bare URL). Returns {label, url} so real names can be shown
// instead of a generic "Link 1"/"Link 2".
function extractUrls(text) {
  if (!text) return [];
  const results = [];
  // Greedy [.+] rather than [^\]]+ — a link's visible label can itself contain square
  // brackets (e.g. "KLFC [REDCAP] Dec 2026", a real one from the Content sheet), and a
  // non-greedy/no-bracket match stops at that inner "]" and fails the whole line silently,
  // dropping a real link down to "—". Verified against that exact real label before fixing.
  const mdLinkRe = /\[(.+)\]\((https?:\/\/[^\s)]+)\)/g;
  String(text).split("\n").map(l => l.trim()).filter(Boolean).forEach(line => {
    let matched = false;
    let m;
    mdLinkRe.lastIndex = 0;
    while ((m = mdLinkRe.exec(line)) !== null) {
      results.push({ label: m[1].trim(), url: m[2] });
      matched = true;
    }
    if (!matched && line.startsWith("http")) {
      results.push({ label: null, url: line });
    }
  });
  return results;
}

// Compact clickable document icons for a table cell — used in the Weekly KPI progress report.
// One draft row for adding a new asset checkout to the currently selected date — supports
// several people on one item by just typing their names comma-separated.
const MONTH_NAMES_FULL = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
// Uploading a second file for a month that already has data was completely REPLACING it
// (upsert on month_key overwrites the whole JSON blob) — this properly merges instead, by
// combining the underlying daily rows (deduping on date+name, newest upload wins on an exact
// overlap) and then re-deriving Late/Short from that merged set, rather than trying to merge
// pre-computed summaries directly (which risks double-counting).
function mergeAttendanceData(oldData, newData) {
  if (!oldData) return newData;
  const weekOf = (dateStr) => {
    const day = parseInt(String(dateStr).split("/")[0], 10) || 1;
    return day <= 7 ? "w1" : day <= 14 ? "w2" : day <= 21 ? "w3" : day <= 28 ? "w4" : "w5";
  };
  const dmyKey = (d) => { const [dd, mm, yy] = String(d).split("/").map(Number); return (yy || 0) * 10000 + (mm || 0) * 100 + (dd || 0); };

  const merged = {}; // "date|name(lowercase)" -> row, new upload wins on an exact overlap
  const keyOf = (r) => r.date + "|" + String(r.name || "").trim().toLowerCase();
  Object.values(oldData.weekly || {}).flat().forEach(r => { merged[keyOf(r)] = r; });
  Object.values(newData.weekly || {}).flat().forEach(r => { merged[keyOf(r)] = r; });
  const mergedRows = Object.values(merged);

  const weekly = {};
  mergedRows.forEach(r => { (weekly[weekOf(r.date)] = weekly[weekOf(r.date)] || []).push(r); });
  Object.values(weekly).forEach(arr => arr.sort((a, b) => dmyKey(a.date) - dmyKey(b.date)));

  // Kakitangan rows carry their own status (absent / leave / flags); older rows don't.
  // deriveLateShort handles both, so Late/Short are always re-derived from the merged rows.
  const { late, short } = deriveLateShort(mergedRows);

  // Kakitangan's own per-person range summary (scheduled/actual days, std/OT/total hours) — keyed
  // by person + range start, so re-uploading a week replaces it and other weeks are kept.
  const kk = { ...(oldData.kk || {}), ...(newData.kk || {}) };
  return { late, short, sle: [], weekly, kk };
}

async function saveAttendanceMerged(pending, userId) {
  // A Kakitangan upload can span two months (a week crossing month end) -> one batch per month.
  const batches = pending.batches && pending.batches.length ? pending.batches : [pending];
  let last = null;
  for (const b of batches) {
    const { data: existing } = await supabase.from("attendance_records").select("data").eq("month_key", b.monthKey).single();
    const mergedData = mergeAttendanceData(existing?.data, b.data);
    last = await supabase.from("attendance_records").upsert(
      { month_key: b.monthKey, month_label: b.monthLabel, data: mergedData, uploaded_by: userId },
      { onConflict: "month_key" }
    );
  }
  return last;
}

// Parse one or more attendance files (e.g. the Production + Edunexa Kakitangan groups) into one
// pending object, combining batches that fall in the same month.
async function parseAttendanceFiles(fileList) {
  const files = Array.from(fileList || []);
  const byMonth = {};
  for (const f of files) {
    const buf = await f.arrayBuffer();
    const res = await parseAttendanceAuto(buf, f.name);
    (res.batches || [res]).forEach(b => {
      byMonth[b.monthKey] = byMonth[b.monthKey]
        ? { ...byMonth[b.monthKey], data: mergeAttendanceData(byMonth[b.monthKey].data, b.data), count: byMonth[b.monthKey].count + b.count }
        : { monthKey: b.monthKey, monthLabel: b.monthLabel, data: b.data, count: b.count };
    });
  }
  const batches = Object.values(byMonth);
  if (!batches.length) throw new Error("No attendance data found");
  return { ...batches[0], batches, count: batches.reduce((n, b) => n + b.count, 0), monthLabel: batches.map(b => b.monthLabel).join(" + ") };
}

const LEAVE_TYPES = {
  SL: { label: "Sick Leave (SL)", color: "bg-amber-50 text-amber-600", needsRemark: false },
  EL: { label: "Emergency Leave (EL)", color: "bg-indigo-50 text-indigo-600", needsRemark: true },
  UL: { label: "Unpaid Leave (UL)", color: "bg-red-50 text-red-500", needsRemark: true },
  RL: { label: "Replacement Leave (RL)", color: "bg-cyan-50 text-cyan-600", needsRemark: true },
  AL: { label: "Annual Leave (AL)", color: "bg-green-50 text-green-600", needsRemark: false },
  BL: { label: "Birthday Leave (BL)", color: "bg-pink-50 text-pink-600", needsRemark: false, fullDayOnly: true },
  CL: { label: "Compassionate Leave (CL)", color: "bg-purple-50 text-purple-600", needsRemark: false, fullDayOnly: true },
  HL: { label: "Hospitalization Leave (HL)", color: "bg-rose-50 text-rose-600", needsRemark: false, fullDayOnly: true },
  ML: { label: "Maternity Leave (ML)", color: "bg-fuchsia-50 text-fuchsia-600", needsRemark: false, fullDayOnly: true },
};
function monthKeyOf(dateStr) { return (dateStr || "").slice(0, 7); } // "YYYY-MM"
function monthLabel(monthKey) {
  const [y, m] = (monthKey || "").split("-");
  return m ? `${MONTH_NAMES_FULL[parseInt(m, 10) - 1]} ${y}` : monthKey;
}
// Every month is always pickable — not just ones that already have entries — so you can
// navigate ahead (e.g. to October) before anything's been recorded there yet. Covers a wide
// window around today, plus any month real data happens to exist in (in case that's outside it).
function fullMonthRange(extraMonths) {
  const months = new Set();
  const now = new Date();
  for (let offset = -12; offset <= 12; offset++) {
    const d = new Date(now.getFullYear(), now.getMonth() + offset, 1);
    months.add(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`);
  }
  (extraMonths || []).forEach(m => m && months.add(m));
  return Array.from(months).sort((a, b) => b.localeCompare(a));
}
function firstDayOfMonth(monthKey) { return `${monthKey}-01`; }
function lastDayOfMonth(monthKey) {
  const [y, m] = monthKey.split("-").map(Number);
  return new Date(y, m, 0).toISOString().split("T")[0];
}
function isNextDay(dateStr, nextStr) {
  const d = new Date(dateStr + "T00:00:00");
  d.setDate(d.getDate() + 1);
  return d.toISOString().split("T")[0] === nextStr;
}
function daysBetween(a, b) {
  const d1 = new Date(a + "T00:00:00"), d2 = new Date(b + "T00:00:00");
  return Math.round((d2 - d1) / 86400000);
}
// Turns the actual recorded dates into ranges like "Sep 1 - Sep 4" whenever they're
// back-to-back calendar days — so a period you've already entered shows up as one
// quick-pick option, not something you have to remember and retype into From/To.
function groupConsecutiveDates(dates) {
  const sorted = Array.from(new Set(dates)).sort();
  const groups = [];
  for (const d of sorted) {
    const last = groups[groups.length - 1];
    if (last && isNextDay(last.end, d)) last.end = d;
    else groups.push({ start: d, end: d });
  }
  return groups.reverse(); // newest first
}
function formatShortDate(dateStr) {
  const d = new Date(dateStr + "T00:00:00");
  return `${MONTH_NAMES_FULL[d.getMonth()].slice(0, 3)} ${d.getDate()}`;
}
function rangeLabel(g) {
  return g.start === g.end ? formatShortDate(g.start) : `${formatShortDate(g.start)} - ${formatShortDate(g.end)}`;
}

// Picks one or more assets for a single checkout entry, with a type-to-filter search
// instead of scrolling a long native <select> to find e.g. "VR14" — click the button to
// open a small panel, type part of the code or name to narrow the list, and check off
// everything that's going out together (several items taken in one trip are now one
// entry with one "who took" / "purpose" / date, not one row each).
function AssetPicker({ assets, selectedIds, onChange }) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const ref = useRef(null);

  useEffect(() => {
    function onOutside(e) { if (ref.current && !ref.current.contains(e.target)) setOpen(false); }
    document.addEventListener("mousedown", onOutside);
    return () => document.removeEventListener("mousedown", onOutside);
  }, []);

  const sorted = [...assets].sort((a, b) => a.code.localeCompare(b.code));
  const filtered = sorted.filter(a => search ? (a.code + " " + a.name).toLowerCase().includes(search.toLowerCase()) : true);
  const selected = assets.filter(a => selectedIds.includes(a.id));

  function toggle(id) {
    onChange(selectedIds.includes(id) ? selectedIds.filter(x => x !== id) : [...selectedIds, id]);
  }

  return (
    <div className="relative flex-1 min-w-[200px]" ref={ref}>
      <button type="button" onClick={() => setOpen(o => !o)}
        className="w-full flex items-center justify-between gap-2 text-sm px-2 py-1.5 border border-gray-200 rounded-lg bg-white text-left">
        <span className={`truncate ${selected.length ? "text-gray-800" : "text-gray-400"}`}>
          {selected.length ? selected.map(a => a.code).join(", ") : "Select item(s)..."}
        </span>
        <span className="text-gray-300 shrink-0">▾</span>
      </button>
      {open && (
        <div className="absolute z-20 mt-1 w-full min-w-[240px] bg-white border border-gray-200 rounded-lg shadow-lg">
          <input autoFocus value={search} onChange={e => setSearch(e.target.value)} placeholder="Type VR number or name..."
            className="w-full px-2 py-1.5 text-sm border-b border-gray-100 rounded-t-lg outline-none" />
          <div className="max-h-52 overflow-y-auto">
            {filtered.map(a => (
              <label key={a.id} className="flex items-center gap-2 px-2 py-1.5 text-sm hover:bg-gray-50 cursor-pointer">
                <input type="checkbox" checked={selectedIds.includes(a.id)} onChange={() => toggle(a.id)} />
                <span className="font-mono text-xs text-gray-400 w-12 shrink-0">{a.code}</span>
                <span className="truncate">{a.name}</span>
              </label>
            ))}
            {filtered.length === 0 && <p className="text-xs text-gray-300 text-center py-3">No matches</p>}
          </div>
        </div>
      )}
    </div>
  );
}

function AddEntryRow({ assets, onAdd, defaultDate }) {
  const [assetIds, setAssetIds] = useState([]);
  const [peopleInput, setPeopleInput] = useState("");
  const [purpose, setPurpose] = useState("");
  const [dateTaken, setDateTaken] = useState(defaultDate || new Date().toISOString().split("T")[0]);
  const [dateReturned, setDateReturned] = useState("");

  function submit() {
    if (!assetIds.length || !peopleInput.trim() || !dateTaken) return;
    onAdd({ asset_ids: assetIds, held_by: peopleInput, purpose, date_taken: dateTaken, date_returned: dateReturned });
    setAssetIds([]); setPeopleInput(""); setPurpose(""); setDateReturned("");
  }

  return (
    <div className="flex flex-wrap items-center gap-2 p-3 bg-indigo-50/60 rounded-xl border border-dashed border-indigo-200">
      <AssetPicker assets={assets} selectedIds={assetIds} onChange={setAssetIds} />
      <input value={peopleInput} onChange={e => setPeopleInput(e.target.value)} placeholder="Who took it? (comma-separate for multiple)"
        className="text-sm px-2 py-1.5 border border-gray-200 rounded-lg flex-1 min-w-[180px] bg-white" />
      <input value={purpose} onChange={e => setPurpose(e.target.value)} placeholder="Purpose (optional)"
        className="text-sm px-2 py-1.5 border border-gray-200 rounded-lg flex-1 min-w-[160px] bg-white" />
      <label className="flex flex-col gap-0.5">
        <span className="text-[10px] text-gray-400">Date taken</span>
        <input type="date" value={dateTaken} onChange={e => setDateTaken(e.target.value)}
          className="text-sm px-2 py-1.5 border border-gray-200 rounded-lg bg-white" />
      </label>
      <label className="flex flex-col gap-0.5">
        <span className="text-[10px] text-gray-400">Returned (optional)</span>
        <input type="date" value={dateReturned} onChange={e => setDateReturned(e.target.value)}
          className="text-sm px-2 py-1.5 border border-gray-200 rounded-lg bg-white" />
      </label>
      <button onClick={submit} className="text-xs font-semibold bg-indigo-600 hover:bg-indigo-700 text-white px-3 py-1.5 rounded-lg self-end">+ Add</button>
    </div>
  );
}

// A small dropdown offering CSV, Excel, or PDF for any table of header + row data.
// PDF goes through the browser's own print dialog ("Save as PDF") rather than a heavy
// client-side PDF library — keeps the bundle light and works the same in every browser.
function ExportMenu({ filename, header, rows }) {
  const [open, setOpen] = useState(false);

  function downloadCSV() {
    const csv = [header, ...rows].map(row => row.map(cell => `"${String(cell ?? "").replace(/"/g, '""')}"`).join(",")).join("\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = `${filename}.csv`; a.click();
    URL.revokeObjectURL(url);
  }

  function downloadExcel() {
    const ws = XLSX.utils.aoa_to_sheet([header, ...rows]);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Report");
    XLSX.writeFile(wb, `${filename}.xlsx`);
  }

  function downloadPDF() {
    const win = window.open("", "_blank");
    if (!win) return;
    const tableHtml = `
      <table style="border-collapse:collapse;width:100%;font-family:Arial,sans-serif;font-size:12px;">
        <thead><tr>${header.map(h => `<th style="border:1px solid #ccc;padding:6px 8px;text-align:left;background:#f3f4f6;">${h}</th>`).join("")}</tr></thead>
        <tbody>${rows.map(r => `<tr>${r.map(c => `<td style="border:1px solid #ddd;padding:6px 8px;">${(c ?? "").toString().replace(/</g, "&lt;")}</td>`).join("")}</tr>`).join("")}</tbody>
      </table>`;
    win.document.write(`<html><head><title>${filename}</title></head><body>${tableHtml}</body></html>`);
    win.document.close();
    win.focus();
    setTimeout(() => win.print(), 300);
  }

  return (
    <div className="relative">
      <button onClick={() => setOpen(v => !v)} className="text-xs font-medium text-gray-500 hover:text-gray-800 border border-gray-200 px-3 py-1.5 rounded-lg">⬇ Download ▾</button>
      {open && (
        <>
          <div onClick={() => setOpen(false)} className="fixed inset-0 z-10"></div>
          <div className="absolute right-0 mt-1 bg-white border border-gray-200 rounded-lg shadow-lg z-20 overflow-hidden w-44">
            <button onClick={() => { downloadCSV(); setOpen(false); }} className="w-full text-left px-3 py-2 text-xs hover:bg-gray-50">📄 CSV</button>
            <button onClick={() => { downloadExcel(); setOpen(false); }} className="w-full text-left px-3 py-2 text-xs hover:bg-gray-50">📊 Excel (.xlsx)</button>
            <button onClick={() => { downloadPDF(); setOpen(false); }} className="w-full text-left px-3 py-2 text-xs hover:bg-gray-50">🖨️ PDF</button>
          </div>
        </>
      )}
    </div>
  );
}

// Groups entries by the real calendar date (the API's resolved dateKey), not by the raw
// "Day|Date" text the sheet happens to show — different people write the same date
// differently ("Wed" vs "Wednesday", "23/9/2026" vs "23 Sept"), and sheets sometimes have the
// weekday just wrong, which used to produce duplicate/inconsistent entries for the same day.
// An entry whose date couldn't be parsed at all falls back to its own raw "Day|Date" key so
// it's still visible, just kept out of the real chronological run (sorted first).
function dayGroupKey(e) {
  return e.dateKey || `raw:${e.day}|${e.date}`;
}

// The display label is always derived from the real date (so the weekday shown is correct,
// even if a person's sheet had it wrong) rather than trusted from the sheet text.
function dayGroupLabel(key, people) {
  if (!key.startsWith("raw:")) {
    const d = new Date(key + "T00:00:00Z");
    const weekday = d.toLocaleDateString("en-GB", { weekday: "long", timeZone: "UTC" });
    const day = d.getUTCDate();
    const month = d.toLocaleDateString("en-GB", { month: "long", timeZone: "UTC" });
    return `${weekday} — ${day} ${month}`;
  }
  for (const p of people) {
    const e = p.entries.find(en => dayGroupKey(en) === key);
    if (e) return `${e.day || "?"} — ${e.date || "?"}`;
  }
  return key;
}

function sortedDayKeys(people) {
  const seen = new Set();
  people.forEach(p => p.entries.forEach(e => seen.add(dayGroupKey(e))));
  return Array.from(seen).sort((a, b) => {
    const ra = a.startsWith("raw:"), rb = b.startsWith("raw:");
    if (!ra && !rb) return a.localeCompare(b); // both real dateKeys (YYYY-MM-DD) sort chronologically as strings
    if (ra && rb) return a.localeCompare(b);
    return ra ? -1 : 1; // unresolved dates first, so they never get mistaken for "the latest day"
  });
}

// Shared by CSE and Knowledge — both teams' real day-by-day, task-by-task timesheets, live
// from their actual Google Sheets rather than the CSV form everyone else uses, since that's
// genuinely how these teams track their work. Only the endpoint, label and color differ.
function TeamTimesheetView({ endpoint, teamLabel, gradient, accent }) {
  const [data, setData] = useState(null); // null = loading
  const [error, setError] = useState(null);
  const [selectedDay, setSelectedDay] = useState(null); // "Day|Date" key

  useEffect(() => {
    let cancelled = false;
    fetch(endpoint, { cache: "no-store" })
      .then(r => r.json())
      .then(json => {
        if (cancelled) return;
        if (json.error) { setError(json.error); return; }
        setData(json.people);
        const allDays = sortedDayKeys(json.people);
        setSelectedDay(allDays[allDays.length - 1] || null);
      })
      .catch(e => { if (!cancelled) setError(e.message); });
    return () => { cancelled = true; };
  }, [endpoint]);

  if (error) return <p className="text-sm text-red-400 py-4">Couldn't load the {teamLabel} timesheet: {error}</p>;
  if (!data) return <div className="flex items-center gap-2 py-4 text-xs text-gray-400"><span className="w-3 h-3 border-2 border-gray-300 border-t-transparent rounded-full animate-spin"></span>Loading live timesheet…</div>;

  const allDays = sortedDayKeys(data);
  const activeDay = selectedDay || allDays[allDays.length - 1];
  const daySummaryRows = data.flatMap(({ person, entries }) =>
    entries.filter(e => dayGroupKey(e) === activeDay).map(e => [person, e.task, e.description, e.hours, e.remarks])
  );

  return (
    <div>
      <div className="bg-white rounded-2xl border border-gray-100 shadow-sm overflow-hidden mb-4">
        <div className={`px-5 py-4 bg-gradient-to-r ${gradient} text-white flex items-center justify-between flex-wrap gap-3`}>
          <div>
            <span className="text-base font-bold">⏱️ Live Timesheet</span>
            <p className="text-[11px] text-white/70 mt-0.5">Day-by-day, task-by-task, straight from the team's sheet</p>
          </div>
          <div className="flex items-center gap-2">
            {allDays.length > 0 && (
              <select value={activeDay || ""} onChange={e => setSelectedDay(e.target.value)}
                className="text-sm px-3 py-1.5 rounded-lg text-gray-800 font-medium">
                {allDays.map(d => <option key={d} value={d}>{dayGroupLabel(d, data)}</option>)}
              </select>
            )}
            {activeDay && daySummaryRows.length > 0 && (
              <ExportMenu
                filename={`${teamLabel}-Productivity-${activeDay.startsWith("raw:") ? "summary" : activeDay}`}
                header={["Person", "Task", "Description", "Hours", "Remarks"]}
                rows={daySummaryRows}
              />
            )}
          </div>
        </div>
      </div>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        {data.map(({ person, entries }) => {
          const dayEntries = entries.filter(e => dayGroupKey(e) === activeDay);
          const total = dayEntries.reduce((s, e) => s + (e.hours || 0), 0);
          return (
            <div key={person} className="bg-white rounded-xl overflow-hidden border border-gray-100 shadow-sm hover:shadow-md transition-shadow">
              <div className={`h-1 bg-gradient-to-r ${gradient}`} />
              <div className="p-5">
                <div className="flex justify-between items-center mb-3">
                  <div className="flex items-center gap-3">
                    <div className={`w-10 h-10 rounded-full flex items-center justify-center text-sm font-bold text-white bg-gradient-to-br ${gradient}`}>{person[0]}</div>
                    <p className="text-base font-semibold">{person}</p>
                  </div>
                  {total > 0 && <span className="text-2xl font-bold" style={{ color: accent }}>{total.toFixed(2)}h</span>}
                </div>
                {dayEntries.length > 0 ? (
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="text-left text-gray-400 border-b border-gray-100">
                        <th className="py-1.5 text-[11px] uppercase tracking-wide">Task</th>
                        <th className="py-1.5 text-[11px] uppercase tracking-wide">Description</th>
                        <th className="py-1.5 text-right text-[11px] uppercase tracking-wide">Hours</th>
                        <th className="py-1.5 text-left text-[11px] uppercase tracking-wide pl-2">Remarks</th>
                      </tr>
                    </thead>
                    <tbody>
                      {dayEntries.map((e, i) => (
                        <tr key={i} className="border-b border-gray-50 last:border-0 align-top">
                          <td className="py-2 pr-2 font-medium text-gray-700">{e.task}</td>
                          <td className="py-2 pr-2 text-gray-400">{e.description}</td>
                          <td className="py-2 text-right font-medium whitespace-nowrap" style={{ color: accent }}>{e.hours > 0 ? e.hours + "h" : ""}</td>
                          <td className="py-2 pl-2 text-gray-400">{e.remarks}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                ) : <p className="text-sm text-gray-300 italic py-2">No entries for this day</p>}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function CSETimesheetView() {
  return <TeamTimesheetView endpoint="/api/live-cse-timesheet" teamLabel="CSE" gradient="from-red-500 to-rose-600" accent="#ef4444" />;
}

function KnowledgeTimesheetView() {
  return <TeamTimesheetView endpoint="/api/live-knowledge-tracker" teamLabel="Knowledge" gradient="from-cyan-500 to-blue-500" accent="#06b6d4" />;
}

// Content and Video's real daily tracker — same idea as CSE's, different columns (Activity
// Type, Client, Task, Notes/Description), live from their actual shared sheet instead of the
// old Google Form.
function ContentVideoTrackerView({ team, endpoint }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [selectedDay, setSelectedDay] = useState(null);
  const apiPath = endpoint || "/api/live-content-video-tracker";

  useEffect(() => {
    let cancelled = false;
    setData(null);
    setError(null);
    setSelectedDay(null);
    fetch(`${apiPath}?team=${encodeURIComponent(team)}`, { cache: "no-store" })
      .then(r => r.json())
      .then(json => {
        if (cancelled) return;
        if (json.error) { setError(json.error); return; }
        setData(json.people);
        const allDays = sortedDayKeys(json.people);
        setSelectedDay(allDays[allDays.length - 1] || null);
      })
      .catch(e => { if (!cancelled) setError(e.message); });
    return () => { cancelled = true; };
  }, [team, apiPath]);

  if (error) return <p className="text-sm text-red-400 py-4">Couldn't load the {team} tracker: {error}</p>;
  if (!data) return <div className="flex items-center gap-2 py-4 text-xs text-gray-400"><span className="w-3 h-3 border-2 border-gray-300 border-t-transparent rounded-full animate-spin"></span>Loading live tracker…</div>;

  const allDays = sortedDayKeys(data);
  const activeDay = selectedDay || allDays[allDays.length - 1];
  const teamColor = TEAM_COLORS[team] || "#10b981";
  const teamGradient = TEAM_GRADIENTS[team] || "from-emerald-500 to-teal-500";
  const daySummaryRows = data.flatMap(({ person, entries }) =>
    entries.filter(e => dayGroupKey(e) === activeDay).map(e => [person, e.task, e.activityType, e.client, e.hours, e.notes])
  );

  return (
    <div>
      <div className="bg-white rounded-2xl border border-gray-100 shadow-sm overflow-hidden mb-4">
        <div className={`px-5 py-4 bg-gradient-to-r ${teamGradient} text-white flex items-center justify-between flex-wrap gap-3`}>
          <div>
            <span className="text-base font-bold">{TEAM_ICONS[team] || "✍️"} Live {team} Tracker</span>
            <p className="text-[11px] text-white/70 mt-0.5">Day-by-day, task-by-task, straight from the team's sheet</p>
          </div>
          <div className="flex items-center gap-2">
            {allDays.length > 0 && (
              <select value={activeDay || ""} onChange={e => setSelectedDay(e.target.value)}
                className="text-sm px-3 py-1.5 rounded-lg text-gray-800 font-medium">
                {allDays.map(d => <option key={d} value={d}>{dayGroupLabel(d, data)}</option>)}
              </select>
            )}
            {activeDay && daySummaryRows.length > 0 && (
              <ExportMenu
                filename={`${team}-Productivity-${activeDay.startsWith("raw:") ? "summary" : activeDay}`}
                header={["Person", "Task", "Activity Type", "Client", "Hours", "Notes"]}
                rows={daySummaryRows}
              />
            )}
          </div>
        </div>
      </div>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        {data.map(({ person, entries }) => {
          const dayEntries = entries.filter(e => dayGroupKey(e) === activeDay);
          const total = dayEntries.reduce((s, e) => s + (e.hours || 0), 0);
          return (
            <div key={person} className="bg-white rounded-xl overflow-hidden border border-gray-100 shadow-sm hover:shadow-md transition-shadow">
              <div className={`h-1 bg-gradient-to-r ${teamGradient}`} />
              <div className="p-5">
                <div className="flex justify-between items-center mb-3">
                  <div className="flex items-center gap-3">
                    <div className={`w-10 h-10 rounded-full flex items-center justify-center text-sm font-bold text-white bg-gradient-to-br ${teamGradient}`}>{person[0]}</div>
                    <p className="text-base font-semibold">{person}</p>
                  </div>
                  {total > 0 && <span className="text-2xl font-bold" style={{ color: teamColor }}>{total.toFixed(2)}h</span>}
                </div>
                {dayEntries.length > 0 ? (
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="text-left text-gray-400 border-b border-gray-100">
                        <th className="py-1.5 text-[11px] uppercase tracking-wide">Task</th>
                        <th className="py-1.5 text-[11px] uppercase tracking-wide">Client</th>
                        <th className="py-1.5 text-right text-[11px] uppercase tracking-wide">Hours</th>
                        <th className="py-1.5 text-left text-[11px] uppercase tracking-wide pl-2">Notes</th>
                      </tr>
                    </thead>
                    <tbody>
                      {dayEntries.map((e, i) => (
                        <tr key={i} className="border-b border-gray-50 last:border-0 align-top">
                          <td className="py-2 pr-2 font-medium text-gray-700">{e.task}{e.activityType && e.activityType !== "Task" ? <span className="block text-[10px] text-gray-400">{e.activityType}</span> : null}</td>
                          <td className="py-2 pr-2 text-gray-400">{e.client}</td>
                          <td className="py-2 text-right font-medium whitespace-nowrap" style={{ color: teamColor }}>{e.hours > 0 ? e.hours + "h" : ""}</td>
                          <td className="py-2 pl-2 text-gray-400">{e.notes}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                ) : <p className="text-sm text-gray-300 italic py-2">No entries for this day</p>}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// One combined download for every live-tracked team at once, so getting the day's summary
// doesn't require opening each team's card one at a time. Pulls from all seven live endpoints
// (CSE, Knowledge, Content, Video, Design, HR, Finance) in parallel and lets the person pick a
// single day across all of them, same real-date grouping as each team's own view.

// "Week 1" of a month starts the Monday on/before the 1st and runs through that Friday; every
// 7 days after that anchor Monday is the next week. Computed purely from the calendar, so it
// never needs updating from month to month — plug in any date and it resolves itself.
function weekOfMonth(dateKey) {
  const d = new Date(dateKey + "T00:00:00Z");
  const firstOfMonth = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
  const firstDow = firstOfMonth.getUTCDay(); // 0=Sun..6=Sat
  const backToMonday = (firstDow + 6) % 7; // days to step back from the 1st to reach its Monday
  const anchorMonday = new Date(firstOfMonth);
  anchorMonday.setUTCDate(anchorMonday.getUTCDate() - backToMonday);
  const diffDays = Math.round((d - anchorMonday) / (24 * 3600 * 1000));
  return Math.floor(diffDays / 7) + 1;
}
function weeksInMonthCount(monthKey) {
  const [y, m] = monthKey.split("-").map(Number);
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate(); // last calendar day of month m
  return weekOfMonth(`${monthKey}-${String(lastDay).padStart(2, "0")}`);
}
// The Monday that starts a given week-of-month, so the weekly table can show each column's
// actual date (e.g. "Mon 7 Sep") instead of just the bare weekday name.
function weekStartDate(monthKey, weekNum) {
  const [y, m] = monthKey.split("-").map(Number);
  const firstOfMonth = new Date(Date.UTC(y, m - 1, 1));
  const firstDow = firstOfMonth.getUTCDay();
  const backToMonday = (firstDow + 6) % 7;
  const anchor = new Date(firstOfMonth);
  anchor.setUTCDate(anchor.getUTCDate() - backToMonday + (weekNum - 1) * 7);
  return anchor; // Monday of that week
}

// Monthly hours summary for every live team — Team | Person | W1 | W2 | ... | Month Total —
// built straight from each team's real logged dates, same seven live endpoints as the
// all-teams daily export, just bucketed by week-of-month instead of by single day.
const DOW_LABELS = ["Mon", "Tue", "Wed", "Thu", "Fri"];

function ProductivityMonthlySummary() {
  const [allPeople, setAllPeople] = useState(null);
  const [failedTeams, setFailedTeams] = useState([]);
  const [selectedMonth, setSelectedMonth] = useState(null);
  const [viewMode, setViewMode] = useState("monthly"); // "monthly" | "weekly"
  const [selectedWeek, setSelectedWeek] = useState(null); // null = auto (most recent week with data)
  const [showWeeklyTable, setShowWeeklyTable] = useState(false); // weekly table stays tucked behind a button until asked for
  const [leaveRecords, setLeaveRecords] = useState([]); // from the Attendance tab's own leave log — the authoritative source for AL/SL/EL, not the live trackers

  useEffect(() => {
    let cancelled = false;
    const sources = [
      { team: "CSE", url: "/api/live-cse-timesheet" },
      { team: "Knowledge", url: "/api/live-knowledge-tracker" },
      { team: "Content", url: "/api/live-content-video-tracker?team=Content" },
      { team: "Video", url: "/api/live-content-video-tracker?team=Video" },
      { team: "Design", url: "/api/live-content-video-tracker?team=Design" },
      { team: "Social", url: "/api/live-content-video-tracker?team=Social" },
      { team: "HR", url: "/api/live-hr?team=HR" },
      { team: "Finance", url: "/api/live-hr?team=Finance" },
    ];
    Promise.all(sources.map(({ team, url }) =>
      fetch(url, { cache: "no-store" }).then(r => r.json())
        .then(json => json.error ? { team, failed: true } : { team, people: (json.people || []).map(p => ({ team, ...p })) })
        .catch(() => ({ team, failed: true }))
    )).then(results => {
      if (cancelled) return;
      setFailedTeams(results.filter(r => r.failed).map(r => r.team));
      const combined = results.filter(r => !r.failed).flatMap(r => r.people);
      setAllPeople(combined);
      const months = new Set();
      combined.forEach(p => p.entries.forEach(e => { if (e.dateKey) months.add(e.dateKey.slice(0, 7)); }));
      const sortedMonths = Array.from(months).sort();
      // Some sheets have pre-filled template rows for weeks that haven't happened yet, so
      // "the latest month with any data" can land on a future month that looks empty of real
      // work. Default to the real current month when it has data; only fall back to the
      // latest future month on record if nothing up to today exists yet.
      const todayMonthKey = new Date().toISOString().slice(0, 7);
      const notFuture = sortedMonths.filter(m => m <= todayMonthKey);
      setSelectedMonth((notFuture.length ? notFuture[notFuture.length - 1] : sortedMonths[sortedMonths.length - 1]) || null);
    });
    // Leave from the Kakitangan attendance reports (full/half-day Annual & Sick) is read-only
    // data inside attendance_records.data.weekly rows — fold it in next to the manual log.
    Promise.all([
      supabase.from("leave_records").select("person_name,date,leave_type,duration"),
      supabase.from("attendance_records").select("data"),
    ]).then(([{ data: manual }, { data: att }]) => {
      if (cancelled) return;
      const out = [...(manual || [])];
      (att || []).forEach(m => Object.values(m?.data?.weekly || {}).flat().forEach(r => {
        if (!r.lv) return;
        const [d, mo, y] = String(r.date).split("/").map(Number);
        if (!d) return;
        const iso = `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
        if (out.some(l => l.date === iso && l.leave_type === r.lv && (l.person_name || "").trim().toLowerCase().split(/\s+/)[0] === (r.name || "").trim().toLowerCase().split(/\s+/)[0])) return;
        out.push({ person_name: r.name, date: iso, leave_type: r.lv, duration: r.lvd || "full" });
      }));
      setLeaveRecords(out);
    });
    return () => { cancelled = true; };
  }, []);

  if (!allPeople) return <div className="flex items-center gap-2 py-3 text-xs text-gray-400 mb-2"><span className="w-3 h-3 border-2 border-gray-300 border-t-transparent rounded-full animate-spin"></span>Loading monthly summary…</div>;

  const monthsAvailable = Array.from(new Set(allPeople.flatMap(p => p.entries.filter(e => e.dateKey).map(e => e.dateKey.slice(0, 7))))).sort();
  const monthKey = selectedMonth || monthsAvailable[monthsAvailable.length - 1];
  const numWeeks = monthKey ? weeksInMonthCount(monthKey) : 0;
  const weekNums = Array.from({ length: numWeeks }, (_, i) => i + 1);
  const teamOrder = ["CSE", "Knowledge", "Content", "Video", "Design", "Social", "HR", "Finance"];

  const monthEntries = monthKey ? allPeople.flatMap(({ team, person, entries }) => entries.filter(e => e.dateKey && e.dateKey.slice(0, 7) === monthKey).map(e => ({ team, person, ...e }))) : [];
  // "Most recent week with data" rather than just the month's last calendar week, so switching
  // into Weekly view lands on whichever week people have actually been logging, not an empty
  // tail — and never a pre-filled future week from a sheet's template rows, by preferring the
  // latest date that isn't after today.
  const todayKey = new Date().toISOString().slice(0, 10);
  const datesInMonth = monthEntries.map(e => e.dateKey).sort();
  const notFutureDates = datesInMonth.filter(d => d <= todayKey);
  const latestDateInMonth = (notFutureDates.length ? notFutureDates : datesInMonth).slice(-1)[0] || null;
  const defaultWeek = latestDateInMonth ? weekOfMonth(latestDateInMonth) : (weekNums[weekNums.length - 1] || 1);
  const activeWeek = selectedWeek || defaultWeek;

  // Monthly pivot: Team | Person | W1 | W2 | ... | Month Total
  const byPersonMonth = {};
  monthEntries.forEach(e => {
    const key = `${e.team}|${e.person}`;
    if (!byPersonMonth[key]) byPersonMonth[key] = { team: e.team, person: e.person, weeks: {} };
    const wk = weekOfMonth(e.dateKey);
    byPersonMonth[key].weeks[wk] = (byPersonMonth[key].weeks[wk] || 0) + (e.hours || 0);
  });
  const monthRows = Object.values(byPersonMonth).sort((a, b) =>
    (teamOrder.indexOf(a.team) - teamOrder.indexOf(b.team)) || a.person.localeCompare(b.person)
  );
  const monthTotal = p => weekNums.reduce((s, w) => s + (p.weeks[w] || 0), 0);

  // Actual calendar date for each Mon-Fri column of the active week, e.g. "7 Sep".
  const weekMonday = monthKey ? weekStartDate(monthKey, activeWeek) : null;
  const weekDates = DOW_LABELS.map((_, i) => {
    if (!weekMonday) return null;
    const d = new Date(weekMonday);
    d.setUTCDate(d.getUTCDate() + i);
    return d.toISOString().slice(0, 10);
  });

  // AL/SL/EL come from the Attendance tab's own leave log (leave_records), not the live
  // trackers — those don't carry leave markers, they just have no row for that person that day.
  // The Attendance "+ Update Leave" person picker is sourced from the attendance biometric
  // sheet's own names, not the live tracker's "person" field, so the two can spell the same
  // person differently (a full name vs. a first name, different capitalization). An exact
  // string match silently drops every leave record whose name doesn't line up character-for-
  // character — matching on the first name-word (or either name containing the other) instead
  // means "Marcus" still finds "Marcus Lee", and a nickname still finds a longer sheet name.
  const namesMatch = (a, b) => {
    const x = (a || "").trim().toLowerCase();
    const y = (b || "").trim().toLowerCase();
    if (!x || !y) return false;
    if (x === y || x.includes(y) || y.includes(x)) return true;
    // Nicknames used in the trackers vs the full names on the Kakitangan reports.
    const ALIAS = { rosie: "rosemarie", rosiee: "rosemarie", maha: "mahalechumy" };
    const fw = t => { const w = t.split(/\s+/)[0]; return ALIAS[w] || w; };
    return fw(x) === fw(y);
  };
  const findLeave = (personName, date) => leaveRecords.find(r => r.date === date && namesMatch(r.person_name, personName));

  // Weekly day-by-day: Team | Person | Mon | Tue | Wed | Thu | Fri, for the selected week only.
  // Seeded from the FULL known roster (every person any live tracker route has a tab for),
  // not just people who logged hours this week — otherwise someone on leave the entire week
  // (zero tracker rows, since a full leave day simply has no row) vanishes from the table
  // instead of showing up with their leave marked. Restricted to people who either have some
  // tracker activity this month, or a leave record landing on one of this week's 5 dates, so
  // an unrelated/empty month doesn't list the entire roster with blank dashes.
  const monthActiveKeys = new Set(monthEntries.map(e => `${e.team}|${e.person}`));
  const weekLeaveKeys = new Set();
  allPeople.forEach(p => {
    if (weekDates.some(date => date && findLeave(p.person, date))) weekLeaveKeys.add(`${p.team}|${p.person}`);
  });
  const byPersonWeek = {};
  allPeople.forEach(p => {
    const key = `${p.team}|${p.person}`;
    if (monthActiveKeys.has(key) || weekLeaveKeys.has(key)) {
      byPersonWeek[key] = { team: p.team, person: p.person, days: {}, leaveDays: {} };
    }
  });
  monthEntries.filter(e => weekOfMonth(e.dateKey) === activeWeek).forEach(e => {
    const dow = new Date(e.dateKey + "T00:00:00Z").getUTCDay(); // 0 Sun..6 Sat
    if (dow < 1 || dow > 5) return; // week runs Mon-Fri only
    const label = DOW_LABELS[dow - 1];
    const key = `${e.team}|${e.person}`;
    if (!byPersonWeek[key]) byPersonWeek[key] = { team: e.team, person: e.person, days: {}, leaveDays: {} };
    byPersonWeek[key].days[label] = (byPersonWeek[key].days[label] || 0) + (e.hours || 0);
  });
  // Leave is checked per calendar day against leave_records directly, independent of whether
  // the live tracker has any row that day — a full leave day usually has no tracker row at all.
  Object.values(byPersonWeek).forEach(row => {
    DOW_LABELS.forEach((label, i) => {
      const date = weekDates[i];
      if (!date) return;
      const rec = findLeave(row.person, date);
      if (rec) row.leaveDays[label] = { type: rec.leave_type, duration: rec.duration };
    });
  });
  const weekRows = Object.values(byPersonWeek).sort((a, b) =>
    (teamOrder.indexOf(a.team) - teamOrder.indexOf(b.team)) || a.person.localeCompare(b.person)
  );
  const weekTotal = p => DOW_LABELS.reduce((s, d) => s + (p.days[d] || 0), 0);
  const leaveCounts = p => DOW_LABELS.reduce((acc, d) => {
    const rec = p.leaveDays[d];
    if (!rec) return acc;
    const amount = rec.duration === "full" ? 1 : 0.5;
    if (rec.type === "AL" || rec.type === "EL") acc.alEl += amount;
    else if (rec.type === "SL") acc.sl += amount;
    return acc;
  }, { alEl: 0, sl: 0 });

  const weekDateLabels = DOW_LABELS.map((_, i) => {
    if (!weekMonday) return "";
    const d = new Date(weekMonday);
    d.setUTCDate(d.getUTCDate() + i);
    return d.toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
  });

  const rows = viewMode === "monthly" ? monthRows : weekRows;

  return (
    <div className="bg-white rounded-2xl border border-gray-100 shadow-sm overflow-hidden mb-5">
      <div className="px-5 py-3 bg-gray-50 border-b border-gray-100 flex items-center justify-between flex-wrap gap-3">
        <div>
          <p className="text-sm font-bold">🗓️ {viewMode === "monthly" ? "Monthly" : "Weekly"} Hours Summary</p>
          <p className="text-[11px] text-gray-400">
            {viewMode === "monthly"
              ? "Hours by week — Week 1 is the Mon–Fri containing the 1st, every 7 days after that"
              : `Day-by-day hours for Week ${activeWeek} (Mon–Fri)`}
          </p>
          {failedTeams.length > 0 && <p className="text-[11px] text-amber-500 mt-0.5">Couldn't load: {failedTeams.join(", ")}</p>}
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <div className="flex bg-gray-100 rounded-lg p-0.5">
            <button onClick={() => setViewMode("monthly")} className={`px-3 py-1 rounded-md text-sm font-medium ${viewMode === "monthly" ? "bg-white shadow-sm" : "text-gray-500"}`}>Monthly</button>
            <button onClick={() => setViewMode("weekly")} className={`px-3 py-1 rounded-md text-sm font-medium ${viewMode === "weekly" ? "bg-white shadow-sm" : "text-gray-500"}`}>Weekly Total Hours</button>
          </div>
          {monthsAvailable.length > 0 && (
            <select value={monthKey || ""} onChange={e => { setSelectedMonth(e.target.value); setSelectedWeek(null); }}
              className="text-sm px-3 py-1.5 rounded-lg border border-gray-200 text-gray-800 font-medium">
              {monthsAvailable.map(m => <option key={m} value={m}>{monthLabel(m)}</option>)}
            </select>
          )}
          {viewMode === "weekly" && weekNums.length > 0 && (
            <select value={activeWeek} onChange={e => setSelectedWeek(parseInt(e.target.value, 10))}
              className="text-sm px-3 py-1.5 rounded-lg border border-gray-200 text-gray-800 font-medium">
              {weekNums.map(w => <option key={w} value={w}>Week {w}</option>)}
            </select>
          )}
          {rows.length > 0 && (
            viewMode === "monthly" ? (
              <ExportMenu
                filename={`Monthly-Hours-Summary-${monthKey || "summary"}`}
                header={["Team", "Person", ...weekNums.map(w => `W${w}`), "Month Total"]}
                rows={monthRows.map(p => [p.team, p.person, ...weekNums.map(w => (p.weeks[w] || 0) > 0 ? (p.weeks[w] || 0).toFixed(2) : ""), monthTotal(p).toFixed(2)])}
              />
            ) : (
              <ExportMenu
                filename={`Weekly-Hours-Summary-${monthKey || "summary"}-W${activeWeek}`}
                header={["Team", "Person", ...DOW_LABELS.map((d, i) => `${d} ${weekDateLabels[i]}`), "Week Total", "Number of AL/EL", "Number of SL"]}
                rows={weekRows.map(p => {
                  const lc = leaveCounts(p);
                  return [p.team, p.person, ...DOW_LABELS.map(d => {
                    const hrs = p.days[d] || 0;
                    const rec = p.leaveDays[d];
                    const leaveLabel = rec ? rec.type + (rec.duration !== "full" ? " (½)" : "") : "";
                    if (hrs > 0 && leaveLabel) return `${hrs.toFixed(2)} + ${leaveLabel}`;
                    if (hrs > 0) return hrs.toFixed(2);
                    return leaveLabel;
                  }), weekTotal(p).toFixed(2), lc.alEl, lc.sl];
                })}
              />
            )
          )}
          {viewMode === "weekly" && (
            <button onClick={() => setShowWeeklyTable(v => !v)}
              className="text-xs font-medium text-gray-500 hover:text-gray-800 border border-gray-200 px-3 py-1.5 rounded-lg">
              {showWeeklyTable ? "Hide table" : `Show Week ${activeWeek} table`}
            </button>
          )}
        </div>
      </div>
      {viewMode === "monthly" ? (
        monthRows.length > 0 ? (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="bg-gray-50 border-b border-gray-100">
                  <th className="px-4 py-2.5 text-left text-[11px] font-semibold text-gray-400 uppercase">Team</th>
                  <th className="px-4 py-2.5 text-left text-[11px] font-semibold text-gray-400 uppercase">Person</th>
                  {weekNums.map(w => <th key={w} className="px-4 py-2.5 text-right text-[11px] font-semibold text-gray-400 uppercase">W{w}</th>)}
                  <th className="px-4 py-2.5 text-right text-[11px] font-semibold text-gray-400 uppercase">Month Total</th>
                </tr>
              </thead>
              <tbody>
                {monthRows.map((p, i) => (
                  <tr key={p.team + p.person + i} className="border-b border-gray-50 last:border-0 hover:bg-gray-50">
                    <td className="px-4 py-2.5"><span className="text-xs px-2 py-0.5 rounded text-white whitespace-nowrap" style={{ background: TEAM_COLORS[p.team] || "#888" }}>{p.team}</span></td>
                    <td className="px-4 py-2.5 font-medium">{p.person}</td>
                    {weekNums.map(w => (
                      <td key={w} className="px-4 py-2.5 text-right text-gray-600">{p.weeks[w] ? p.weeks[w].toFixed(2) + "h" : "—"}</td>
                    ))}
                    <td className="px-4 py-2.5 text-right font-bold text-gray-800">{monthTotal(p).toFixed(2)}h</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <p className="text-sm text-gray-300 italic px-5 py-4">No entries for {monthKey ? monthLabel(monthKey) : "this month"}</p>
      ) : showWeeklyTable ? (
        weekRows.length > 0 ? (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="bg-gray-50 border-b border-gray-100">
                  <th className="px-4 py-2.5 text-left text-[11px] font-semibold text-gray-400 uppercase">Team</th>
                  <th className="px-4 py-2.5 text-left text-[11px] font-semibold text-gray-400 uppercase">Person</th>
                  {DOW_LABELS.map((d, i) => (
                    <th key={d} className="px-4 py-2.5 text-right text-[11px] font-semibold text-gray-400 uppercase">
                      {d}<div className="text-[9px] normal-case font-normal text-gray-300">{weekDateLabels[i]}</div>
                    </th>
                  ))}
                  <th className="px-4 py-2.5 text-right text-[11px] font-semibold text-gray-400 uppercase">Week Total</th>
                  <th className="px-4 py-2.5 text-right text-[11px] font-semibold text-gray-400 uppercase">Number of AL/EL</th>
                  <th className="px-4 py-2.5 text-right text-[11px] font-semibold text-gray-400 uppercase">Number of SL</th>
                </tr>
              </thead>
              <tbody>
                {weekRows.map((p, i) => {
                  const lc = leaveCounts(p);
                  return (
                    <tr key={p.team + p.person + i} className="border-b border-gray-50 last:border-0 hover:bg-gray-50">
                      <td className="px-4 py-2.5"><span className="text-xs px-2 py-0.5 rounded text-white whitespace-nowrap" style={{ background: TEAM_COLORS[p.team] || "#888" }}>{p.team}</span></td>
                      <td className="px-4 py-2.5 font-medium">{p.person}</td>
                      {DOW_LABELS.map(d => {
                        const hrs = p.days[d] || 0;
                        const rec = p.leaveDays[d];
                        const leaveTag = rec && <span className="font-bold text-amber-600">{rec.type}{rec.duration !== "full" ? " ½" : ""}</span>;
                        return (
                          <td key={d} className="px-4 py-2.5 text-right text-gray-600">
                            {hrs > 0 && rec ? <>{hrs.toFixed(2)}h <span className="text-gray-300">·</span> {leaveTag}</> : hrs > 0 ? hrs.toFixed(2) + "h" : rec ? leaveTag : "—"}
                          </td>
                        );
                      })}
                      <td className="px-4 py-2.5 text-right font-bold text-gray-800">{weekTotal(p).toFixed(2)}h</td>
                      <td className="px-4 py-2.5 text-right font-bold text-gray-600">{lc.alEl}</td>
                      <td className="px-4 py-2.5 text-right font-bold text-gray-600">{lc.sl}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : <p className="text-sm text-gray-300 italic px-5 py-4">No entries for Week {activeWeek}</p>
      ) : (
        <p className="text-xs text-gray-300 px-5 py-4">Click "Show Week {activeWeek} table" above to view it, or use Download to export directly.</p>
      )}
    </div>
  );
}

// Weekly Website Traffic Report — a summary table (one row per portal per week) that expands,
// per row, into the channel-by-channel breakdown ("how it comes") straight from the sheet.
function WebsiteTrafficView() {
  const [weeks, setWeeks] = useState(null);
  const [error, setError] = useState(null);
  const [debug, setDebug] = useState(null);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/live-website-traffic", { cache: "no-store" })
      .then(r => r.json())
      .then(json => {
        if (cancelled) return;
        if (json.error) { setError(json.error); return; }
        setWeeks(json.weeks);
        setDebug(json.debug || null);
      })
      .catch(e => { if (!cancelled) setError(e.message); });
    return () => { cancelled = true; };
  }, []);

  const fmt = n => (n === null || n === undefined) ? "-" : n.toLocaleString();
  const delta = (curr, prior) => {
    if (!prior) return null;
    const pct = ((curr - prior) / prior) * 100;
    return { pct, up: pct >= 0 };
  };
  const DeltaBadge = ({ d }) => !d ? null : (
    <span className={`inline-flex items-center gap-0.5 text-xs font-semibold ${d.up ? "text-emerald-500" : "text-red-400"}`}>{d.up ? "▲" : "▼"}{Math.abs(d.pct).toFixed(0)}%</span>
  );

  if (error) return <p className="text-sm text-red-400 py-4">Couldn't load the traffic report: {error}</p>;
  if (!weeks) return (
    <div className="flex items-center gap-2 py-4 text-xs text-gray-400">
      <span className="w-3 h-3 border-2 border-gray-300 border-t-transparent rounded-full animate-spin"></span>Loading live traffic data…
    </div>
  );

  const channelWeeks = weeks.filter(w => Array.isArray(w.channels));
  const fbWeeks = weeks.filter(w => w.portal === "FB Group");

  // One section per week label — AfterSchool and School Advisor share the same "Date : ..."
  // blocks in the sheet, so they land in the same section automatically.
  const byLabel = {};
  channelWeeks.forEach(w => {
    (byLabel[w.weekLabel] = byLabel[w.weekLabel] || { label: w.weekLabel, endDate: w.endDate, portals: {} }).portals[w.portal] = w;
  });
  const sections = Object.values(byLabel).sort((a, b) => (b.endDate || "").localeCompare(a.endDate || ""));

  // FB Group runs on its own weekly blocks, close to but not identical to the AFS/SA ones —
  // attach whichever FB week ends closest to each section's end date (within ~10 days).
  const fbSorted = [...fbWeeks].sort((a, b) => (a.endDate || "").localeCompare(b.endDate || ""));
  sections.forEach(sec => {
    let nearest = null, nearestDiff = Infinity;
    fbSorted.forEach(fw => {
      if (!fw.endDate || !sec.endDate) return;
      const diff = Math.abs(new Date(fw.endDate) - new Date(sec.endDate));
      if (diff < nearestDiff) { nearestDiff = diff; nearest = fw; }
    });
    sec.fb = nearestDiff <= 10 * 24 * 3600 * 1000 ? nearest : null;
  });

  // Chronological per-portal lists, for "vs the week before" badges.
  const weeksByPortal = {};
  channelWeeks.forEach(w => { (weeksByPortal[w.portal] = weeksByPortal[w.portal] || []).push(w); });
  Object.values(weeksByPortal).forEach(arr => arr.sort((a, b) => (a.endDate || "").localeCompare(b.endDate || "")));
  const prevOf = w => {
    const arr = weeksByPortal[w.portal] || [];
    const idx = arr.findIndex(x => x.weekLabel === w.weekLabel);
    return idx > 0 ? arr[idx - 1] : null;
  };
  const prevFbOf = w => {
    const idx = fbSorted.findIndex(x => x.weekLabel === w.weekLabel);
    return idx > 0 ? fbSorted[idx - 1] : null;
  };

  const th = "border border-gray-200 bg-gray-50 px-3 py-2 text-[11px] uppercase tracking-wide font-semibold text-gray-500 text-center";
  const td = "border border-gray-100 px-3 py-1.5 text-sm text-gray-700 text-right";
  const tdLeft = "border border-gray-100 px-3 py-1.5 text-sm text-gray-700 text-left";

  const latest = sections[0];
  const latestAfs = latest?.portals["AfterSchool"];
  const latestSa = latest?.portals["School Advisor"];
  const latestFb = latest?.fb;

  return (
    <>
      <h1 className="text-xl font-semibold mb-1">🌐 Website Traffic Report</h1>
      <p className="text-sm text-gray-400 mb-5">Every week, every portal, on one page — no picking a week to see the numbers.</p>

      {/* At a glance — the latest week's headline numbers, up top, no scrolling needed */}
      {latest && (
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 mb-6">
          {[
            { name: "AfterSchool", w: latestAfs, color: "#0284c7", icon: "🏫" },
            { name: "School Advisor", w: latestSa, color: "#7c3aed", icon: "🎓" },
            { name: "FB Group", w: latestFb, color: "#4f46e5", icon: "👥" },
          ].map(({ name, w, color, icon }) => {
            const isChannel = w && Array.isArray(w.channels);
            const headline = w ? (isChannel ? w.totalUsers : w.newMembers) : null;
            const prior = w ? (isChannel ? prevOf(w)?.totalUsers : prevFbOf(w)?.newMembers) : null;
            return (
              <div key={name} className="bg-white rounded-xl border border-gray-100 shadow-sm p-4">
                <p className="text-xs font-semibold text-gray-400">{icon} {name}</p>
                <p className="text-[10px] text-gray-300 mb-1">{w?.weekLabel || "no data yet"}</p>
                <div className="flex items-baseline gap-2">
                  <span className="text-2xl font-bold" style={{ color }}>{w ? fmt(headline) : "–"}</span>
                  <DeltaBadge d={w && delta(headline, prior)} />
                </div>
                <p className="text-[10px] text-gray-400 mt-0.5">{isChannel || !w ? "Total Users" : "New Members"}</p>
              </div>
            );
          })}
        </div>
      )}

      {/* Full history, every week stacked — exactly the sheet's own table shape, newest first */}
      <div className="space-y-4">
        {sections.map(sec => {
          const priorYear = Object.values(sec.portals).find(w => w.priorYearLabel)?.priorYearLabel?.slice(-4) || "";
          const currYear = sec.label.slice(-4);
          return (
            <div key={sec.label} className="bg-white rounded-2xl border border-gray-100 shadow-sm overflow-hidden">
              <div className="px-5 py-3 bg-gray-900 text-white">
                <span className="text-sm font-bold">Week of {sec.label}</span>
              </div>
              <div className="p-5">
                <div className="overflow-x-auto">
                  <table className="border-collapse w-full max-w-3xl">
                    <thead>
                      <tr>
                        <th className={th} rowSpan={2}>Portal</th>
                        <th className={th} rowSpan={2}>Name</th>
                        {priorYear && <th className={th} colSpan={2}>{priorYear}</th>}
                        <th className={th} colSpan={2}>{currYear}</th>
                      </tr>
                      <tr>
                        {priorYear && <><th className={th}>Total Users</th><th className={th}>Sessions</th></>}
                        <th className={th}>Total Users</th>
                        <th className={th}>Sessions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {["AfterSchool", "School Advisor"].map(portal => {
                        const w = sec.portals[portal];
                        const shortName = portal === "AfterSchool" ? "AFS" : "SA";
                        if (!w) return <tr key={portal}><td className={tdLeft}>{shortName}</td><td className={tdLeft} colSpan={priorYear ? 5 : 3}>No data for this week</td></tr>;
                        return w.channels.map((c, ci) => (
                          <tr key={portal + ci}>
                            {ci === 0 && <td className={tdLeft + " font-semibold align-top"} rowSpan={w.channels.length}>{shortName}</td>}
                            <td className={tdLeft}>{c.name}</td>
                            {priorYear && <><td className={td}>{fmt(c.priorUsers > 0 ? c.priorUsers : null)}</td><td className={td}>{fmt(c.priorSessions > 0 ? c.priorSessions : null)}</td></>}
                            <td className={td}>{fmt(c.users)}</td>
                            <td className={td}>{fmt(c.sessions)}</td>
                          </tr>
                        ));
                      })}
                    </tbody>
                  </table>
                </div>

                {/* FB Group — its own stats plus a direct link to the screenshots, since those
                    are pasted images the sheet API has no way to read out. */}
                {sec.fb && (
                  <div className="mt-4 pt-4 border-t border-gray-100 flex items-center justify-between flex-wrap gap-3">
                    <div className="flex items-center gap-6">
                      <p className="text-xs font-semibold text-gray-500">👥 FB Group ({sec.fb.weekLabel})</p>
                      <div>
                        <span className="text-[10px] text-gray-400 uppercase tracking-wide mr-1">New Members</span>
                        <span className="text-sm font-bold text-gray-700">{fmt(sec.fb.newMembers)}</span>
                        <DeltaBadge d={delta(sec.fb.newMembers, prevFbOf(sec.fb)?.newMembers)} />
                      </div>
                      <div>
                        <span className="text-[10px] text-gray-400 uppercase tracking-wide mr-1">Email DB</span>
                        <span className="text-sm font-bold text-gray-700">{fmt(sec.fb.emailDatabase)}</span>
                        <DeltaBadge d={delta(sec.fb.emailDatabase, prevFbOf(sec.fb)?.emailDatabase)} />
                      </div>
                    </div>
                    {sec.fb.sheetUrl && (
                      <a href={sec.fb.sheetUrl} target="_blank" rel="noopener noreferrer" className="text-xs text-blue-500 hover:text-blue-700 font-medium">
                        📸 View engagement screenshots &amp; top posts in sheet ↗
                      </a>
                    )}
                  </div>
                )}
              </div>
            </div>
          );
        })}
        {sections.length === 0 && (
          <div className="text-center py-6">
            <p className="text-sm text-gray-300 mb-3">No weeks found yet — the sheet connected fine, but nothing in it matched the expected layout.</p>
            {debug && (
              <details className="text-left bg-gray-50 rounded-lg p-3 max-w-2xl mx-auto">
                <summary className="text-xs font-semibold text-gray-500 cursor-pointer">Show what's actually being read from the sheet (for debugging)</summary>
                <pre className="text-[10px] text-gray-500 mt-2 overflow-x-auto whitespace-pre-wrap">{JSON.stringify(debug, null, 2)}</pre>
              </details>
            )}
          </div>
        )}
      </div>
    </>
  );
}

function DesignTrackerView() {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [selectedMonth, setSelectedMonth] = useState(null);
  const [selectedDay, setSelectedDay] = useState(null);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/live-design-tracker", { cache: "no-store" })
      .then(r => r.json())
      .then(json => {
        if (cancelled) return;
        if (json.error) { setError(json.error); return; }
        setData(json.people);
        const allMonths = Array.from(new Set(json.people.flatMap(p => Object.keys(p.months))));
        const monthsWithData = allMonths.filter(m => json.people.some(p => (p.months[m] || []).length > 0));
        setSelectedMonth(monthsWithData[monthsWithData.length - 1] || allMonths[0] || null);
      })
      .catch(e => { if (!cancelled) setError(e.message); });
    return () => { cancelled = true; };
  }, []);

  if (error) return <p className="text-sm text-red-400 py-4">Couldn't load the Design tracker: {error}</p>;
  if (!data) return <div className="flex items-center gap-2 py-4 text-xs text-gray-400"><span className="w-3 h-3 border-2 border-gray-300 border-t-transparent rounded-full animate-spin"></span>Loading live tracker…</div>;

  const allMonths = Array.from(new Set(data.flatMap(p => Object.keys(p.months))));
  const activeMonth = selectedMonth || allMonths[0];
  const tasksThisMonth = data.flatMap(p => (p.months[activeMonth] || []).map(t => ({ ...t, person: p.person })));
  const allDays = Array.from(new Set(tasksThisMonth.map(t => t.workingDate).filter(Boolean))).sort();
  const activeDay = selectedDay && allDays.includes(selectedDay) ? selectedDay : allDays[allDays.length - 1];

  return (
    <div>
      <div className="bg-white rounded-2xl border border-gray-100 shadow-sm overflow-hidden mb-4">
        <div className="px-5 py-4 bg-gradient-to-r from-indigo-500 to-purple-600 text-white flex items-center justify-between flex-wrap gap-3">
          <div>
            <span className="text-base font-bold">🎨 Live Workload Tracker</span>
            <p className="text-[11px] text-white/70 mt-0.5">Straight from the team's actual task queue</p>
          </div>
          <div className="flex items-center gap-2">
            {allMonths.length > 0 && (
              <select value={activeMonth || ""} onChange={e => { setSelectedMonth(e.target.value); setSelectedDay(null); }}
                className="text-sm px-3 py-1.5 rounded-lg text-gray-800 font-medium">
                {allMonths.map(m => <option key={m} value={m}>{m}</option>)}
              </select>
            )}
            {allDays.length > 0 && (
              <select value={activeDay || ""} onChange={e => setSelectedDay(e.target.value)}
                className="text-sm px-3 py-1.5 rounded-lg text-gray-800 font-medium">
                {allDays.map(d => <option key={d} value={d}>{d}</option>)}
              </select>
            )}
          </div>
        </div>
      </div>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        {data.map(({ person }) => {
          const dayTasks = tasksThisMonth.filter(t => t.person === person && t.workingDate === activeDay);
          const totalProduced = dayTasks.reduce((s, t) => s + (parseFloat(t.producedTime) || 0), 0);
          return (
            <div key={person} className="bg-white rounded-xl overflow-hidden border border-gray-100 shadow-sm hover:shadow-md transition-shadow">
              <div className="h-1 bg-gradient-to-r from-indigo-500 to-purple-600" />
              <div className="p-5">
                <div className="flex justify-between items-center mb-3">
                  <div className="flex items-center gap-3">
                    <div className="w-10 h-10 rounded-full flex items-center justify-center text-sm font-bold text-white bg-gradient-to-br from-indigo-500 to-purple-600">{person[0]}</div>
                    <div>
                      <p className="text-base font-semibold">{person}</p>
                      <p className="text-[11px] text-gray-400">{dayTasks.length} task{dayTasks.length === 1 ? "" : "s"}</p>
                    </div>
                  </div>
                  {totalProduced > 0 && <span className="text-2xl font-bold text-indigo-500">{totalProduced.toFixed(2)}h</span>}
                </div>
                {dayTasks.length > 0 ? (
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="text-left text-gray-400 border-b border-gray-100">
                        <th className="py-1.5 text-[11px] uppercase tracking-wide">Task Name</th>
                        <th className="py-1.5 text-right text-[11px] uppercase tracking-wide">Prod. Hours</th>
                      </tr>
                    </thead>
                    <tbody>
                      {dayTasks.map((t, i) => (
                        <tr key={i} className="border-b border-gray-50 last:border-0 align-top">
                          <td className="py-2 pr-2 font-medium text-gray-700">{t.taskName}</td>
                          <td className="py-2 text-right font-medium text-indigo-500 whitespace-nowrap">{t.producedTime ? t.producedTime + "h" : "—"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                ) : <p className="text-sm text-gray-300 italic py-2">No tasks for this day</p>}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function KpiDocs({ links }) {
  const urls = extractUrls(links);
  if (!urls.length) return <span className="text-gray-300">—</span>;
  return (
    <div className="flex items-center gap-1.5">
      {urls.slice(0, 3).map((u, i) => (
        <a key={i} href={u.url} target="_blank" rel="noopener noreferrer" title={u.label || u.url} className="text-blue-500 hover:text-blue-700">📄</a>
      ))}
      {urls.length > 3 && <span className="text-[10px] text-gray-400">+{urls.length - 3}</span>}
    </div>
  );
}

export default function DashboardPage() {
  const router = useRouter();
  const [user, setUser] = useState(null);
  const [profile, setProfile] = useState(null);
  const [loading, setLoading] = useState(true);
  const [prodData, setProdData] = useState(null);
  const [attIndex, setAttIndex] = useState([]);
  const [attData, setAttData] = useState({});
  const [page, setPage] = useState("overview");
  const [sideOpen, setSideOpen] = useState(true);
  const [date, setDate] = useState("");
  const [teamFilter, setTeamFilter] = useState("all");
  const [view, setView] = useState("daily");
  const [attMonth, setAttMonth] = useState("");
  const [modal, setModal] = useState(null);
  const [attWeek, setAttWeek] = useState("");
  const [attDate, setAttDate] = useState("");
  const [weeklySubView, setWeeklySubView] = useState("daily");
  const [expandedAttPerson, setExpandedAttPerson] = useState(null);
  const [leaveRecords, setLeaveRecords] = useState([]);
  const [showLeaveModal, setShowLeaveModal] = useState(false);
  const [leaveForm, setLeaveForm] = useState({ person_name: "", date: "", leave_type: "SL", duration: "full", remark: "" });
  const [editingLeaveId, setEditingLeaveId] = useState(null);
  const [dayStatusRecords, setDayStatusRecords] = useState([]);
  const [showDayStatusModal, setShowDayStatusModal] = useState(false);
  const [dayStatusForm, setDayStatusForm] = useState({ person_name: "", date: "", status_type: "WFH", duration: "full", remark: "" });
  const [editingDayStatusId, setEditingDayStatusId] = useState(null);
  const [selectedTeam, setSelectedTeam] = useState(null);
  const [employees, setEmployees] = useState([]);
  const [assets, setAssets] = useState([]);
  const [assetSearch, setAssetSearch] = useState("");
  const [assetModal, setAssetModal] = useState(null);
  const [assetForm, setAssetForm] = useState({ code: "", name: "" });
  const [allCheckouts, setAllCheckouts] = useState([]);
  const [assetPeriods, setAssetPeriods] = useState([]);
  const [selectedPeriodId, setSelectedPeriodId] = useState(null);
  const [showNewDatePicker, setShowNewDatePicker] = useState(false);
  const [selCompany, setSelCompany] = useState(null);
  const [selDept, setSelDept] = useState(null);
  const [empModal, setEmpModal] = useState(null);
  const [empForm, setEmpForm] = useState({ name: "", company: "", department: "", date_joined: "", folder_url: "" });
  const [kpiData, setKpiData] = useState(null);
  const [kpiPeriod, setKpiPeriod] = useState("");
  const [kpiViewMode, setKpiViewMode] = useState("weekly"); // "weekly" | "monthly"
  const [selectedProdTeam, setSelectedProdTeam] = useState(null);
  const [showKpiReport, setShowKpiReport] = useState(false);
  const prodDetailRef = useRef(null);

  useEffect(() => { init(); }, []);

  // Scrolls the Productivity detail panel into view when a team card is clicked, so the
  // person isn't left having to scroll down manually to find it.
  useEffect(() => {
    if (selectedProdTeam && prodDetailRef.current) {
      prodDetailRef.current.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }, [selectedProdTeam]);


  // Re-fetch the live sheets every 60s so edits made in Google Sheets show up here
  // automatically, without needing to reload the page.
  useEffect(() => {
    const id = setInterval(() => { if (user) loadData(); }, 60000);
    return () => clearInterval(id);
  }, [user]);

  async function init() {
    const { data: { session } } = await supabase.auth.getSession();
    if (!session) { router.push("/login"); return; }
    setUser(session.user);
    const { data: prof } = await supabase.from("profiles").select("*").eq("id", session.user.id).single();
    if (!prof || prof.role === "pending") { router.push("/login"); return; }
    setProfile(prof);
    await loadData();
    setLoading(false);
  }

  async function loadData() {
    // Fetch live from Google Sheet
    try {
      const liveRes = await fetch("/api/live-prod");
      const liveData = await liveRes.json();
      if (liveData.dates?.length) { setProdData(liveData); setDate(liveData.dates[0]); }
    } catch (e) { console.log("Sheet fetch error"); }
    const { data: empRows } = await supabase.from("employees").select("*").order("name");
    const { data: assetRows } = await supabase.from("assets").select("*").order("code");
    if (assetRows) setAssets(assetRows);
    const { data: checkoutRows } = await supabase.from("asset_checkouts").select("*").order("date_taken", { ascending: false });
    if (checkoutRows) setAllCheckouts(checkoutRows);
    const { data: periodRows } = await supabase.from("asset_periods").select("*").order("from_date", { ascending: false });
    if (periodRows) setAssetPeriods(periodRows);
    const { data: leaveRows } = await supabase.from("leave_records").select("*").order("date", { ascending: true });
    if (leaveRows) setLeaveRecords(leaveRows);
    const { data: dayStatusRows } = await supabase.from("day_status_records").select("*").order("date", { ascending: true });
    if (dayStatusRows) setDayStatusRecords(dayStatusRows);
    if (empRows) setEmployees(empRows);

    // Weekly KPI: merge the live-synced sheets with anything manually uploaded/pasted.
    // Content, Video, and Design are now FULLY live-synced from their own published
    // tabs, so any leftover manual entry for those teams is guaranteed stale/duplicate
    // and gets dropped entirely. Manual entries only apply to teams that don't have a
    // live feed at all yet (Social, CSE, Sales, Knowledge, Finance).
    const LIVE_COVERED_TEAMS = new Set(["Content", "Video", "Design"]);
    const { data: kpiRows } = await supabase.from("weekly_kpi").select("*").order("uploaded_at", { ascending: false }).limit(1);
    const manualEntries = (kpiRows?.length ? (kpiRows[0].data?.entries || []) : []).filter(e => !LIVE_COVERED_TEAMS.has(e.team));
    let liveKpiEntries = [];
    try {
      const liveKpiRes = await fetch("/api/live-kpi", { cache: "no-store" });
      const liveKpiJson = await liveKpiRes.json();
      if (liveKpiJson.entries?.length) liveKpiEntries = liveKpiJson.entries;
    } catch (e) { console.log("KPI sheet fetch error"); }
    const kpiKey = e => `${e.month}|${e.week}|${e.team}|${e.employee}`;
    const mergedKpi = new Map();
    manualEntries.forEach(e => mergedKpi.set(kpiKey(e), e));
    liveKpiEntries.forEach(e => mergedKpi.set(kpiKey(e), e));
    setKpiData({ entries: Array.from(mergedKpi.values()) });

    const { data: attRows } = await supabase.from("attendance_records").select("*").order("month_key", { ascending: false });
    if (attRows?.length) {
      setAttIndex(attRows.map(r => ({ key: r.month_key, label: r.month_label })));
      const map = {}; attRows.forEach(r => { map[r.month_key] = r.data; }); setAttData(map);
      // loadData() re-runs after every save (leave, WFH, upload, etc), not just on first
      // load — defaulting to the newest month every single time was yanking whichever
      // month an admin was actually looking at back to the latest one right after they
      // saved something in an older month, making the save look like it hadn't happened.
      // Keep the current selection if it's still valid; only default on first load.
      setAttMonth(prev => (prev && map[prev]) ? prev : attRows[0].month_key);
    }
  }

  async function logout() { await supabase.auth.signOut(); router.push("/login"); }

  if (loading) return <div className="min-h-screen flex items-center justify-center"><p className="text-gray-400 text-sm">Loading...</p></div>;

  const isAdmin = profile?.role === "admin";
  const curAtt = attData[attMonth];
  // Person pickers for Leave / WFH / Work Related must follow the actual attendance sheet,
  // not the Overview/People roster (Overview may be missing people, or spell a name
  // differently) — pulled from every uploaded month, not just the one currently in view, so
  // someone can be logged even if the visible month has no punch row for them yet.
  // "Rajah 2" is a duplicate biometric-device enrollment for the same person, not a second
  // real employee — excluded from the picker so it can't be selected by mistake.
  const ATTENDANCE_NAME_EXCLUDE = new Set(["rajah 2"]);
  const attendanceNames = Array.from(new Set(
    Object.values(attData).flatMap(m => Object.values(m?.weekly || {}).flat().map(r => r.name))
  )).filter(Boolean).filter(n => !ATTENDANCE_NAME_EXCLUDE.has(n.trim().toLowerCase())).sort((a, b) => a.localeCompare(b));

  // Leave never actually comes from the uploaded file — a raw punch export has no leave-type
  // information at all, so this is tracked manually instead, keyed by person + date. Filtered
  // to whichever month is currently selected, matching by year/month numbers (not string
  // prefix, since attMonth like "2026-9" isn't zero-padded the same way a stored date
  // "2026-09-05" is).
  const [attYear, attMon] = (attMonth || "").split("-").map(Number);
  // Kakitangan reports DO carry leave (Annual / Sick, full or half day), so those days are shown
  // read-only alongside the manual entries. A manual entry for the same person + date + type wins
  // (it can carry a remark, and can be edited); names are matched loosely because manual entries
  // were typed with short names ("Rosie") while the report has full names.
  const looseSame = (a, b) => {
    const x = (a || "").trim().toLowerCase(), y = (b || "").trim().toLowerCase();
    return !!x && !!y && (x === y || x.includes(y) || y.includes(x) || x.split(/\s+/)[0] === y.split(/\s+/)[0]);
  };
  const fileLeaves = [];
  Object.values(attData).forEach(m => Object.values(m?.weekly || {}).flat().forEach(r => {
    if (!r.lv) return;
    const [d, mo, y] = String(r.date).split("/").map(Number);
    if (!d) return;
    const iso = `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    if (leaveRecords.some(l => l.date === iso && l.leave_type === r.lv && looseSame(l.person_name, r.name))) return;
    fileLeaves.push({ id: null, fromFile: true, person_name: r.name, date: iso, leave_type: r.lv, duration: r.lvd || "full", remark: "From Kakitangan report" });
  }));
  const allLeaves = [...leaveRecords, ...fileLeaves];
  const monthLeaves = allLeaves.filter(r => {
    const d = new Date(r.date + "T00:00:00");
    return d.getFullYear() === attYear && d.getMonth() + 1 === attMon;
  });
  const leaveByPerson = {};
  monthLeaves.forEach(r => {
    if (!leaveByPerson[r.person_name]) leaveByPerson[r.person_name] = { name: r.person_name, counts: {}, total: 0, details: [] };
    const amount = r.duration === "full" ? 1 : 0.5;
    leaveByPerson[r.person_name].counts[r.leave_type] = (leaveByPerson[r.person_name].counts[r.leave_type] || 0) + amount;
    leaveByPerson[r.person_name].total += amount;
    leaveByPerson[r.person_name].details.push(r);
  });
  const sleFromRecords = Object.values(leaveByPerson).sort((a, b) => b.total - a.total);

  async function saveLeave() {
    if (!leaveForm.person_name.trim() || !leaveForm.date) return;
    const isFullDayOnly = LEAVE_TYPES[leaveForm.leave_type]?.fullDayOnly;
    const payload = {
      person_name: leaveForm.person_name.trim(), date: leaveForm.date,
      leave_type: leaveForm.leave_type, duration: isFullDayOnly ? "full" : leaveForm.duration,
      remark: LEAVE_TYPES[leaveForm.leave_type]?.needsRemark ? leaveForm.remark.trim() : null,
    };
    // Editing an existing entry updates that exact row by id, so changing its date or leave
    // type doesn't collide with (or silently overwrite) some other unrelated entry that
    // happens to share the new person/date/type combo — a plain upsert can't tell "this is
    // the same entry, moved" from "this is a different entry that happens to land on the
    // same day", so it has to go through id once one is being edited.
    const { error } = editingLeaveId
      ? await supabase.from("leave_records").update(payload).eq("id", editingLeaveId)
      : await supabase.from("leave_records").upsert({ ...payload, created_by: user.id }, { onConflict: "person_name,date,leave_type" });
    // Silent failures here (a bad RLS policy, a constraint mismatch) previously looked
    // exactly like a successful save — the modal closed and nothing told you it didn't
    // actually land, which is why the Leave stat could look "stuck".
    if (error) { alert("Couldn't save leave: " + error.message); return; }
    setLeaveForm({ person_name: "", date: "", leave_type: "SL", duration: "full", remark: "" });
    setEditingLeaveId(null);
    setShowLeaveModal(false);
    loadData();
  }
  function editLeave(r) {
    setLeaveForm({ person_name: r.person_name, date: r.date, leave_type: r.leave_type, duration: r.duration, remark: r.remark || "" });
    setEditingLeaveId(r.id);
    setShowLeaveModal(true);
  }
  function closeLeaveModal() {
    setShowLeaveModal(false);
    setEditingLeaveId(null);
    setLeaveForm({ person_name: "", date: "", leave_type: "SL", duration: "full", remark: "" });
  }
  async function deleteLeave(id) {
    if (!confirm("Delete this leave entry?")) return;
    const { error } = await supabase.from("leave_records").delete().eq("id", id);
    if (error) { alert("Couldn't delete: " + error.message); return; }
    loadData();
  }

  // Attendance dates are stored as "D/M/YYYY" strings with no leading zeros (e.g. "2/9/2026"),
  // so plain string sorting is wrong — "10/9/2026" would sort before "2/9/2026". This converts
  // to a real comparable number (YYYYMMDD).
  function dmyToSortKey(dateStr) {
    const [d, m, y] = String(dateStr || "").split("/").map(Number);
    return (y || 0) * 10000 + (m || 0) * 100 + (d || 0);
  }
  // leave_records / day_status_records store dates as ISO ("2026-09-05"); the uploaded
  // punch sheet stores them as "D/M/YYYY" with no leading zeros ("5/9/2026"). Converts the
  // former to the latter so leave/WFH/Work Related dates can be merged into punch-date lists.
  function isoToDMY(iso) {
    const [y, m, d] = String(iso || "").split("-").map(Number);
    return `${d}/${m}/${y}`;
  }

  async function saveDayStatus() {
    if (!dayStatusForm.person_name.trim() || !dayStatusForm.date) return;
    const payload = {
      person_name: dayStatusForm.person_name.trim(), date: dayStatusForm.date,
      status_type: dayStatusForm.status_type, duration: dayStatusForm.duration,
      remark: dayStatusForm.remark.trim() || null,
    };
    const { error } = editingDayStatusId
      ? await supabase.from("day_status_records").update(payload).eq("id", editingDayStatusId)
      : await supabase.from("day_status_records").upsert({ ...payload, created_by: user.id }, { onConflict: "person_name,date,status_type" });
    if (error) { alert("Couldn't save: " + error.message); return; }
    setDayStatusForm({ person_name: "", date: "", status_type: "WFH", duration: "full", remark: "" });
    setEditingDayStatusId(null);
    setShowDayStatusModal(false);
    loadData();
  }
  function editDayStatus(r) {
    setDayStatusForm({ person_name: r.person_name, date: r.date, status_type: r.status_type, duration: r.duration, remark: r.remark || "" });
    setEditingDayStatusId(r.id);
    setShowDayStatusModal(true);
  }
  function closeDayStatusModal() {
    setShowDayStatusModal(false);
    setEditingDayStatusId(null);
    setDayStatusForm({ person_name: "", date: "", status_type: "WFH", duration: "full", remark: "" });
  }
  async function deleteDayStatus(id) {
    if (!confirm("Delete this entry?")) return;
    const { error } = await supabase.from("day_status_records").delete().eq("id", id);
    if (error) { alert("Couldn't delete: " + error.message); return; }
    loadData();
  }

  // Compute overview stats
  const totalMembers = prodData?.members?.length || 0;
  const totalDates = prodData?.dates?.length || 0;
  const totalAttMonths = attIndex.length;
  let totalLate = 0; let totalShort = 0;
  if (curAtt) { totalLate = curAtt.late?.reduce((s, e) => s + e.count, 0) || 0; totalShort = curAtt.short?.reduce((s, e) => s + e.count, 0) || 0; }

  // Team stats for cards
  const teamStats = {};
  if (prodData?.data) {
    Object.values(prodData.data).forEach(dd => {
      Object.entries(dd).forEach(([name, d]) => {
        if (!teamStats[d.team]) teamStats[d.team] = { hours: 0, tasks: 0, members: new Set(), daysLeave: 0 };
        teamStats[d.team].members.add(name);
        if (d.leave) teamStats[d.team].daysLeave++;
        else { teamStats[d.team].hours += d.hours || 0; teamStats[d.team].tasks += d.tasks?.length || 0; }
      });
    });
  }

  // Daily data for selected date
  const dayData = prodData?.data?.[date] || {};
  const allMembers = prodData?.members || [];
  const teams = new Set(); allMembers.forEach(m => teams.add(m.team));

  // Summary stats
  const summaryStats = {};
  if (prodData?.data) Object.values(prodData.data).forEach(dd => Object.entries(dd).forEach(([name, d]) => {
    if (!summaryStats[name]) summaryStats[name] = { team: d.team, totalHours: 0, totalTasks: 0, daysWorked: 0, daysLeave: 0 };
    if (d.leave) summaryStats[name].daysLeave++; else if (d.tasks?.length > 0 || d.hours > 0) { summaryStats[name].totalHours += d.hours; summaryStats[name].totalTasks += d.tasks.length; summaryStats[name].daysWorked++; }
  }));

  const navItems = [
    { id: "overview", icon: "◻", label: "Overview" },
    { id: "productivity", icon: "◈", label: "Productivity" },
    { id: "attendance", icon: "◷", label: "Attendance" },
    { id: "kpi", icon: "◆", label: "Weekly KPI" },
    { id: "assets", icon: "◫", label: "Assets" },
    { id: "traffic", icon: "🌐", label: "Website Traffic" },
    { id: "people", icon: "◐", label: "People" },
    { id: "kpipkg", icon: "🗂", label: "Overall KPI" },
  ];
  const pendingCount = isAdmin ? 0 : 0; // calculated below
  if (isAdmin) navItems.push({ id: "admin", icon: "◎", label: "Admin" });

  return (
    <div className="flex min-h-screen bg-white" style={{ fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" }}>
      {/* SIDEBAR */}
      <div className={`${sideOpen ? "w-56" : "w-16"} bg-gray-950 text-white flex flex-col transition-all duration-200 shrink-0`}>
        <div className="p-4 flex items-center justify-between">
          {sideOpen && <span className="text-sm font-semibold tracking-wide">Dashboard</span>}
          <button onClick={() => setSideOpen(!sideOpen)} className="text-gray-400 hover:text-white text-lg">
            {sideOpen ? "◁" : "▷"}
          </button>
        </div>
        <nav className="flex-1 px-2 space-y-1">
          {navItems.map(item => (
            <button key={item.id} onClick={() => { setPage(item.id); setSelectedTeam(null); }}
              className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm transition-all ${page === item.id ? "bg-white/10 text-white" : "text-gray-400 hover:text-white hover:bg-white/5"}`}>
              <span className="text-base">{item.icon}</span>
              {sideOpen && <span>{item.label}</span>}
            </button>
          ))}
        </nav>
        <div className="p-3 border-t border-white/10">
          <div className={`flex items-center gap-2 ${sideOpen ? "" : "justify-center"}`}>
            <div className="w-7 h-7 rounded-full bg-white/20 flex items-center justify-center text-xs font-medium">
              {profile?.email?.[0]?.toUpperCase()}
            </div>
            {sideOpen && (
              <div className="flex-1 min-w-0">
                <p className="text-xs text-white truncate">{profile?.email}</p>
                <button onClick={logout} className="text-[10px] text-gray-500 hover:text-red-400">Sign out</button>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* MAIN CONTENT */}
      <div className="flex-1 overflow-auto">
        <div className="max-w-6xl mx-auto px-6 py-6">

          {/* ===== OVERVIEW ===== */}
          {page === "overview" && (() => {
            const COMP_COLORS = {"Xcalibur Digital":"#6366f1","Times Media":"#3b82f6","Edunexa AI Sdn Bhd":"#10b981"};
            const COMP_ICONS = {"Xcalibur Digital":"XD","Times Media":"TM","Edunexa AI Sdn Bhd":"EN"};
const COMP_LOGOS = {
  "Xcalibur Digital": () => <svg viewBox="0 0 40 40" width="40" height="40"><rect width="40" height="40" rx="10" fill="#6366f1"/><path d="M10 12L20 28L30 12" stroke="#fff" strokeWidth="3" fill="none" strokeLinecap="round" strokeLinejoin="round"/><path d="M13 28h14" stroke="#fff" strokeWidth="2.5" strokeLinecap="round"/><circle cx="20" cy="10" r="2" fill="#a5b4fc"/></svg>,
  "Times Media": () => <svg viewBox="0 0 40 40" width="40" height="40"><rect width="40" height="40" rx="10" fill="#3b82f6"/><rect x="9" y="10" width="22" height="3" rx="1.5" fill="#fff"/><rect x="9" y="16" width="22" height="2" rx="1" fill="#93c5fd" opacity="0.7"/><rect x="9" y="20" width="22" height="2" rx="1" fill="#93c5fd" opacity="0.7"/><rect x="9" y="24" width="14" height="2" rx="1" fill="#93c5fd" opacity="0.7"/><rect x="9" y="28" width="22" height="2" rx="1" fill="#93c5fd" opacity="0.5"/></svg>,
  "Edunexa AI Sdn Bhd": () => <svg viewBox="0 0 40 40" width="40" height="40"><rect width="40" height="40" rx="10" fill="#10b981"/><path d="M12 26l8-14 8 14" stroke="#fff" strokeWidth="2.5" fill="none" strokeLinecap="round" strokeLinejoin="round"/><circle cx="20" cy="15" r="3" fill="#fff" opacity="0.3"/><path d="M16 22h8" stroke="#fff" strokeWidth="2" strokeLinecap="round"/><circle cx="20" cy="10" r="1.5" fill="#6ee7b7"/></svg>,
};
            const DEPT_ICONS_MAP = {"Design":"🎨","Video":"🎬","Content":"✍️","Social Media":"📱","Sales":"💼","Operations":"⚙️","Account Manager":"🤝","SEO and Website":"🔍","Knowledge Base and Product":"📚"};
            const companies = [...new Set(employees.map(e => e.company))];
            const deptsByCompany = {};
            employees.forEach(e => {
              if (!deptsByCompany[e.company]) deptsByCompany[e.company] = {};
              if (!deptsByCompany[e.company][e.department]) deptsByCompany[e.company][e.department] = [];
              deptsByCompany[e.company][e.department].push(e);
            });

            async function saveEmployee() {
              if (!empForm.name || !empForm.company || !empForm.department) return;
              const payload = { name: empForm.name, company: empForm.company, department: empForm.department, date_joined: empForm.date_joined || null, folder_url: empForm.folder_url || null };
              if (empModal === "add") {
                await supabase.from("employees").insert(payload);
              } else {
                await supabase.from("employees").update(payload).eq("id", empModal);
              }
              setEmpModal(null); setEmpForm({ name: "", company: "", department: "", date_joined: "", folder_url: "" });
              const { data } = await supabase.from("employees").select("*").order("name");
              if (data) setEmployees(data);
            }

            async function deleteEmployee(id) {
              if (!confirm("Remove this employee?")) return;
              await supabase.from("employees").delete().eq("id", id);
              const { data } = await supabase.from("employees").select("*").order("name");
              if (data) setEmployees(data);
            }

            function normalizeEmpName(name) { return String(name || "").trim().replace(/\s+/g, " ").toLowerCase(); }

            return (
              <>
                <div className="flex items-center justify-between mb-6">
                  <h1 className="text-xl font-semibold">Overview</h1>
                  {isAdmin && (
                    <div className="flex gap-2">
                      <button onClick={() => { setEmpModal("add"); setEmpForm({ name: "", company: companies[0] || "", department: "", date_joined: "", folder_url: "" }); }}
                        className="px-3 py-1.5 bg-gray-900 text-white text-xs font-medium rounded-lg hover:bg-gray-800">+ Add</button>
                      <button onClick={() => setEmpModal("edit-pick")}
                        className="px-3 py-1.5 bg-white text-gray-600 text-xs font-medium rounded-lg border border-gray-200 hover:bg-gray-50">Edit</button>
                      <button onClick={() => setEmpModal("remove-pick")}
                        className="px-3 py-1.5 bg-white text-red-500 text-xs font-medium rounded-lg border border-red-200 hover:bg-red-50">Remove</button>
                    </div>
                  )}
                </div>
                {isAdmin && <PendingBanner onGoToAdmin={() => setPage("admin")} />}

                {/* Breadcrumb */}
                {(selCompany || selDept) && (
                  <div className="flex items-center gap-2 text-sm mb-5">
                    <button onClick={() => { setSelCompany(null); setSelDept(null); }} className="text-gray-400 hover:text-gray-600">All Companies</button>
                    {selCompany && <><span className="text-gray-300">/</span><button onClick={() => setSelDept(null)} className={selDept ? "text-gray-400 hover:text-gray-600" : "text-gray-900 font-medium"}>{selCompany}</button></>}
                    {selDept && <><span className="text-gray-300">/</span><span className="text-gray-900 font-medium">{selDept}</span></>}
                  </div>
                )}

                {/* Level 1: Company cards */}
                {!selCompany && (
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
                    {companies.map(company => {
                      const depts = Object.keys(deptsByCompany[company] || {});
                      const count = employees.filter(e => e.company === company).length;
                      return (
                        <div key={company} onClick={() => setSelCompany(company)}
                          className="group rounded-2xl overflow-hidden border border-gray-100 cursor-pointer hover:shadow-lg hover:-translate-y-1 transition-all bg-white">
                          <div className="h-2" style={{ background: COMP_COLORS[company] || "#888" }} />
                          <div className="p-6">
                            <div className="flex items-center gap-4 mb-4">
                              <div className="group-hover:scale-110 transition-transform">
                                {COMP_LOGOS[company] ? COMP_LOGOS[company]() : <div className="w-14 h-14 rounded-2xl flex items-center justify-center text-2xl" style={{ background: (COMP_COLORS[company] || "#888") + "15" }}>🏢</div>}
                              </div>
                              <div>
                                <p className="text-base font-bold">{company}</p>
                                <p className="text-xs text-gray-400">{count} employees, {depts.length} departments</p>
                              </div>
                            </div>
                            <div className="flex flex-wrap gap-1.5 pt-3 border-t border-gray-100">
                              {depts.map(d => (
                                <span key={d} className="text-[11px] px-2 py-1 bg-gray-50 text-gray-500 rounded-lg">{d}</span>
                              ))}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}

                {/* Level 2: Department cards */}
                {selCompany && !selDept && (
                  <>
                    <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                      {Object.entries(deptsByCompany[selCompany] || {}).map(([dept, members]) => (
                        <div key={dept} onClick={() => setSelDept(dept)}
                          className="rounded-xl border border-gray-100 p-5 cursor-pointer hover:shadow-sm hover:border-gray-200 transition-all bg-white">
                          <div className="flex items-center gap-3 mb-3">
                            <div className="w-10 h-10 rounded-xl flex items-center justify-center text-lg" style={{ background: (COMP_COLORS[selCompany] || "#888") + "15" }}>
                              {DEPT_ICONS_MAP[dept] || "📋"}
                            </div>
                            <div>
                              <p className="text-sm font-bold">{dept}</p>
                              <p className="text-xs text-gray-400">{members.length} member{members.length !== 1 ? "s" : ""}</p>
                            </div>
                          </div>
                          <div className="flex -space-x-2 pt-2">
                            {members.slice(0, 6).map((m, i) => (
                              <div key={i} className="w-7 h-7 rounded-full flex items-center justify-center text-[9px] font-bold text-white border-2 border-white" style={{ background: COMP_COLORS[selCompany] || "#888" }}>{m.name[0]}</div>
                            ))}
                            {members.length > 6 && <div className="w-7 h-7 rounded-full flex items-center justify-center text-[9px] font-bold bg-gray-100 text-gray-500 border-2 border-white">+{members.length - 6}</div>}
                          </div>
                        </div>
                      ))}
                    </div>
                  </>
                )}

                {/* Level 3: Employee list */}
                {selCompany && selDept && (
                  <>
                    {isAdmin && (
                      <button onClick={() => { setEmpModal("add"); setEmpForm({ name: "", company: selCompany, department: selDept, date_joined: "", folder_url: "" }); }}
                        className="mb-4 px-4 py-2 bg-gray-900 text-white text-sm font-medium rounded-lg hover:bg-gray-800">
                        + Add employee
                      </button>
                    )}
                    <div className="space-y-2">
                      {(deptsByCompany[selCompany]?.[selDept] || []).map(emp => (
                        <div key={emp.id} className="flex items-center justify-between px-4 py-3 bg-white rounded-xl border border-gray-100 hover:border-gray-200 transition-all">
                          <div className="flex items-center gap-3">
                            <div className="w-10 h-10 rounded-full flex items-center justify-center text-sm font-bold text-white" style={{ background: COMP_COLORS[selCompany] || "#888" }}>{emp.name[0]}</div>
                            <div>
                              <p className="text-sm font-semibold">{emp.name}</p>
                              <p className="text-xs text-gray-400">{emp.department}{emp.date_joined ? ` · Joined ${emp.date_joined}` : ""}</p>
                            </div>
                          </div>
                          <div className="flex items-center gap-3">
                            {emp.folder_url && (
                              <a href={emp.folder_url} target="_blank" rel="noopener noreferrer" title="Open employee folder" className="text-xs text-gray-400 hover:text-gray-700">📁 Folder</a>
                            )}
                            {isAdmin && (
                              <div className="flex items-center gap-2">
                                <button onClick={() => { setEmpModal(emp.id); setEmpForm({ name: emp.name, company: emp.company, department: emp.department, date_joined: emp.date_joined || "", folder_url: emp.folder_url || "" }); }}
                                  className="text-xs text-blue-500 hover:text-blue-700">Edit</button>
                                <button onClick={() => deleteEmployee(emp.id)}
                                  className="text-xs text-red-400 hover:text-red-600">Remove</button>
                              </div>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  </>
                )}

                {employees.length === 0 && (
                  <div className="text-center py-16 text-gray-300">
                    <p className="text-4xl mb-3">👥</p>
                    <p className="text-gray-400">No employees added yet</p>
                  </div>
                )}

                {/* Add/Edit/Remove Modal */}
                {empModal && (
                  <div onClick={() => setEmpModal(null)} className="fixed inset-0 bg-black/30 z-50 flex items-center justify-center">
                    <div onClick={e => e.stopPropagation()} className="bg-white rounded-2xl p-6 w-[460px] max-w-[92%] max-h-[80vh] overflow-y-auto shadow-xl">

                      {/* ADD form */}
                      {empModal === "add" && (
                        <>
                          <h3 className="text-base font-semibold mb-4">Add employee</h3>
                          <div className="space-y-3">
                            <input value={empForm.name} onChange={e => setEmpForm({ ...empForm, name: e.target.value })} placeholder="Full name" autoFocus
                              className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm" />
                            <select value={empForm.company} onChange={e => setEmpForm({ ...empForm, company: e.target.value })}
                              className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm">
                              <option value="">Select company</option>
                              {companies.map(c => <option key={c} value={c}>{c}</option>)}
                              <option value="__new">+ New company</option>
                            </select>
                            {empForm.company === "__new" && (
                              <input onChange={e => setEmpForm({ ...empForm, company: e.target.value })} placeholder="New company name"
                                className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm" />
                            )}
                            <input value={empForm.department} onChange={e => setEmpForm({ ...empForm, department: e.target.value })} placeholder="Department"
                              list="dept-list" className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm" />
                            <datalist id="dept-list">
                              {[...new Set(employees.map(e => e.department))].map(d => <option key={d} value={d} />)}
                            </datalist>
                            <label className="flex flex-col gap-1">
                              <span className="text-[11px] text-gray-400">Date joined</span>
                              <input type="date" value={empForm.date_joined} onChange={e => setEmpForm({ ...empForm, date_joined: e.target.value })}
                                className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm" />
                            </label>
                            <input value={empForm.folder_url} onChange={e => setEmpForm({ ...empForm, folder_url: e.target.value })} placeholder="Folder link (URL)"
                              className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm" />
                          </div>
                          <div className="flex gap-2 mt-4">
                            <button onClick={saveEmployee} className="flex-1 py-2 bg-gray-900 text-white text-sm font-medium rounded-lg">Add</button>
                            <button onClick={() => setEmpModal(null)} className="px-4 py-2 text-sm text-gray-500 border border-gray-200 rounded-lg">Cancel</button>
                          </div>
                        </>
                      )}

                      {/* EDIT: pick employee first */}
                      {empModal === "edit-pick" && (
                        <>
                          <h3 className="text-base font-semibold mb-4">Select employee to edit</h3>
                          <input id="emp-search" placeholder="Search by name..." onChange={e => document.querySelectorAll("[data-emp-row]").forEach(el => { el.style.display = el.dataset.empRow.toLowerCase().includes(e.target.value.toLowerCase()) ? "" : "none"; })}
                            className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm mb-3" />
                          <div className="space-y-1 max-h-[50vh] overflow-y-auto">
                            {employees.map(emp => (
                              <div key={emp.id} data-emp-row={emp.name}
                                onClick={() => { setEmpModal(emp.id); setEmpForm({ name: emp.name, company: emp.company, department: emp.department, date_joined: emp.date_joined || "", folder_url: emp.folder_url || "" }); }}
                                className="flex items-center gap-3 px-3 py-2 rounded-lg cursor-pointer hover:bg-gray-50 text-sm">
                                <div className="w-7 h-7 rounded-full flex items-center justify-center text-[10px] font-bold text-white" style={{ background: COMP_COLORS[emp.company] || "#888" }}>{emp.name[0]}</div>
                                <div className="flex-1 min-w-0">
                                  <p className="font-medium truncate">{emp.name}</p>
                                  <p className="text-[11px] text-gray-400">{emp.company} / {emp.department}</p>
                                </div>
                              </div>
                            ))}
                          </div>
                        </>
                      )}

                      {/* EDIT form (after picking) */}
                      {empModal && empModal !== "add" && empModal !== "edit-pick" && empModal !== "remove-pick" && (
                        <>
                          <h3 className="text-base font-semibold mb-4">Edit employee</h3>
                          <div className="space-y-3">
                            <input value={empForm.name} onChange={e => setEmpForm({ ...empForm, name: e.target.value })} placeholder="Full name"
                              className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm" />
                            <select value={empForm.company} onChange={e => setEmpForm({ ...empForm, company: e.target.value })}
                              className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm">
                              {companies.map(c => <option key={c} value={c}>{c}</option>)}
                            </select>
                            <input value={empForm.department} onChange={e => setEmpForm({ ...empForm, department: e.target.value })} placeholder="Department"
                              list="dept-list2" className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm" />
                            <datalist id="dept-list2">
                              {[...new Set(employees.map(e => e.department))].map(d => <option key={d} value={d} />)}
                            </datalist>
                            <label className="flex flex-col gap-1">
                              <span className="text-[11px] text-gray-400">Date joined</span>
                              <input type="date" value={empForm.date_joined} onChange={e => setEmpForm({ ...empForm, date_joined: e.target.value })}
                                className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm" />
                            </label>
                            <input value={empForm.folder_url} onChange={e => setEmpForm({ ...empForm, folder_url: e.target.value })} placeholder="Folder link (URL)"
                              className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm" />
                          </div>
                          <div className="flex gap-2 mt-4">
                            <button onClick={saveEmployee} className="flex-1 py-2 bg-gray-900 text-white text-sm font-medium rounded-lg">Save</button>
                            <button onClick={() => setEmpModal(null)} className="px-4 py-2 text-sm text-gray-500 border border-gray-200 rounded-lg">Cancel</button>
                          </div>
                        </>
                      )}

                      {/* REMOVE: pick employee */}
                      {empModal === "remove-pick" && (
                        <>
                          <h3 className="text-base font-semibold mb-4">Select employee to remove</h3>
                          <input placeholder="Search by name..." onChange={e => document.querySelectorAll("[data-rem-row]").forEach(el => { el.style.display = el.dataset.remRow.toLowerCase().includes(e.target.value.toLowerCase()) ? "" : "none"; })}
                            className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm mb-3" />
                          <div className="space-y-1 max-h-[50vh] overflow-y-auto">
                            {employees.map(emp => (
                              <div key={emp.id} data-rem-row={emp.name}
                                className="flex items-center justify-between px-3 py-2 rounded-lg hover:bg-red-50 text-sm">
                                <div className="flex items-center gap-3">
                                  <div className="w-7 h-7 rounded-full flex items-center justify-center text-[10px] font-bold text-white" style={{ background: COMP_COLORS[emp.company] || "#888" }}>{emp.name[0]}</div>
                                  <div>
                                    <p className="font-medium">{emp.name}</p>
                                    <p className="text-[11px] text-gray-400">{emp.company} / {emp.department}</p>
                                  </div>
                                </div>
                                <button onClick={() => deleteEmployee(emp.id)} className="text-xs text-red-500 hover:text-red-700 font-medium px-2 py-1 rounded hover:bg-red-100">Remove</button>
                              </div>
                            ))}
                          </div>
                        </>
                      )}
                    </div>
                  </div>
                )}
              </>
            );
          })()}

          {/* ===== PRODUCTIVITY (live, synced from Google Sheets) ===== */}
          {page === "productivity" && (() => {
            const dayData = prodData?.data?.[date] || {};
            const allMems = prodData?.members || [];
            const teamsSet = new Set(); allMems.forEach(m => teamsSet.add(m.team));

            return (
              <>
                <h1 className="text-xl font-semibold mb-1">Productivity</h1>
                <p className="text-sm text-gray-400 mb-5">Daily tasks, live from Google Sheet</p>

                <ProductivityMonthlySummary />

                {prodData ? (
                  <>
                    {/* Team cards */}
                    <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-3 mb-6">
                      {TEAMS.map(team => {
                        const members = allMems.filter(m => m.team === team);
                        // CSE/Content/Video/Design can also be opened to their live tracker even on a
                        // day with no historical form entries — those track "now," not a picked date.
                        const hasLiveTracker = ["CSE", "Content", "Video", "Design", "Social", "HR", "Finance", "Knowledge"].includes(team);
                        const isClickable = members.length > 0 || hasLiveTracker;
                        const isSelected = selectedProdTeam === team;
                        return (
                          <div key={team} onClick={() => isClickable && setSelectedProdTeam(isSelected ? null : team)}
                            className={`rounded-xl overflow-hidden border transition-all ${isClickable ? "cursor-pointer hover:shadow-sm" : "opacity-60"} ${isSelected ? "border-gray-300 shadow-sm ring-2 ring-gray-200" : "border-gray-100"}`} style={{ background: "#fff" }}>
                            <div className={`h-1 bg-gradient-to-r ${TEAM_GRADIENTS[team] || "from-gray-400 to-gray-500"}`} />
                            <div className="p-3.5">
                              <div className="flex items-center gap-2.5 mb-2">
                                <div className={`w-9 h-9 rounded-lg bg-gradient-to-br ${TEAM_GRADIENTS[team] || "from-gray-400 to-gray-500"} flex items-center justify-center text-base`}>{TEAM_ICONS[team] || "📋"}</div>
                                <div>
                                  <p className="text-sm font-bold">{team}</p>
                                  <p className="text-[11px] text-gray-400">
                                    {members.length ? `${members.length} members` : hasLiveTracker ? "Live tracker" : "No submissions yet"}
                                  </p>
                                </div>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>

                    {/* Member details for selected team */}
                    {selectedProdTeam && (
                      <div ref={prodDetailRef}>
                        <div className="flex items-center gap-2 mb-4">
                          <div className={`w-7 h-7 rounded-lg bg-gradient-to-br ${TEAM_GRADIENTS[selectedProdTeam] || "from-gray-400 to-gray-500"} flex items-center justify-center text-sm`}>{TEAM_ICONS[selectedProdTeam] || "📋"}</div>
                          <span className="text-sm font-semibold">{selectedProdTeam} Team</span>
                          <button onClick={() => setSelectedProdTeam(null)} className="ml-2 text-xs text-gray-400 hover:text-gray-600">Close</button>
                        </div>
                        {selectedProdTeam === "CSE" ? (
                          <CSETimesheetView />
                        ) : selectedProdTeam === "Knowledge" ? (
                          <KnowledgeTimesheetView />
                        ) : selectedProdTeam === "Content" || selectedProdTeam === "Video" || selectedProdTeam === "Design" || selectedProdTeam === "Social" ? (
                          <ContentVideoTrackerView team={selectedProdTeam} />
                        ) : selectedProdTeam === "HR" || selectedProdTeam === "Finance" ? (
                          <ContentVideoTrackerView team={selectedProdTeam} endpoint="/api/live-hr" />
                        ) : (
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                          {allMems.filter(m => m.team === selectedProdTeam).map(({ name }) => {
                            const data = dayData[name];
                            return (
                              <div key={name} className="bg-white rounded-xl p-5 border border-gray-100">
                                <div className="flex justify-between items-center mb-3">
                                  <div className="flex items-center gap-3">
                                    <div className="w-10 h-10 rounded-full flex items-center justify-center text-sm font-bold text-white" style={{ background: TEAM_COLORS[selectedProdTeam] || "#888" }}>{name[0]}</div>
                                    <p className="text-base font-semibold">{name}</p>
                                  </div>
                                  {data?.leave ? <span className="text-xs text-amber-600 font-medium px-2 py-1 bg-amber-50 rounded-lg">{data.leave}</span>
                                    : data?.hours > 0 ? <span className="text-2xl font-bold text-blue-500">{data.hours.toFixed(1)}h</span> : null}
                                </div>
                                {data?.tasks?.length > 0 ? (
                                  <table className="w-full text-sm">
                                    <thead>
                                      <tr className="text-left text-gray-400 border-b border-gray-100">
                                        <th className="py-1.5 text-[11px] uppercase tracking-wide">Task Name</th>
                                        <th className="py-1.5 text-[11px] uppercase tracking-wide">Description</th>
                                        <th className="py-1.5 text-right text-[11px] uppercase tracking-wide">Hours</th>
                                      </tr>
                                    </thead>
                                    <tbody>
                                      {data.tasks.map((t, i) => (
                                        <tr key={i} className="border-b border-gray-50 last:border-0">
                                          <td className="py-2 pr-2 font-medium text-gray-700">{t.project}</td>
                                          <td className="py-2 pr-2 text-gray-400">{t.desc}</td>
                                          <td className="py-2 text-right font-medium text-blue-500">{t.hrs > 0 ? t.hrs + "h" : ""}</td>
                                        </tr>
                                      ))}
                                    </tbody>
                                    <tfoot>
                                      <tr className="font-semibold border-t border-gray-200">
                                        <td className="py-2" colSpan={2}>Total</td>
                                        <td className="py-2 text-right text-blue-600">{data.hours.toFixed(1)}h</td>
                                      </tr>
                                    </tfoot>
                                  </table>
                                ) : !data?.leave && <p className="text-sm text-gray-300 italic">No tasks logged</p>}
                              </div>
                            );
                          })}
                        </div>
                        )}
                      </div>
                    )}
                  </>
                ) : <EmptyState icon="📊" text="No form submissions yet. Data syncs live from Google Sheet." />}
              </>
            );
          })()}

          {/* ===== ATTENDANCE ===== */}
          {page === "attendance" && (
            <>
              <h1 className="text-xl font-semibold mb-1">Attendance</h1>
              <p className="text-sm text-gray-400 mb-5">Clock-in analysis and leave tracking</p>

              {attIndex.length > 0 ? (
                <>
                  <div className="flex gap-3 items-end flex-wrap mb-5">
                    {isAdmin && <SmallUpload type="att" onRecorded={loadData} userId={user.id} />}
                    {curAtt && (() => {
                      const dmy = d => { const [dd, mm, yy] = String(d).split("/").map(Number); return (yy || 0) * 10000 + (mm || 0) * 100 + (dd || 0); };
                      const rowsAll = Object.values(curAtt.weekly || {}).flat().slice().sort((a, b) => dmy(a.date) - dmy(b.date) || String(a.name).localeCompare(String(b.name)));
                      const lvOf = r => {
                        if (r.lv) return r.lv + (r.lvd === "full" ? " (Full)" : r.lvd === "half_am" ? " (AM)" : r.lvd === "half_pm" ? " (PM)" : "");
                        const [dd, mm, yy] = String(r.date).split("/").map(Number);
                        const iso = `${yy}-${String(mm).padStart(2, "0")}-${String(dd).padStart(2, "0")}`;
                        const m = allLeaves.find(l => l.date === iso && looseSame(l.person_name, r.name));
                        return m ? m.leave_type + (m.duration === "full" ? " (Full)" : m.duration === "half_am" ? " (AM)" : " (PM)") : "";
                      };
                      return (
                        <>
                        <ExportMenu
                          filename={`attendance-${attMonth}`}
                          header={["Date", "Name", "Department", "Status", "Clock In", "Clock Out", "Hours (net of 1h break)", "Leave", "Shift / Location", "Note"]}
                          rows={rowsAll.map(r => [r.date, r.name, r.dp || "", r.st === "absent" ? "Absent" : r.st === "leave" ? "On leave" : r.st === "other" ? (r.rm || "Other") : "Present", r.ci || "", r.co || "", r.hrs || "", lvOf(r), r.sh || "", r.fl || r.rm || ""])}
                        />
                        {Object.keys(curAtt.kk || {}).length > 0 && (
                          <ExportMenu
                            filename={`attendance-summary-${attMonth}`}
                            header={["Name", "Department", "From", "To", "Shift", "Scheduled Days", "Shift Duration (h)", "Actual Worked Days", "Standard Hours", "OT Hours", "Total Worked Hours"]}
                            rows={Object.values(curAtt.kk).sort((a, b) => a.name.localeCompare(b.name)).map(v => [v.name, v.dept, v.from, v.to, v.shifts, v.sched, v.dur, v.actual, v.std, v.ot, v.total])}
                          />
                        )}
                        </>
                      );
                    })()}
                    <div className="flex flex-col gap-1">
                      <label className="text-[10px] text-gray-400 uppercase tracking-wide">Month</label>
                      <select value={attMonth} onChange={e => setAttMonth(e.target.value)} className="px-3 py-1.5 border border-gray-200 rounded-lg text-sm bg-white">
                        {attIndex.map(a => <option key={a.key} value={a.key}>{a.label}</option>)}
                      </select>
                    </div>
                    {isAdmin && (
                      <>
                        <button onClick={() => { setEditingLeaveId(null); setLeaveForm({ person_name: "", date: "", leave_type: "SL", duration: "full", remark: "" }); setShowLeaveModal(true); }} className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white text-sm font-medium rounded-lg">+ Update Leave</button>
                        <button onClick={() => { setEditingDayStatusId(null); setDayStatusForm({ person_name: "", date: "", status_type: "WFH", duration: "full", remark: "" }); setShowDayStatusModal(true); }} className="px-3 py-1.5 bg-cyan-600 hover:bg-cyan-700 text-white text-sm font-medium rounded-lg">+ Update WFH / Work</button>
                      </>
                    )}
                  </div>
                  {curAtt && (
                    <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mb-6">
                      {[
                        { label: "Late clock-ins", value: curAtt.late?.length || 0, sub: "After 9:45 AM", key: "late", color: "#ef4444", bg: "bg-red-50 border-red-100" },
                        { label: "Short hours", value: curAtt.short?.length || 0, sub: "Below 7.5 hrs", key: "short", color: "#f59e0b", bg: "bg-amber-50 border-amber-100" },
                        { label: "Leave", value: sleFromRecords.length || 0, sub: "SL / EL / UL / RL / AL / BL", key: "sle", color: "#6366f1", bg: "bg-indigo-50 border-indigo-100" },
                        { label: "Weekly view", value: Object.keys(curAtt.weekly || {}).length || "--", sub: "Weeks recorded", key: "weekly", color: "#3b82f6", bg: "bg-blue-50 border-blue-100" },
                      ].map(m => (
                        <div key={m.key} onClick={() => setModal(m.key)}
                          className={`rounded-xl p-4 cursor-pointer border transition-all hover:shadow-sm ${m.bg}`}>
                          <p className="text-[11px] font-semibold uppercase tracking-wide mb-2" style={{ color: m.color }}>{m.label}</p>
                          <p className="text-3xl font-semibold" style={{ color: m.color }}>{m.value}</p>
                          <p className="text-xs text-gray-400 mt-1">{m.sub}</p>
                        </div>
                      ))}
                    </div>
                  )}
                </>
              ) : isAdmin ? <InlineUpload type="att" onRecorded={loadData} userId={user.id} /> : <EmptyState icon="📅" text="No data yet" />}

              {showLeaveModal && (
                <div onClick={closeLeaveModal} className="fixed inset-0 bg-black/30 z-50 flex items-center justify-center">
                  <div onClick={e => e.stopPropagation()} className="bg-white rounded-2xl p-6 w-[400px] max-w-[95%] shadow-xl">
                    <h3 className="text-base font-semibold mb-4">{editingLeaveId ? "Edit Leave" : "Update Leave"}</h3>
                    <div className="space-y-3">
                      <label className="flex flex-col gap-1">
                        <span className="text-xs text-gray-500">Person's name</span>
                        <select value={leaveForm.person_name} onChange={e => setLeaveForm({ ...leaveForm, person_name: e.target.value })}
                          className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm bg-white">
                          <option value="">Select a person...</option>
                          {attendanceNames.map(name => (
                            <option key={name} value={name}>{name}</option>
                          ))}
                        </select>
                      </label>
                      <label className="flex flex-col gap-1">
                        <span className="text-xs text-gray-500">Date</span>
                        <input type="date" value={leaveForm.date} onChange={e => setLeaveForm({ ...leaveForm, date: e.target.value })}
                          className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm" />
                      </label>
                      <label className="flex flex-col gap-1">
                        <span className="text-xs text-gray-500">Type</span>
                        <select value={leaveForm.leave_type} onChange={e => setLeaveForm({ ...leaveForm, leave_type: e.target.value, duration: LEAVE_TYPES[e.target.value]?.fullDayOnly ? "full" : leaveForm.duration })}
                          className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm bg-white">
                          {Object.entries(LEAVE_TYPES).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
                        </select>
                      </label>
                      {!LEAVE_TYPES[leaveForm.leave_type]?.fullDayOnly && (
                        <label className="flex flex-col gap-1">
                          <span className="text-xs text-gray-500">Duration</span>
                          <select value={leaveForm.duration} onChange={e => setLeaveForm({ ...leaveForm, duration: e.target.value })}
                            className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm bg-white">
                            <option value="full">Full Day</option>
                            <option value="half_am">Half Day - AM</option>
                            <option value="half_pm">Half Day - PM</option>
                          </select>
                        </label>
                      )}
                      {LEAVE_TYPES[leaveForm.leave_type]?.needsRemark && (
                        <label className="flex flex-col gap-1">
                          <span className="text-xs text-gray-500">Remark</span>
                          <input value={leaveForm.remark} onChange={e => setLeaveForm({ ...leaveForm, remark: e.target.value })} placeholder="Reason / notes"
                            className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm" />
                        </label>
                      )}
                    </div>
                    <div className="flex gap-2 mt-4">
                      <button onClick={saveLeave} className="flex-1 py-2 bg-gray-900 text-white text-sm font-medium rounded-lg">{editingLeaveId ? "Save changes" : "Save"}</button>
                      <button onClick={closeLeaveModal} className="px-4 py-2 text-sm text-gray-500 border border-gray-200 rounded-lg">Cancel</button>
                      {editingLeaveId && (
                        <button onClick={async () => {
                          if (!confirm("Delete this leave entry?")) return;
                          const { error } = await supabase.from("leave_records").delete().eq("id", editingLeaveId);
                          if (error) { alert("Couldn't delete: " + error.message); return; }
                          closeLeaveModal();
                          loadData();
                        }} className="px-4 py-2 text-sm text-red-500 border border-red-200 rounded-lg hover:bg-red-50">Delete</button>
                      )}
                    </div>
                  </div>
                </div>
              )}

              {showDayStatusModal && (
                <div onClick={closeDayStatusModal} className="fixed inset-0 bg-black/30 z-50 flex items-center justify-center">
                  <div onClick={e => e.stopPropagation()} className="bg-white rounded-2xl p-6 w-[400px] max-w-[95%] shadow-xl">
                    <h3 className="text-base font-semibold mb-4">{editingDayStatusId ? "Edit WFH / Work Related" : "Update WFH / Work Related"}</h3>
                    <div className="space-y-3">
                      <label className="flex flex-col gap-1">
                        <span className="text-xs text-gray-500">Person's name</span>
                        <select value={dayStatusForm.person_name} onChange={e => setDayStatusForm({ ...dayStatusForm, person_name: e.target.value })}
                          className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm bg-white">
                          <option value="">Select a person...</option>
                          {attendanceNames.map(name => (
                            <option key={name} value={name}>{name}</option>
                          ))}
                        </select>
                      </label>
                      <label className="flex flex-col gap-1">
                        <span className="text-xs text-gray-500">Date</span>
                        <input type="date" value={dayStatusForm.date} onChange={e => setDayStatusForm({ ...dayStatusForm, date: e.target.value })}
                          className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm" />
                      </label>
                      <label className="flex flex-col gap-1">
                        <span className="text-xs text-gray-500">Type</span>
                        <select value={dayStatusForm.status_type} onChange={e => setDayStatusForm({ ...dayStatusForm, status_type: e.target.value })}
                          className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm bg-white">
                          <option value="WFH">Work From Home (WFH)</option>
                          <option value="WORK_RELATED">Work Related (shoot / off-site)</option>
                        </select>
                      </label>
                      <label className="flex flex-col gap-1">
                        <span className="text-xs text-gray-500">Duration</span>
                        {/* Work Related used to force AM/PM only, with no Full Day option at
                            all — a full-day shoot or off-site day (a very normal case) had no
                            way to be recorded correctly, so people were stuck picking a half
                            that didn't match what actually happened. */}
                        <select value={dayStatusForm.duration} onChange={e => setDayStatusForm({ ...dayStatusForm, duration: e.target.value })}
                          className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm bg-white">
                          <option value="full">Full Day</option>
                          <option value="half_am">AM</option>
                          <option value="half_pm">PM</option>
                        </select>
                      </label>
                      <label className="flex flex-col gap-1">
                        <span className="text-xs text-gray-500">Remark (optional)</span>
                        <input value={dayStatusForm.remark} onChange={e => setDayStatusForm({ ...dayStatusForm, remark: e.target.value })} placeholder="e.g. SchoolAdvisor shoot"
                          className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm" />
                      </label>
                    </div>
                    <div className="flex gap-2 mt-4">
                      <button onClick={saveDayStatus} className="flex-1 py-2 bg-gray-900 text-white text-sm font-medium rounded-lg">{editingDayStatusId ? "Save changes" : "Save"}</button>
                      <button onClick={closeDayStatusModal} className="px-4 py-2 text-sm text-gray-500 border border-gray-200 rounded-lg">Cancel</button>
                      {editingDayStatusId && (
                        <button onClick={async () => {
                          if (!confirm("Delete this entry?")) return;
                          const { error } = await supabase.from("day_status_records").delete().eq("id", editingDayStatusId);
                          if (error) { alert("Couldn't delete: " + error.message); return; }
                          closeDayStatusModal();
                          loadData();
                        }} className="px-4 py-2 text-sm text-red-500 border border-red-200 rounded-lg hover:bg-red-50">Delete</button>
                      )}
                    </div>
                  </div>
                </div>
              )}
            </>
          )}

          {/* ===== WEEKLY KPI ===== */}
          {page === "kpi" && (() => {
            const rawEntries = kpiData?.entries || [];
            // Normalize months at display time
            const entries = rawEntries.map(e => ({ ...e, month: normMonth(e.month) }));
            const monthsSet = new Set();
            const weeksPerMonth = {};
            entries.forEach(e => {
              if (e.month) { monthsSet.add(e.month); if (!weeksPerMonth[e.month]) weeksPerMonth[e.month] = new Set(); }
              if (e.month && e.week) weeksPerMonth[e.month].add(e.week);
            });
            // Months here are already normalized to 3-letter form ("Jan".."Dec") by normMonth
            // above — this list has to match that exact form, or indexOf() never finds a hit
            // and the whole sort silently becomes a no-op (the real bug: dropdown order was
            // just Set-insertion/data-arrival order). Verified against normMonth's own map.
            const MONTH_SORT_ORDER = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
            const months = Array.from(monthsSet).sort((a, b) => MONTH_SORT_ORDER.indexOf(a) - MONTH_SORT_ORDER.indexOf(b));
            const curMonth = kpiPeriod.split("|")[0] || months[months.length - 1] || "";
            const weeksForMonth = Array.from(weeksPerMonth[curMonth] || []).sort((a,b) => parseInt(a) - parseInt(b));
            const curWeek = kpiPeriod.split("|")[1] || weeksForMonth[weeksForMonth.length - 1] || "";

            // Monthly view: one aggregated "entry" per person for the whole month — averages
            // their weekly % and merges every week's tasks (each labeled "W<n>: ...") into one
            // list, so it can reuse the exact same team-card / member-card / report-table
            // rendering that the weekly view uses, with no separate UI needed.
            function buildMonthlyEntries() {
              const monthEntries = entries.filter(e => e.month === curMonth);
              const byPerson = {};
              monthEntries.forEach(e => {
                const key = `${e.team}|${e.employee}`;
                if (!byPerson[key]) byPerson[key] = { team: e.team, employee: e.employee, tasks: [], pcts: [] };
                if (e.kpiPct !== null && e.kpiPct !== undefined && !isNaN(e.kpiPct)) byPerson[key].pcts.push(e.kpiPct);
                (e.tasks && e.tasks.length > 0 ? e.tasks : [{ task: e.target, completed: e.completed, weightage: "", weightageScore: "", status: e.status, links: e.links, notes: e.notes }])
                  .forEach(t => byPerson[key].tasks.push({ ...t, task: `W${e.week}: ${t.task || ""}` }));
              });
              return Object.values(byPerson).map(p => ({
                team: p.team, employee: p.employee, tasks: p.tasks,
                kpiPct: p.pcts.length ? p.pcts.reduce((a, b) => a + b, 0) / p.pcts.length : null,
                target: p.tasks.map(t => t.task).filter(Boolean).join("; "),
                estTime: p.tasks.map(t => t.estTime).filter(Boolean).join(", "),
                producedTime: p.tasks.map(t => t.producedTime).filter(Boolean).join(", "),
                taskCount: p.tasks.map(t => t.taskCount).filter(Boolean).join(", "),
                completedTasks: p.tasks.map(t => t.completedTasks).filter(Boolean).join(", "),
                visualCount: p.tasks.map(t => t.visualCount).filter(Boolean).join(", "),
                completed: p.tasks.map(t => t.completed).filter(Boolean).join(", "),
                notes: p.tasks.map(t => t.notes).filter(Boolean).join(" | "),
                status: p.tasks.map(t => t.status).filter(Boolean)[0] || "",
                links: p.tasks.map(t => t.links).filter(Boolean).join("\n"),
              }));
            }

            const filtered = kpiViewMode === "monthly" ? buildMonthlyEntries() : entries.filter(e => e.month === curMonth && String(e.week) === String(curWeek));
            const byTeam = {};
            filtered.forEach(e => { const t = e.team || "Other"; if (!byTeam[t]) byTeam[t] = []; byTeam[t].push(e); });
            const teamOrder = ["Design", "Video", "Content", "Social", "CSE", "Sales", "Knowledge", "Finance"];
            const kpiTeams = Object.keys(byTeam).sort((a, b) => {
              const ai = teamOrder.indexOf(a), bi = teamOrder.indexOf(b);
              return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
            });

            // Monthly KPI Progress Report: a multi-section report (Individual Weekly Progress,
            // a Team Monthly Summary, and auto-generated Key Observations) built purely from the
            // numbers already in `entries` — no manual
            // narrative input. Design's metric runs the opposite direction from every other team:
            // a LOWER "time used" % is the good outcome there (finishing under the estimated
            // time), so its status/ranking logic is inverted while every other team keeps the
            // normal higher-is-better reading.
            function buildMonthlyReport() {
              const monthEntries = entries.filter(e => e.month === curMonth);
              const weeksInMonth = Array.from(new Set(monthEntries.map(e => String(e.week)))).sort((a, b) => parseInt(a) - parseInt(b));

              const byPerson = {};
              monthEntries.forEach(e => {
                const key = `${e.team}|${e.employee}`;
                if (!byPerson[key]) byPerson[key] = { team: e.team, employee: e.employee, weeks: {} };
                byPerson[key].weeks[String(e.week)] = e;
              });

              const isDesign = team => team === "Design";

              function statusFor(team, weeks) {
                const pcts = weeksInMonth.map(w => weeks[w] && weeks[w].kpiPct).filter(v => v !== null && v !== undefined && !isNaN(v));
                if (!pcts.length) return { status: "No Data", avgPct: null };
                const avg = pcts.reduce((a, b) => a + b, 0) / pcts.length;
                const avgRounded = Math.round(avg * 100);
                if (isDesign(team)) {
                  const overrunWeek = weeksInMonth.find(w => weeks[w] && weeks[w].kpiPct !== null && weeks[w].kpiPct !== undefined && !isNaN(weeks[w].kpiPct) && Math.round(weeks[w].kpiPct * 100) > 100);
                  const zeroWeek = weeksInMonth.find(w => { const e = weeks[w]; return e && parseFloat(e.estTime) > 0 && (!e.producedTime || parseFloat(e.producedTime) === 0); });
                  if (overrunWeek || zeroWeek) return { status: "Below Expectation", avgPct: avg, overrunWeek, zeroWeek };
                  if (avgRounded < 80) return { status: "Exceeding Expectation", avgPct: avg };
                  return { status: "Meeting Expectation", avgPct: avg };
                }
                if (avgRounded < 65) return { status: "Needs Review", avgPct: avg };
                if (avgRounded < 80) return { status: "Meeting Expectation", avgPct: avg };
                return { status: "Exceeding Expectation", avgPct: avg };
              }

              const people = Object.values(byPerson).map(p => {
                const s = statusFor(p.team, p.weeks);
                const weeksPresent = weeksInMonth.filter(w => p.weeks[w] && p.weeks[w].kpiPct !== null && p.weeks[w].kpiPct !== undefined && !isNaN(p.weeks[w].kpiPct));
                return { ...p, ...s, weeksPresent };
              }).sort((a, b) => {
                const ai = teamOrder.indexOf(a.team), bi = teamOrder.indexOf(b.team);
                return ((ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi)) || a.employee.localeCompare(b.employee);
              });

              // Team Monthly Summary — scores only, no label text.
              const teamSummaries = kpiTeams.map(team => {
                const members = people.filter(p => p.team === team);
                const weekAvgs = weeksInMonth.map(w => {
                  const vals = members.map(p => p.weeks[w] && p.weeks[w].kpiPct).filter(v => v !== null && v !== undefined && !isNaN(v));
                  return vals.length ? Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 100) : null;
                });
                const withAvg = members.filter(p => p.avgPct !== null);
                const monthlyAvg = withAvg.length ? Math.round((withAvg.reduce((s, p) => s + p.avgPct, 0) / withAvg.length) * 100) : null;
                return { team, weekAvgs, monthlyAvg };
              });

              // Key Observations — ranked by a normalized "goodness" score (0-100, higher always
              // better) so Design and completion-based teams can be compared on the same list.
              // Scores only, no narrative text.
              const ranked = people.filter(p => p.avgPct !== null).map(p => {
                const pctDisplay = Math.round(p.avgPct * 100);
                const goodness = isDesign(p.team) ? Math.max(0, 100 - pctDisplay) : pctDisplay;
                return { ...p, pctDisplay, goodness };
              });
              const flagged = ranked.filter(p => p.status === "Needs Review" || p.status === "Below Expectation");
              const clean = ranked.filter(p => p.status !== "Needs Review" && p.status !== "Below Expectation");

              const topPerformers = clean.sort((a, b) => b.goodness - a.goodness).slice(0, 3).map(p => ({
                employee: p.employee, team: p.team, pctDisplay: p.pctDisplay,
              }));
              const needsAttention = flagged.sort((a, b) => a.goodness - b.goodness).slice(0, 5).map(p => ({
                employee: p.employee, team: p.team, pctDisplay: p.pctDisplay,
              }));

              return { weeksInMonth, people, teamSummaries, topPerformers, needsAttention };
            }
            const monthlyReport = kpiViewMode === "monthly" ? buildMonthlyReport() : null;
            const pctColorFor = pct => pct === null ? "#d1d5db" : pct >= 90 ? "#16a34a" : pct < 70 ? "#dc2626" : "#d97706";
            // Design runs the opposite direction — a lower time-used % is the good outcome — so
            // its color thresholds flip (same thresholds already used in the Time Efficiency Detail
            // table: red above 100%, green under 80%, amber in between).
            const pctColorForTeam = (pct, team) => team === "Design"
              ? (pct === null ? "#d1d5db" : pct > 100 ? "#dc2626" : pct < 80 ? "#16a34a" : "#d97706")
              : pctColorFor(pct);
            const statusColorFor = status => status === "Exceeding Expectation" ? { bg: "bg-green-50", text: "text-green-600" } : status === "Meeting Expectation" ? { bg: "bg-amber-50", text: "text-amber-600" } : status === "No Data" ? { bg: "bg-gray-50", text: "text-gray-400" } : { bg: "bg-red-50", text: "text-red-500" };

            return (
              <>
                <h1 className="text-xl font-semibold mb-1">Weekly KPI</h1>
                <p className="text-sm text-gray-400 mb-5">Team performance by week</p>

                {entries.length > 0 ? (
                  <>
                    <div className="flex gap-3 items-end flex-wrap mb-5">
                      <div className="flex flex-col gap-1">
                        <label className="text-[10px] text-gray-400 uppercase tracking-wide">View</label>
                        <div className="flex bg-gray-100 rounded-lg p-0.5">
                          <button onClick={() => setKpiViewMode("weekly")} className={`px-3 py-1 rounded-md text-sm font-medium ${kpiViewMode === "weekly" ? "bg-white shadow-sm" : "text-gray-500"}`}>Weekly</button>
                          <button onClick={() => setKpiViewMode("monthly")} className={`px-3 py-1 rounded-md text-sm font-medium ${kpiViewMode === "monthly" ? "bg-white shadow-sm" : "text-gray-500"}`}>Monthly</button>
                        </div>
                      </div>
                      <div className="flex flex-col gap-1">
                        <label className="text-[10px] text-gray-400 uppercase tracking-wide">Month</label>
                        <select value={curMonth} onChange={e => { const w = Array.from(weeksPerMonth[e.target.value] || []); setKpiPeriod(e.target.value + "|" + (w[w.length-1] || "")); }} className="px-3 py-1.5 border border-gray-200 rounded-lg text-sm bg-white">
                          {months.map(m => <option key={m} value={m}>{m}</option>)}
                        </select>
                      </div>
                      {kpiViewMode === "weekly" && (
                        <div className="flex flex-col gap-1">
                          <label className="text-[10px] text-gray-400 uppercase tracking-wide">Week</label>
                          <select value={curWeek} onChange={e => setKpiPeriod(curMonth + "|" + e.target.value)} className="px-3 py-1.5 border border-gray-200 rounded-lg text-sm bg-white">
                            {weeksForMonth.map(w => <option key={w} value={w}>W{w}</option>)}
                          </select>
                        </div>
                      )}
                      {isAdmin && <SmallUpload type="kpi" onRecorded={loadData} userId={user.id} />}
                    </div>

                    {/* Team cards */}
                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 mb-6">
                      {kpiTeams.map(team => {
                        const members = byTeam[team];
                        const withPct = members.filter(m => m.kpiPct !== null && !isNaN(m.kpiPct));
                        const avgPct = withPct.length > 0 ? withPct.reduce((s, m) => s + m.kpiPct, 0) / withPct.length : 0;
                        const avgRound = Math.round(avgPct * 100);
                        const color = avgRound >= 90 ? "#16a34a" : avgRound < 70 ? "#dc2626" : "#d97706";
                        const isSelected = selectedTeam === team;
                        const docsCount = members.filter(m => extractUrls(m.links).length > 0).length;
                        return (
                          <div key={team} onClick={() => setSelectedTeam(isSelected ? null : team)}
                            className={`rounded-xl overflow-hidden border cursor-pointer transition-all hover:shadow-sm ${isSelected ? "border-gray-300 shadow-sm ring-2 ring-gray-200" : "border-gray-100"}`} style={{ background: "#fff" }}>
                            <div className={`h-1 bg-gradient-to-r ${TEAM_GRADIENTS[team] || "from-gray-400 to-gray-500"}`} />
                            <div className="p-4">
                              <div className="flex items-center gap-2.5 mb-3">
                                <div className={`w-10 h-10 rounded-lg bg-gradient-to-br ${TEAM_GRADIENTS[team] || "from-gray-400 to-gray-500"} flex items-center justify-center text-lg`}>{TEAM_ICONS[team] || "📋"}</div>
                                <div>
                                  <p className="text-sm font-bold">{team}</p>
                                  <p className="text-[11px] text-gray-400">{members.length} members{docsCount > 0 ? ` · 📄 ${docsCount} with docs` : ""}</p>
                                </div>
                              </div>
                              <div className="flex items-center justify-between pt-2 border-t border-gray-50">
                                <span className="text-2xl font-bold" style={{ color }}>{avgRound}%</span>
                                <span className={`text-[10px] font-medium px-2 py-0.5 rounded ${avgRound >= 90 ? "bg-green-50 text-green-600" : avgRound < 70 ? "bg-red-50 text-red-600" : "bg-amber-50 text-amber-600"}`}>
                                  {avgRound >= 90 ? "On Target" : avgRound < 70 ? "Behind" : "Slightly Behind"}
                                </span>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>

                    {/* Member details for selected team */}
                    {selectedTeam && byTeam[selectedTeam] && (
                      <div>
                        <div className="flex items-center gap-2 mb-4">
                          <div className={`w-7 h-7 rounded-lg bg-gradient-to-br ${TEAM_GRADIENTS[selectedTeam] || "from-gray-400 to-gray-500"} flex items-center justify-center text-sm`}>{TEAM_ICONS[selectedTeam] || "📋"}</div>
                          <span className="text-sm font-semibold">{selectedTeam} Team - {curMonth}{kpiViewMode === "weekly" ? ` W${curWeek}` : " (Month)"}</span>
                          <button onClick={() => setSelectedTeam(null)} className="ml-2 text-xs text-gray-400 hover:text-gray-600">Close</button>
                        </div>
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                          {byTeam[selectedTeam].map((e, i) => {
                            const pct = e.kpiPct !== null ? Math.round(e.kpiPct * 100) : null;
                            // Design's sheet already computes this classification itself, in words,
                            // in their own Status column ("Exceeding expectation" / "Meeting
                            // expectation" / "Below expectation") — matching that text directly is
                            // more reliable than re-deriving thresholds from the percentage, since
                            // it's exactly what their own sheet already decided, verified against
                            // real rows (72.73% -> Exceeding, 100.00% -> Meeting, 150% -> Below).
                            const designStatus = (e.status || "").toLowerCase();
                            const isGood = selectedTeam === "Design" ? designStatus.includes("exceeding") : (pct !== null && pct >= 90);
                            const isBad = selectedTeam === "Design" ? designStatus.includes("below") : (pct !== null && pct < 70);
                            const clr = isGood ? "#16a34a" : isBad ? "#dc2626" : "#d97706";
                            return (
                              <div key={i} className="bg-white rounded-xl p-5 border border-gray-100">
                                <div className="flex justify-between items-center mb-3">
                                  <div className="flex items-center gap-3">
                                    <div className="w-10 h-10 rounded-full flex items-center justify-center text-sm font-bold text-white" style={{ background: TEAM_COLORS[selectedTeam] || "#888" }}>{e.employee?.[0]}</div>
                                    <p className="text-base font-semibold">{e.employee}</p>
                                  </div>
                                  {pct !== null && <p className="text-3xl font-bold" style={{ color: clr }}>{pct}%</p>}
                                </div>
                                {pct !== null && (
                                  <div className="h-2 bg-gray-100 rounded-full overflow-hidden mb-4">
                                    <div className="h-full rounded-full" style={{ width: Math.min(pct, 100) + "%", background: clr }} />
                                  </div>
                                )}
                                <div className="space-y-2 text-sm">
                                  {selectedTeam === "Design" ? (
                                    <>
                                      <div className="bg-gray-50 rounded-lg p-2.5 mb-3">
                                        <p className="text-[10px] text-gray-400 uppercase tracking-wide">Total Number of Tasks</p>
                                        <p className="text-lg font-bold text-gray-800">{e.taskCount || "—"}</p>
                                      </div>
                                      {e.taskBreakdown && e.taskBreakdown.length > 0 ? (
                                        <div className="overflow-x-auto -mx-1">
                                          <table className="w-full text-xs border-collapse">
                                            <thead>
                                              <tr className="text-left text-gray-400 border-b border-gray-100">
                                                <th className="py-1.5 px-1 text-[10px] uppercase tracking-wide">Name</th>
                                                <th className="py-1.5 px-1 text-right text-[10px] uppercase tracking-wide">Visual Count</th>
                                                <th className="py-1.5 px-1 text-right text-[10px] uppercase tracking-wide">Est. Time</th>
                                                <th className="py-1.5 px-1 text-right text-[10px] uppercase tracking-wide">Prod. Time</th>
                                                <th className="py-1.5 px-1 text-right text-[10px] uppercase tracking-wide">Efficiency</th>
                                              </tr>
                                            </thead>
                                            <tbody>
                                              {e.taskBreakdown.map((t, ti) => {
                                                const tGood = t.efficiency !== null && t.efficiency < 80;
                                                const tBad = t.efficiency !== null && t.efficiency > 100;
                                                const tClr = t.efficiency === null ? "#9ca3af" : tGood ? "#16a34a" : tBad ? "#dc2626" : "#d97706";
                                                return (
                                                  <tr key={ti} className="border-b border-gray-50 last:border-0 align-top">
                                                    <td className="py-1.5 px-1 font-medium text-gray-700">{t.name}</td>
                                                    <td className="py-1.5 px-1 text-right text-gray-500">{t.visualCount || "—"}</td>
                                                    <td className="py-1.5 px-1 text-right text-gray-500">{t.estTime ? t.estTime + "h" : "—"}</td>
                                                    <td className="py-1.5 px-1 text-right text-gray-500">{t.producedTime ? t.producedTime + "h" : "—"}</td>
                                                    <td className="py-1.5 px-1 text-right font-bold" style={{ color: tClr }}>{t.efficiency !== null ? t.efficiency + "%" : "—"}</td>
                                                  </tr>
                                                );
                                              })}
                                            </tbody>
                                          </table>
                                        </div>
                                      ) : <p className="text-sm text-gray-300 italic py-2">No tasks this week</p>}
                                    </>
                                  ) : e.tasks && e.tasks.length > 0 ? (
                                    <div className="overflow-x-auto -mx-1 mt-1">
                                      <table className="w-full text-xs border-collapse">
                                        <thead>
                                          <tr className="text-left text-gray-400 border-b border-gray-100">
                                            <th className="py-1.5 px-1.5 text-[10px] uppercase tracking-wide">Task</th>
                                            <th className="py-1.5 px-1.5 text-[10px] uppercase tracking-wide">Completed</th>
                                            <th className="py-1.5 px-1.5 text-[10px] uppercase tracking-wide">Weightage</th>
                                            <th className="py-1.5 px-1.5 text-[10px] uppercase tracking-wide">Score</th>
                                            <th className="py-1.5 px-1.5 text-[10px] uppercase tracking-wide">Status</th>
                                            <th className="py-1.5 px-1.5 text-[10px] uppercase tracking-wide">Links</th>
                                            <th className="py-1.5 px-1.5 text-[10px] uppercase tracking-wide">Notes</th>
                                          </tr>
                                        </thead>
                                        <tbody>
                                          {e.tasks.map((t, ti) => {
                                            const rowLinks = extractUrls(t.links);
                                            return (
                                              <tr key={ti} className="border-b border-gray-50 align-top last:border-0">
                                                <td className="py-1.5 px-1.5 text-gray-700 min-w-[110px]">
                                                  {t.task}
                                                  {t.platform && <div className="text-gray-400">{t.platform}</div>}
                                                </td>
                                                <td className="py-1.5 px-1.5 text-gray-600">{t.completed || "—"}</td>
                                                <td className="py-1.5 px-1.5 text-gray-400">{t.weightage || "—"}</td>
                                                <td className="py-1.5 px-1.5 font-medium text-gray-700">{t.weightageScore || "—"}</td>
                                                <td className="py-1.5 px-1.5 min-w-[100px]">
                                                  {t.status ? <span className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-gray-100 text-gray-600 whitespace-nowrap">{t.status}</span> : "—"}
                                                </td>
                                                <td className="py-1.5 px-1.5 min-w-[90px] max-w-[160px]">
                                                  {rowLinks.length > 0 ? (
                                                    <div className="flex flex-col gap-0.5">
                                                      {rowLinks.map((u, ui) => <a key={ui} href={u.url} target="_blank" rel="noopener noreferrer" title={u.url} className="text-blue-500 hover:underline truncate">📄 {u.label || `Link ${rowLinks.length > 1 ? ui + 1 : ""}`}</a>)}
                                                    </div>
                                                  ) : "—"}
                                                </td>
                                                <td className="py-1.5 px-1.5 text-gray-500 min-w-[160px]">{t.notes || "—"}</td>
                                              </tr>
                                            );
                                          })}
                                        </tbody>
                                      </table>
                                    </div>
                                  ) : (
                                    <>
                                      {e.status && <div className="flex justify-between py-1 border-b border-gray-50"><span className="text-gray-400">Status</span><span className={`text-xs font-medium px-2 py-0.5 rounded ${isGood ? "bg-green-50 text-green-600" : isBad ? "bg-red-50 text-red-600" : "bg-amber-50 text-amber-600"}`}>{e.status}</span></div>}
                                      <div className="flex justify-between py-1 border-b border-gray-50"><span className="text-gray-400">Target</span><span className="font-medium text-right max-w-[60%]">{e.target || "..."}</span></div>
                                      <div className="flex justify-between py-1 border-b border-gray-50"><span className="text-gray-400">Completed</span><span className="font-medium">{e.completed || "..."}</span></div>
                                      {(e.weightage || e.weightageScore) && (
                                        <div className="flex justify-between py-1 border-b border-gray-50">
                                          <span className="text-gray-400">Weightage</span>
                                          <span className="font-medium">{e.weightage || "—"}{e.weightageScore ? ` (score: ${e.weightageScore})` : ""}</span>
                                        </div>
                                      )}
                                      {e.notes && <div className="flex justify-between py-1 border-b border-gray-50"><span className="text-gray-400">Notes</span><span className="text-xs text-gray-500 text-right max-w-[60%]">{e.notes}</span></div>}
                                      {e.links && (
                                        <div className="pt-1">
                                          <span className="text-gray-400 text-sm">Documents</span>
                                          <div className="mt-1 space-y-1">
                                            {extractUrls(e.links).map((u, li) => (
                                              <a key={li} href={u.url} target="_blank" rel="noopener noreferrer" title={u.url} className="block text-xs text-blue-500 hover:underline truncate">📄 {u.label || u.url}</a>
                                            ))}
                                          </div>
                                        </div>
                                      )}
                                    </>
                                  )}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}

                    {/* Progress Report Table — tucked away behind a small toggle instead of always open */}
                    {kpiTeams.length > 0 && (
                      <div className="mt-6 flex justify-end">
                        <button onClick={() => setShowKpiReport(v => !v)} className="text-xs text-gray-400 hover:text-gray-600 underline underline-offset-2">
                          {showKpiReport ? "Hide full progress report" : "View full progress report"}
                        </button>
                      </div>
                    )}
                    {kpiTeams.length > 0 && showKpiReport && kpiViewMode === "monthly" && monthlyReport && (
                      <div className="mt-2 space-y-5">
                        {/* Individual Weekly Progress */}
                        <div className="bg-white rounded-xl border border-gray-100 overflow-hidden">
                          <div className="px-5 py-4 bg-gray-50 border-b border-gray-100 flex items-center justify-between gap-3 flex-wrap">
                            <div>
                              <h3 className="text-base font-bold">Monthly Team KPI Progress Report — {curMonth}</h3>
                              <p className="text-[11px] text-gray-400 mt-0.5">Weeks covered: {monthlyReport.weeksInMonth.map(w => `W${w}`).join(", ")}</p>
                            </div>
                            <ExportMenu
                              filename={`KPI Progress Report - ${curMonth} (Month)`}
                              header={["Team", "Name", ...monthlyReport.weeksInMonth.map(w => `W${w}`), "Monthly Avg", "Expectation"]}
                              rows={monthlyReport.people.map(p => [
                                p.team, p.employee,
                                ...monthlyReport.weeksInMonth.map(w => {
                                  const e = p.weeks[w];
                                  return e && e.kpiPct !== null && e.kpiPct !== undefined && !isNaN(e.kpiPct) ? Math.round(e.kpiPct * 100) + "%" : "";
                                }),
                                p.avgPct !== null ? Math.round(p.avgPct * 100) + "%" : "",
                                p.status,
                              ])}
                            />
                          </div>
                          <div className="overflow-x-auto">
                            <table className="w-full text-sm">
                              <thead>
                                <tr className="bg-gray-50 border-b border-gray-100">
                                  <th className="px-4 py-2.5 text-left text-[11px] font-semibold text-gray-400 uppercase">Team</th>
                                  <th className="px-4 py-2.5 text-left text-[11px] font-semibold text-gray-400 uppercase">Name</th>
                                  {monthlyReport.weeksInMonth.map(w => (
                                    <th key={w} className="px-4 py-2.5 text-right text-[11px] font-semibold text-gray-400 uppercase">W{w}</th>
                                  ))}
                                  <th className="px-4 py-2.5 text-right text-[11px] font-semibold text-gray-400 uppercase">Monthly Avg</th>
                                  <th className="px-4 py-2.5 text-left text-[11px] font-semibold text-gray-400 uppercase">Expectation</th>
                                </tr>
                              </thead>
                              <tbody>
                                {monthlyReport.people.map((p, i) => {
                                  const avgDisplay = p.avgPct !== null ? Math.round(p.avgPct * 100) : null;
                                  const sc = statusColorFor(p.status);
                                  return (
                                    <tr key={p.team + p.employee + i} className="border-b border-gray-50 hover:bg-gray-50">
                                      <td className="px-4 py-2.5"><span className="text-xs px-2 py-0.5 rounded text-white whitespace-nowrap" style={{ background: TEAM_COLORS[p.team] || "#888" }}>{p.team}</span></td>
                                      <td className="px-4 py-2.5 font-medium">{p.employee}</td>
                                      {monthlyReport.weeksInMonth.map(w => {
                                        const e = p.weeks[w];
                                        const pct = e && e.kpiPct !== null && e.kpiPct !== undefined && !isNaN(e.kpiPct) ? Math.round(e.kpiPct * 100) : null;
                                        return <td key={w} className="px-4 py-2.5 text-right font-bold" style={{ color: pctColorForTeam(pct, p.team) }}>{pct !== null ? pct + "%" : "—"}</td>;
                                      })}
                                      <td className="px-4 py-2.5 text-right font-bold" style={{ color: pctColorForTeam(avgDisplay, p.team) }}>{avgDisplay !== null ? avgDisplay + "%" : "—"}</td>
                                      <td className="px-4 py-2.5"><span className={`text-[10px] font-medium px-2 py-0.5 rounded whitespace-nowrap ${sc.bg} ${sc.text}`}>{p.status}</span></td>
                                    </tr>
                                  );
                                })}
                              </tbody>
                            </table>
                          </div>
                          <div className="px-5 py-2.5 border-t border-gray-50">
                            <p className="text-[11px] text-gray-400">Note for Design: scoring is inverted — since the goal is finishing under the estimated time, a LOWER time-used % is the better outcome, so Design's Expectation and colors run the opposite direction from every other team.</p>
                          </div>
                        </div>


                        {/* Team Monthly Summary */}
                        <div className="bg-white rounded-xl border border-gray-100 overflow-hidden">
                          <div className="px-5 py-3 bg-gray-50 border-b border-gray-100">
                            <h3 className="text-sm font-semibold">Team Monthly Summary</h3>
                          </div>
                          <div className="overflow-x-auto">
                            <table className="w-full text-sm">
                              <thead>
                                <tr className="bg-gray-50 border-b border-gray-100">
                                  <th className="px-4 py-2.5 text-left text-[11px] font-semibold text-gray-400 uppercase">Team</th>
                                  {monthlyReport.weeksInMonth.map(w => (
                                    <th key={w} className="px-4 py-2.5 text-right text-[11px] font-semibold text-gray-400 uppercase">W{w}</th>
                                  ))}
                                  <th className="px-4 py-2.5 text-right text-[11px] font-semibold text-gray-400 uppercase">Monthly Avg</th>
                                </tr>
                              </thead>
                              <tbody>
                                {monthlyReport.teamSummaries.map((t, i) => (
                                  <tr key={t.team + i} className="border-b border-gray-50 hover:bg-gray-50">
                                    <td className="px-4 py-2.5"><span className="text-xs px-2 py-0.5 rounded text-white whitespace-nowrap" style={{ background: TEAM_COLORS[t.team] || "#888" }}>{t.team}</span></td>
                                    {t.weekAvgs.map((v, wi) => <td key={wi} className="px-4 py-2.5 text-right font-bold" style={{ color: pctColorForTeam(v, t.team) }}>{v !== null ? v + "%" : "—"}</td>)}
                                    <td className="px-4 py-2.5 text-right font-bold" style={{ color: pctColorForTeam(t.monthlyAvg, t.team) }}>{t.monthlyAvg !== null ? t.monthlyAvg + "%" : "—"}</td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        </div>

                        {/* Key Observations */}
                        <div className="bg-white rounded-xl border border-gray-100 overflow-hidden p-5">
                          <h3 className="text-sm font-semibold mb-3">Key Observations</h3>
                          <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
                            <div>
                              <p className="text-[11px] font-semibold text-green-600 uppercase tracking-wide mb-2">🏆 Top Performers</p>
                              {monthlyReport.topPerformers.length > 0 ? (
                                <ul className="space-y-1.5">
                                  {monthlyReport.topPerformers.map((t, i) => <li key={i} className="text-xs text-gray-600">{i + 1}. {t.employee} — {t.pctDisplay}%</li>)}
                                </ul>
                              ) : <p className="text-xs text-gray-300">Not enough data yet</p>}
                            </div>
                            <div>
                              <p className="text-[11px] font-semibold text-red-500 uppercase tracking-wide mb-2">⚠️ Needs Attention</p>
                              {monthlyReport.needsAttention.length > 0 ? (
                                <ul className="space-y-1.5">
                                  {monthlyReport.needsAttention.map((t, i) => <li key={i} className="text-xs text-gray-600">{t.employee} ({t.team}) — {t.pctDisplay}%</li>)}
                                </ul>
                              ) : <p className="text-xs text-gray-300">No flagged entries this month</p>}
                            </div>
                          </div>
                        </div>
                      </div>
                    )}
                    {kpiTeams.length > 0 && showKpiReport && kpiViewMode === "weekly" && (
                      <div className="mt-2 bg-white rounded-xl border border-gray-100 overflow-hidden">
                        <div className="px-5 py-3 bg-gray-50 border-b border-gray-100 flex items-center justify-between">
                          <h3 className="text-sm font-semibold">Weekly Team KPI Progress Report - {curMonth} W{curWeek}</h3>
                          <ExportMenu
                            filename={`KPI Progress Report - ${curMonth} W${curWeek}`}
                            header={["Team", "Name", "Total Target / Task", "Estimated Time", "Time Produced", "Completed", "Progress", "Links"]}
                            rows={kpiTeams.flatMap(team => byTeam[team].map(e => {
                              const pct = e.kpiPct !== null ? Math.round(e.kpiPct * 100) + "%" : "";
                              const linkUrls = extractUrls(e.links).map(u => u.url).join(", ");
                              return [team, e.employee, team === "Design" ? "" : e.target, e.estTime || "", e.producedTime || "", e.completed, pct, linkUrls];
                            }))}
                          />
                        </div>
                        <div className="overflow-x-auto">
                          <table className="w-full text-sm">
                            <thead>
                              <tr className="bg-gray-50 border-b border-gray-100">
                                <th className="px-4 py-2.5 text-left text-[11px] font-semibold text-gray-400 uppercase">Team</th>
                                <th className="px-4 py-2.5 text-left text-[11px] font-semibold text-gray-400 uppercase">Name</th>
                                <th className="px-4 py-2.5 text-left text-[11px] font-semibold text-gray-400 uppercase">Total Target / Task</th>
                                <th className="px-4 py-2.5 text-left text-[11px] font-semibold text-gray-400 uppercase">Estimated Time</th>
                                <th className="px-4 py-2.5 text-left text-[11px] font-semibold text-gray-400 uppercase">Time Produced</th>
                                <th className="px-4 py-2.5 text-left text-[11px] font-semibold text-gray-400 uppercase">Completed</th>
                                <th className="px-4 py-2.5 text-right text-[11px] font-semibold text-gray-400 uppercase">Progress</th>
                                <th className="px-4 py-2.5 text-left text-[11px] font-semibold text-gray-400 uppercase">Links</th>
                              </tr>
                            </thead>
                            <tbody>
                              {kpiTeams.map((team, ti) =>
                                byTeam[team].map((e, i) => {
                                  const pct = e.kpiPct !== null ? Math.round(e.kpiPct * 100) : null;
                                  // Design's sheet already computes this classification itself, in
                                  // words, in their own Status column — matching that text directly
                                  // is more reliable than re-deriving thresholds from the percentage.
                                  // Verified against real rows (72.73% -> Exceeding, 100.00% ->
                                  // Meeting, 150% -> Below).
                                  const designStatus = (e.status || "").toLowerCase();
                                  const pctColor = team === "Design"
                                    ? (designStatus.includes("exceeding") ? "text-green-600" : designStatus.includes("below") ? "text-red-500" : "text-amber-500")
                                    : (pct >= 90 ? "text-green-600" : pct < 70 ? "text-red-500" : "text-amber-600");
                                  return (
                                    <tr key={team + i} className="border-b border-gray-50 hover:bg-gray-50">
                                      {i === 0 ? <td className="px-4 py-2.5 font-semibold align-top" rowSpan={byTeam[team].length}><span className="text-xs px-2 py-0.5 rounded text-white" style={{ background: TEAM_COLORS[team] || "#888" }}>{team}</span></td> : null}
                                      <td className="px-4 py-2.5 font-medium">{e.employee}</td>
                                      <td className="px-4 py-2.5 text-gray-500 max-w-[200px]">{team === "Design" ? "" : e.target}</td>
                                      <td className="px-4 py-2.5 text-gray-400">{e.estTime || "—"}</td>
                                      <td className="px-4 py-2.5 text-gray-400">{e.producedTime || "—"}</td>
                                      <td className="px-4 py-2.5 text-gray-500 max-w-[200px]">{e.completed}</td>
                                      <td className={`px-4 py-2.5 text-right font-bold ${pctColor}`}>{pct !== null ? pct + "%" : "..."}</td>
                                      <td className="px-4 py-2.5"><KpiDocs links={e.links} /></td>
                                    </tr>
                                  );
                                })
                              )}
                            </tbody>
                          </table>
                        </div>
                      </div>
                    )}

                    {kpiTeams.length === 0 && <p className="text-sm text-gray-400 text-center py-8">No data for {curMonth}{kpiViewMode === "weekly" ? ` W${curWeek}` : " (Month)"}</p>}
                  </>
                ) : isAdmin ? <InlineUpload type="kpi" onRecorded={loadData} userId={user.id} /> : <EmptyState icon="📋" text="No KPI data yet" />}

                {isAdmin && <PasteArea onRecorded={loadData} userId={user.id} />}
              </>
            );
          })()}

          {/* ===== ASSETS ===== */}
          {page === "assets" && (() => {
            const filtered = assets.filter(a =>
              assetSearch ? (a.code + " " + a.name).toLowerCase().includes(assetSearch.toLowerCase()) : true
            );

            // No manually-toggled status field — "In Use" is simply whatever has an open
            // (not-yet-returned) entry below. One source of truth, nothing to sync by hand.
            function statusFor(assetId) {
              const open = allCheckouts.find(c => c.asset_id === assetId && !c.date_returned);
              return open ? "In Use" : "Available";
            }
            const availableCount = assets.filter(a => statusFor(a.id) === "Available").length;
            const inUseCount = assets.length - availableCount;

            async function saveAsset() {
              if (!assetForm.code || !assetForm.name) return;
              if (assetModal === "add") {
                await supabase.from("assets").insert({ code: assetForm.code, name: assetForm.name, status: "Available" });
              } else {
                await supabase.from("assets").update({ code: assetForm.code, name: assetForm.name }).eq("id", assetModal);
              }
              setAssetModal(null);
              loadData();
            }

            async function deleteAsset(id) {
              if (!confirm("Delete this asset? Its past checkout entries stay on record.")) return;
              await supabase.from("assets").delete().eq("id", id);
              loadData();
            }

            // The date ranges you've actually created — this is the ONE list that matters.
            // Newest first. Each one is a real row you made, not a guess reconstructed from
            // individual dates.
            const periods = [...assetPeriods].sort((a, b) => (b.from_date || "").localeCompare(a.from_date || ""));
            const activePeriod = periods.find(p => p.id === selectedPeriodId) || periods[0] || null;
            const entriesForPeriod = activePeriod
              ? allCheckouts.filter(c => c.date_taken && c.date_taken >= activePeriod.from_date && c.date_taken <= activePeriod.to_date)
                  .sort((a, b) => (a.date_taken || "").localeCompare(b.date_taken || ""))
              : [];
            function countFor(p) {
              return allCheckouts.filter(c => c.date_taken && c.date_taken >= p.from_date && c.date_taken <= p.to_date).length;
            }

            async function createPeriod(from, to) {
              if (!from || !to) return;
              const { data, error } = await supabase.from("asset_periods")
                .upsert({ from_date: from, to_date: to, created_by: user.id }, { onConflict: "from_date,to_date" })
                .select().single();
              if (data) setSelectedPeriodId(data.id);
              loadData();
            }

            async function deletePeriod(id) {
              if (!confirm("Delete this date range? The individual entries inside it stay on record — this only removes it from the dropdown.")) return;
              // .delete() alone doesn't throw when a row-level-security policy silently
              // filters out every row — it just "succeeds" having deleted nothing, so this
              // checks that a row actually came back before treating it as done.
              const { data, error } = await supabase.from("asset_periods").delete().eq("id", id).select();
              if (error) { alert("Couldn't delete: " + error.message); return; }
              if (!data || data.length === 0) { alert("Nothing was deleted — you may not have permission to delete date ranges."); return; }
              if (selectedPeriodId === id) setSelectedPeriodId(null);
              loadData();
            }

            async function addRowForPeriod(row) {
              if (!row.asset_ids?.length || !row.held_by.trim() || !row.date_taken) return;
              // Several items taken out together (e.g. two VR headsets for the same shoot)
              // are one insert with one row per item, all sharing the same people/purpose/
              // dates — was previously one asset per entry, forcing a separate row (and a
              // separate re-typed "who took it") for every item taken in a single trip.
              const { error } = await supabase.from("asset_checkouts").insert(row.asset_ids.map(asset_id => ({
                asset_id, held_by: row.held_by.trim(), purpose: row.purpose?.trim() || null,
                date_taken: row.date_taken, date_returned: row.date_returned || null, created_by: user.id,
              })));
              if (error) { alert("Couldn't save: " + error.message); return; }
              loadData();
            }

            async function updateReturn(checkoutId, value) {
              await supabase.from("asset_checkouts").update({ date_returned: value || null }).eq("id", checkoutId);
              loadData();
            }

            async function deleteEntry(id) {
              if (!confirm("Delete this entry?")) return;
              await supabase.from("asset_checkouts").delete().eq("id", id);
              loadData();
            }

            return (
              <>
                <h1 className="text-xl font-semibold mb-1">Assets</h1>
                <p className="text-sm text-gray-400 mb-5">Pick a date range to see what was recorded, or create a new one.</p>

                <div className="grid grid-cols-2 gap-3 mb-6">
                  <div className="bg-gradient-to-br from-emerald-500 to-teal-600 rounded-2xl p-4 text-white shadow-sm">
                    <p className="text-3xl font-bold">{availableCount}</p>
                    <p className="text-sm text-white/80">Available</p>
                  </div>
                  <div className="bg-gradient-to-br from-amber-500 to-orange-600 rounded-2xl p-4 text-white shadow-sm">
                    <p className="text-3xl font-bold">{inUseCount}</p>
                    <p className="text-sm text-white/80">In Use</p>
                  </div>
                </div>

                <div className="bg-white rounded-2xl border border-gray-100 shadow-sm mb-6">
                  <div className="px-5 py-4 rounded-t-2xl bg-gradient-to-r from-indigo-500 to-purple-600 text-white flex items-center justify-between flex-wrap gap-3">
                    <span className="text-base font-bold">📋 Entries</span>
                    <div className="flex items-center gap-2">
                      <select value={activePeriod?.id || ""} onChange={e => setSelectedPeriodId(e.target.value)}
                        className="text-sm px-3 py-1.5 rounded-lg text-gray-800 font-medium min-w-[220px]">
                        {periods.length === 0 && <option value="">No date ranges yet</option>}
                        {periods.map(p => (
                          <option key={p.id} value={p.id}>{rangeLabel({ start: p.from_date, end: p.to_date })} — {countFor(p)} entr{countFor(p) === 1 ? "y" : "ies"}</option>
                        ))}
                      </select>
                      {isAdmin && (
                        <button onClick={() => setShowNewDatePicker(true)} className="text-xs font-semibold bg-white/25 hover:bg-white/35 px-3 py-1.5 rounded-lg">+ New Date Range</button>
                      )}
                    </div>
                  </div>

                  <div className="p-5">
                    {!activePeriod && (
                      <p className="text-sm text-gray-300 text-center py-8">No date ranges yet — click "+ New Date Range" to create your first one.</p>
                    )}
                    {activePeriod && (
                      <>
                        <div className="flex items-center justify-between mb-3">
                          <p className="text-sm font-semibold text-gray-700">{rangeLabel({ start: activePeriod.from_date, end: activePeriod.to_date })}</p>
                          {isAdmin && <button onClick={() => deletePeriod(activePeriod.id)} className="text-xs text-red-300 hover:text-red-600">Delete this date range</button>}
                        </div>
                        <div className="overflow-x-auto mb-3">
                          <table className="w-full text-sm">
                            <thead>
                              <tr className="border-b border-gray-100">
                                <th className="text-left text-[11px] font-semibold text-gray-400 uppercase px-2 py-2">Item</th>
                                <th className="text-left text-[11px] font-semibold text-gray-400 uppercase px-2 py-2">Purpose</th>
                                <th className="text-left text-[11px] font-semibold text-gray-400 uppercase px-2 py-2">Who Took</th>
                                <th className="text-left text-[11px] font-semibold text-gray-400 uppercase px-2 py-2">Taken</th>
                                <th className="text-left text-[11px] font-semibold text-gray-400 uppercase px-2 py-2">Returned</th>
                                {isAdmin && <th className="px-2 py-2"></th>}
                              </tr>
                            </thead>
                            <tbody>
                              {entriesForPeriod.map(c => {
                                const asset = assets.find(a => a.id === c.asset_id);
                                const people = c.held_by.split(",").map(p => p.trim()).filter(Boolean);
                                return (
                                  <tr key={c.id} className="border-b border-gray-50 hover:bg-gray-50">
                                    <td className="px-2 py-2.5">
                                      <p className="text-sm font-semibold text-gray-800">{asset?.name || "(deleted item)"}</p>
                                      <p className="text-gray-400 font-mono text-[11px]">{asset?.code}</p>
                                    </td>
                                    <td className="px-2 py-2.5 text-gray-500 text-xs max-w-[160px] truncate" title={c.purpose || undefined}>{c.purpose || "—"}</td>
                                    <td className="px-2 py-2.5">
                                      <div className="flex flex-wrap gap-1">
                                        {people.map((p, i) => (
                                          <span key={i} className="text-[11px] font-medium bg-indigo-100 text-indigo-700 px-2 py-0.5 rounded-full">{p}</span>
                                        ))}
                                      </div>
                                    </td>
                                    <td className="px-2 py-2.5 text-gray-500 text-xs whitespace-nowrap">{c.date_taken}</td>
                                    <td className="px-2 py-2.5">
                                      {isAdmin ? (
                                        <input type="date" value={c.date_returned || ""} onChange={e => updateReturn(c.id, e.target.value)}
                                          className="text-xs px-2 py-1 border border-gray-200 rounded-lg" />
                                      ) : (
                                        <span className="text-xs text-gray-500">{c.date_returned || "Not yet"}</span>
                                      )}
                                    </td>
                                    {isAdmin && <td className="px-2 py-2.5"><button onClick={() => deleteEntry(c.id)} className="text-red-300 hover:text-red-600 text-xs">✕</button></td>}
                                  </tr>
                                );
                              })}
                              {entriesForPeriod.length === 0 && (
                                <tr><td colSpan={isAdmin ? 6 : 5} className="text-center text-sm text-gray-300 py-6">No assets recorded in this range yet.</td></tr>
                              )}
                            </tbody>
                          </table>
                        </div>
                        {isAdmin && <AddEntryRow assets={assets} onAdd={addRowForPeriod} defaultDate={activePeriod.from_date} />}
                      </>
                    )}
                  </div>
                </div>

                {showNewDatePicker && (
                  <div onClick={() => setShowNewDatePicker(false)} className="fixed inset-0 bg-black/30 z-50 flex items-center justify-center">
                    <div onClick={e => e.stopPropagation()} className="bg-white rounded-2xl p-6 w-[360px] max-w-[95%] shadow-xl">
                      <h3 className="text-base font-semibold mb-3">New date range</h3>
                      <div className="space-y-3">
                        <label className="flex flex-col gap-1">
                          <span className="text-xs text-gray-500">From</span>
                          <input type="date" id="newRangeFrom" defaultValue={new Date().toISOString().split("T")[0]}
                            className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm" />
                        </label>
                        <label className="flex flex-col gap-1">
                          <span className="text-xs text-gray-500">To</span>
                          <input type="date" id="newRangeTo" defaultValue={new Date().toISOString().split("T")[0]}
                            className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm" />
                        </label>
                      </div>
                      <div className="flex gap-2 mt-4">
                        <button onClick={() => {
                          const from = document.getElementById("newRangeFrom").value;
                          const to = document.getElementById("newRangeTo").value;
                          if (from && to) { createPeriod(from, to); setShowNewDatePicker(false); }
                        }} className="flex-1 py-2 bg-gray-900 text-white text-sm font-medium rounded-lg">Create</button>
                        <button onClick={() => setShowNewDatePicker(false)} className="px-4 py-2 text-sm text-gray-500 border border-gray-200 rounded-lg">Cancel</button>
                      </div>
                    </div>
                  </div>
                )}

                <div className="bg-white rounded-2xl border border-gray-100 shadow-sm overflow-hidden">
                  <div className="px-5 py-4 flex items-center justify-between flex-wrap gap-3 border-b border-gray-100">
                    <h3 className="text-sm font-semibold">Asset Registry</h3>
                    <div className="flex items-center gap-2">
                      <input value={assetSearch} onChange={e => setAssetSearch(e.target.value)} placeholder="Search..."
                        className="text-sm px-3 py-1.5 border border-gray-200 rounded-lg" />
                      {isAdmin && (
                        <button onClick={() => { setAssetModal("add"); setAssetForm({ code: "", name: "" }); }}
                          className="text-xs font-medium bg-gray-900 text-white px-3 py-1.5 rounded-lg">+ Add item</button>
                      )}
                    </div>
                  </div>
                  <div className="divide-y divide-gray-50">
                    {filtered.map(a => (
                      <div key={a.id} className="flex items-center gap-3 px-5 py-2.5">
                        <span className="font-mono text-xs text-gray-400 w-14 shrink-0">{a.code}</span>
                        <span className="flex-1 text-sm text-gray-700">{a.name}</span>
                        <span className={`text-[11px] font-medium px-2 py-0.5 rounded-full shrink-0 ${statusFor(a.id) === "Available" ? "bg-emerald-50 text-emerald-600" : "bg-amber-50 text-amber-600"}`}>{statusFor(a.id)}</span>
                        {isAdmin && (
                          <>
                            <button onClick={() => { setAssetModal(a.id); setAssetForm({ code: a.code, name: a.name }); }} className="text-xs text-blue-500 hover:text-blue-700 shrink-0">Edit</button>
                            <button onClick={() => deleteAsset(a.id)} className="text-xs text-red-300 hover:text-red-600 shrink-0">Del</button>
                          </>
                        )}
                      </div>
                    ))}
                    {filtered.length === 0 && <p className="text-sm text-gray-300 text-center py-8">No items found</p>}
                  </div>
                </div>

                {assetModal && (
                  <div onClick={() => setAssetModal(null)} className="fixed inset-0 bg-black/30 z-50 flex items-center justify-center">
                    <div onClick={e => e.stopPropagation()} className="bg-white rounded-2xl p-6 w-[420px] max-w-[95%] shadow-xl">
                      <h3 className="text-base font-semibold mb-4">{assetModal === "add" ? "Add asset" : "Edit asset"}</h3>
                      <div className="space-y-3">
                        <input value={assetForm.code} onChange={e => setAssetForm({ ...assetForm, code: e.target.value })} placeholder="Code (e.g. VR1)"
                          className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm" />
                        <input value={assetForm.name} onChange={e => setAssetForm({ ...assetForm, name: e.target.value })} placeholder="Item name"
                          className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm" />
                      </div>
                      <div className="flex gap-2 mt-4">
                        <button onClick={saveAsset} className="flex-1 py-2 bg-gray-900 text-white text-sm font-medium rounded-lg">{assetModal === "add" ? "Add" : "Save"}</button>
                        <button onClick={() => setAssetModal(null)} className="px-4 py-2 text-sm text-gray-500 border border-gray-200 rounded-lg">Cancel</button>
                      </div>
                    </div>
                  </div>
                )}
              </>
            );
          })()}



          {/* ===== WEBSITE TRAFFIC ===== */}
          {page === "traffic" && <WebsiteTrafficView />}

          {/* ===== PEOPLE ===== */}
          {page === "people" && <PeoplePage isAdmin={isAdmin} userId={user.id} />}

          {/* ===== KPI PACKAGES ===== */}
          {page === "kpipkg" && <TeamKpiPackages />}

          {/* ===== ADMIN ===== */}
          {page === "admin" && isAdmin && <AdminPanel user={user} onDataUpdated={loadData} />}
        </div>
      </div>

      {/* ATTENDANCE MODALS */}
      {modal && curAtt && (
        <div onClick={() => setModal(null)} className="fixed inset-0 bg-black/30 z-50 flex items-center justify-center">
          <div onClick={e => e.stopPropagation()} className="bg-white rounded-2xl p-5 max-w-[860px] w-[92%] max-h-[82vh] overflow-y-auto shadow-xl">
            <div className="flex justify-between items-center mb-3 pb-3 border-b border-gray-100">
              <h3 className="text-base font-semibold">
                {modal === "late" && "Late clock-ins (after 9:45 AM)"}{modal === "short" && "Short hours (below 7.5 hrs)"}{modal === "sle" && "Leave usage"}{modal === "weekly" && "Weekly attendance"}
              </h3>
              <button onClick={() => setModal(null)} className="text-xl text-gray-400 hover:text-gray-600 w-8 h-8 flex items-center justify-center rounded-lg hover:bg-gray-100">&times;</button>
            </div>
            {modal === "weekly" && (() => {
              // The date dropdown used to be built only from punch dates — if a day had a
              // leave/WFH/Work Related entry but nobody at all happened to clock in that day,
              // the date never appeared in this list and so could never be selected, making
              // that entry look like it "didn't update" even though it saved fine. Union in
              // the leave and day-status dates for the selected month too.
              const allMonthDates = Array.from(new Set([
                ...Object.values(curAtt.weekly).flat().map(r => r.date),
                ...monthLeaves.map(r => isoToDMY(r.date)),
                ...dayStatusRecords.filter(r => { const d = new Date(r.date + "T00:00:00"); return d.getFullYear() === attYear && d.getMonth() + 1 === attMon; }).map(r => isoToDMY(r.date)),
              ])).sort((a, b) => dmyToSortKey(a) - dmyToSortKey(b));
              const activeDate = allMonthDates.includes(attDate) ? attDate : allMonthDates[allMonthDates.length - 1] || "";
              return (
                <div className="flex gap-3 items-center mb-3 flex-wrap">
                  {weeklySubView === "daily" && allMonthDates.length > 0 && (
                    <>
                      <span className="text-xs text-gray-400">Date:</span>
                      <select value={activeDate} onChange={e => setAttDate(e.target.value)} className="px-2 py-1 border border-gray-200 rounded-lg text-sm">
                        {allMonthDates.map(d => <option key={d} value={d}>{d}</option>)}
                      </select>
                    </>
                  )}
                  <div className="flex bg-gray-100 rounded-lg p-0.5 ml-auto">
                    <button onClick={() => setWeeklySubView("daily")} className={`px-3 py-1 rounded-md text-xs font-medium ${weeklySubView === "daily" ? "bg-white shadow-sm" : "text-gray-500"}`}>Daily</button>
                    <button onClick={() => setWeeklySubView("summary")} className={`px-3 py-1 rounded-md text-xs font-medium ${weeklySubView === "summary" ? "bg-white shadow-sm" : "text-gray-500"}`}>Summary</button>
                  </div>
                </div>
              );
            })()}
            {modal === "weekly" && weeklySubView === "daily" && (() => {
              // Same union as the date-picker above — see comment there.
              const allMonthDates = Array.from(new Set([
                ...Object.values(curAtt.weekly).flat().map(r => r.date),
                ...monthLeaves.map(r => isoToDMY(r.date)),
                ...dayStatusRecords.filter(r => { const d = new Date(r.date + "T00:00:00"); return d.getFullYear() === attYear && d.getMonth() + 1 === attMon; }).map(r => isoToDMY(r.date)),
              ])).sort((a, b) => dmyToSortKey(a) - dmyToSortKey(b));
              const activeDate = allMonthDates.includes(attDate) ? attDate : allMonthDates[allMonthDates.length - 1] || "";
              const [ad, am, ay] = activeDate.split("/").map(Number);
              const activeDateISO = activeDate ? `${ay}-${String(am).padStart(2, "0")}-${String(ad).padStart(2, "0")}` : "";
              const dayRows = Object.values(curAtt.weekly).flat().filter(r => r.date === activeDate);
              const dayLeaves = allLeaves.filter(r => r.date === activeDateISO);
              const dayStatuses = dayStatusRecords.filter(r => r.date === activeDateISO);
              // Some people won't have a punch row at all that day (on leave / WFH the whole
              // day with nothing to clock) — still show them, with their attendance boxes blank.
              // Sorted alphabetically (not Set-insertion order) so the same name always lands
              // in the same spot and the grid reads like a roster, not a shuffled list.
              const allNames = Array.from(new Set([...dayRows.map(r => r.name), ...dayLeaves.map(r => r.person_name), ...dayStatuses.map(r => r.person_name)]))
                .sort((a, b) => a.localeCompare(b));
              const durLabel = { full: "Full Day", half_am: "AM", half_pm: "PM" };
              // One accent color per day so the card is scannable at a glance without reading
              // every badge — leave takes priority over WFH/Work Related, which takes priority
              // over an ordinary present day, which takes priority over no record at all.
              const statusAccent = (leave, wfh, workRelated, r) => {
                if (leave) return "from-amber-500 to-orange-400";
                if (wfh || workRelated) return "from-cyan-500 to-blue-400";
                if (r?.st === "absent") return "from-red-500 to-rose-400";
                if (r) return "from-emerald-500 to-green-400";
                return "from-gray-300 to-gray-200";
              };
              const remarkLine = (leave, wfh, workRelated) => {
                const parts = [];
                if (leave?.remark) parts.push(leave.remark);
                if (wfh?.remark) parts.push(wfh.remark);
                if (workRelated?.remark) parts.push(workRelated.remark);
                return parts.join(" · ");
              };
              return (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mb-2">
                  {allNames.map((name, i) => {
                    const r = dayRows.find(x => x.name === name);
                    const leave = dayLeaves.find(x => x.person_name === name);
                    const wfh = dayStatuses.find(x => x.person_name === name && x.status_type === "WFH");
                    const workRelated = dayStatuses.find(x => x.person_name === name && x.status_type === "WORK_RELATED");
                    const remark = remarkLine(leave, wfh, workRelated);
                    return (
                      <div key={i} className="bg-white rounded-xl overflow-hidden border border-gray-100 shadow-sm">
                        <div className={`h-1 bg-gradient-to-r ${statusAccent(leave, wfh, workRelated, r)}`} />
                        <div className="p-4">
                          <div className="flex items-center gap-3 mb-3 flex-wrap">
                            <div className="w-9 h-9 rounded-full flex items-center justify-center text-sm font-bold text-white bg-gradient-to-br from-blue-500 to-cyan-500 shrink-0">{name?.[0]}</div>
                            <div className="min-w-0">
                              <p className="text-sm font-semibold truncate">{name}</p>
                              <p className="text-[11px] text-gray-400">{activeDate}{r?.dp ? " · " + r.dp : ""}</p>
                            </div>
                            <div className="ml-auto flex flex-wrap gap-1 justify-end">
                              {r?.st === "absent" && !leave && !wfh && !workRelated && <span className="text-[10px] font-medium px-2 py-0.5 rounded-full bg-red-50 text-red-600">Absent</span>}
                              {r?.sh === "Out of Office" && <span className="text-[10px] font-medium px-2 py-0.5 rounded-full bg-violet-50 text-violet-600">Out of Office</span>}
                              {r?.sh === "In + Out of Office" && <span className="text-[10px] font-medium px-2 py-0.5 rounded-full bg-violet-50 text-violet-600">In + Out of Office</span>}
                              {r?.fl && <span title={r.fl} className="text-[10px] font-medium px-2 py-0.5 rounded-full bg-orange-50 text-orange-600">Check punch</span>}
                              {r?.rm && <span className={`text-[10px] font-medium px-2 py-0.5 rounded-full ${r.rm.toUpperCase().includes("WFH") ? "bg-blue-50 text-blue-600" : "bg-gray-100 text-gray-500"}`}>{r.rm}</span>}
                              {/* Admins can click straight into edit from the badge itself — this
                                  is the only place people actually look at a leave/WFH/Work Related
                                  entry after saving it, so it's also the most natural place to fix
                                  or remove one instead of having to hunt for it in another tab. */}
                              {leave && (
                                <span title={leave.remark || undefined} className={`inline-flex items-center gap-1.5 text-[10px] font-medium pl-2 pr-1 py-0.5 rounded-full ${LEAVE_TYPES[leave.leave_type]?.color || "bg-gray-100 text-gray-500"}`}>
                                  <span>{leave.leave_type} · {durLabel[leave.duration]}</span>
                                  {isAdmin && !leave.fromFile && (
                                    <span className="flex items-center gap-0.5">
                                      <button onClick={e => { e.stopPropagation(); editLeave(leave); }} className="w-4 h-4 flex items-center justify-center rounded hover:bg-black/10" title="Edit">✎</button>
                                      <button onClick={e => { e.stopPropagation(); deleteLeave(leave.id); }} className="w-4 h-4 flex items-center justify-center rounded hover:bg-black/10" title="Remove">✕</button>
                                    </span>
                                  )}
                                </span>
                              )}
                              {wfh && (
                                <span title={wfh.remark || undefined} className="inline-flex items-center gap-1.5 text-[10px] font-medium pl-2 pr-1 py-0.5 rounded-full bg-cyan-50 text-cyan-600">
                                  <span>WFH · {durLabel[wfh.duration]}</span>
                                  {isAdmin && (
                                    <span className="flex items-center gap-0.5">
                                      <button onClick={e => { e.stopPropagation(); editDayStatus(wfh); }} className="w-4 h-4 flex items-center justify-center rounded hover:bg-black/10" title="Edit">✎</button>
                                      <button onClick={e => { e.stopPropagation(); deleteDayStatus(wfh.id); }} className="w-4 h-4 flex items-center justify-center rounded hover:bg-black/10" title="Remove">✕</button>
                                    </span>
                                  )}
                                </span>
                              )}
                              {workRelated && (
                                <span title={workRelated.remark || undefined} className="inline-flex items-center gap-1.5 text-[10px] font-medium pl-2 pr-1 py-0.5 rounded-full bg-orange-50 text-orange-600">
                                  <span>Work Related · {durLabel[workRelated.duration]}</span>
                                  {isAdmin && (
                                    <span className="flex items-center gap-0.5">
                                      <button onClick={e => { e.stopPropagation(); editDayStatus(workRelated); }} className="w-4 h-4 flex items-center justify-center rounded hover:bg-black/10" title="Edit">✎</button>
                                      <button onClick={e => { e.stopPropagation(); deleteDayStatus(workRelated.id); }} className="w-4 h-4 flex items-center justify-center rounded hover:bg-black/10" title="Remove">✕</button>
                                    </span>
                                  )}
                                </span>
                              )}
                              {!leave && !wfh && !workRelated && !r && <span className="text-[10px] font-medium px-2 py-0.5 rounded-full bg-gray-100 text-gray-400">No record</span>}
                            </div>
                          </div>
                          <div className="grid grid-cols-3 gap-2 text-center">
                            <div className="bg-gray-50 rounded-lg py-2">
                              <p className="text-[10px] text-gray-400 uppercase">Clock In</p>
                              <p className="text-sm font-bold text-gray-800">{r?.ci || "—"}</p>
                            </div>
                            <div className="bg-gray-50 rounded-lg py-2">
                              <p className="text-[10px] text-gray-400 uppercase">Clock Out</p>
                              <p className="text-sm font-bold text-gray-800">{r?.co || "—"}</p>
                            </div>
                            <div className="bg-gray-50 rounded-lg py-2">
                              <p className="text-[10px] text-gray-400 uppercase">Hours</p>
                              <p className="text-sm font-bold text-blue-500">{r?.hrs || "—"}</p>
                            </div>
                          </div>
                          {/* The remark entered when Leave / WFH / Work Related was saved wasn't
                              shown anywhere on this card before — only the type + duration badge —
                              so a reason like "SchoolAdvisor shoot" was invisible unless you opened
                              the edit modal again. Now it's printed directly under the boxes. */}
                          {remark && (
                            <p className="text-[11px] text-gray-400 mt-2 truncate" title={remark}>📝 {remark}</p>
                          )}
                        </div>
                      </div>
                    );
                  })}
                  {allNames.length === 0 && <p className="col-span-2 text-center text-gray-300 italic py-8">No entries for this date</p>}
                </div>
              );
            })()}
            {modal !== "weekly" && (
            <div className="overflow-x-auto rounded-lg border border-gray-100">
              <table className="w-full text-sm">
                {modal === "late" && (
                  <>
                    <thead><tr className="bg-gray-50"><th className={thC}></th><th className={thC}>#</th><th className={thC}>Employee</th><th className={thCR}>Count</th></tr></thead>
                    <tbody>
                      {curAtt.late.map((e, i) => {
                        const isOpen = expandedAttPerson === "late|" + e.name;
                        return (
                          <Fragment key={i}>
                            <tr className="border-t border-gray-50 cursor-pointer hover:bg-gray-50" onClick={() => setExpandedAttPerson(isOpen ? null : "late|" + e.name)}>
                              <td className={tdC + " text-gray-300 w-4"}>{isOpen ? "▾" : "▸"}</td>
                              <td className={tdC + " font-semibold text-gray-300"}>{i + 1}</td>
                              <td className={tdC}>{e.name}</td>
                              <td className={tdCR + " font-semibold"}>{e.count}</td>
                            </tr>
                            {isOpen && (
                              <tr className="border-t border-gray-50 bg-gray-50/50">
                                <td colSpan={4} className="px-4 py-3">
                                  <p className="text-[11px] font-semibold text-gray-400 uppercase mb-2">When {e.name} clocked in late</p>
                                  <table className="w-full text-sm">
                                    <thead><tr className="text-left text-gray-400"><th className="pb-1 pr-4 font-medium">Date</th><th className="pb-1 font-medium">Clocked in at</th></tr></thead>
                                    <tbody>
                                      {(e.details || []).map((d, di) => (
                                        <tr key={di} className="border-t border-gray-100">
                                          <td className="py-1.5 pr-4 text-gray-600">{d.date}</td>
                                          <td className="py-1.5 font-medium text-red-500">{d.time}</td>
                                        </tr>
                                      ))}
                                      {(!e.details || e.details.length === 0) && (
                                        <tr><td colSpan={2} className="py-2 text-gray-300 italic">No per-day detail available for this upload</td></tr>
                                      )}
                                    </tbody>
                                  </table>
                                </td>
                              </tr>
                            )}
                          </Fragment>
                        );
                      })}
                    </tbody>
                  </>
                )}
                {modal === "short" && (
                  <>
                    <thead><tr className="bg-gray-50"><th className={thC}></th><th className={thC}>#</th><th className={thC}>Employee</th><th className={thCR}>Count</th></tr></thead>
                    <tbody>
                      {curAtt.short.map((e, i) => {
                        const isOpen = expandedAttPerson === "short|" + e.name;
                        return (
                          <Fragment key={i}>
                            <tr className="border-t border-gray-50 cursor-pointer hover:bg-gray-50" onClick={() => setExpandedAttPerson(isOpen ? null : "short|" + e.name)}>
                              <td className={tdC + " text-gray-300 w-4"}>{isOpen ? "▾" : "▸"}</td>
                              <td className={tdC + " font-semibold text-gray-300"}>{i + 1}</td>
                              <td className={tdC}>{e.name}</td>
                              <td className={tdCR + " font-semibold"}>{e.count}</td>
                            </tr>
                            {isOpen && (
                              <tr className="border-t border-gray-50 bg-gray-50/50">
                                <td colSpan={4} className="px-4 py-3">
                                  <p className="text-[11px] font-semibold text-gray-400 uppercase mb-2">{e.name}'s short days</p>
                                  <table className="w-full text-sm">
                                    <thead><tr className="text-left text-gray-400"><th className="pb-1 pr-4 font-medium">Date</th><th className="pb-1 pr-4 font-medium">Clock In</th><th className="pb-1 pr-4 font-medium">Clock Out</th><th className="pb-1 font-medium">Hours</th></tr></thead>
                                    <tbody>
                                      {(e.details || []).map((d, di) => (
                                        <tr key={di} className="border-t border-gray-100">
                                          <td className="py-1.5 pr-4 text-gray-600">{d.date}</td>
                                          <td className="py-1.5 pr-4 text-gray-500">{d.ci}</td>
                                          <td className="py-1.5 pr-4 text-gray-500">{d.co}</td>
                                          <td className="py-1.5 font-medium text-amber-600">{d.hrs}</td>
                                        </tr>
                                      ))}
                                      {(!e.details || e.details.length === 0) && (
                                        <tr><td colSpan={4} className="py-2 text-gray-300 italic">No per-day detail available for this upload</td></tr>
                                      )}
                                    </tbody>
                                  </table>
                                </td>
                              </tr>
                            )}
                          </Fragment>
                        );
                      })}
                    </tbody>
                  </>
                )}
                {modal === "sle" && (
                  <>
                    <thead><tr className="bg-gray-50"><th className={thC}></th><th className={thC}>#</th><th className={thC}>Employee</th><th className={thC}>Breakdown</th><th className={thCR}>Total</th></tr></thead>
                    <tbody>
                      {sleFromRecords.map((e, i) => {
                        const isOpen = expandedAttPerson === "sle|" + e.name;
                        const durLabel = { full: "Full Day", half_am: "Half Day (AM)", half_pm: "Half Day (PM)" };
                        return (
                          <Fragment key={i}>
                            <tr className="border-t border-gray-50 cursor-pointer hover:bg-gray-50" onClick={() => setExpandedAttPerson(isOpen ? null : "sle|" + e.name)}>
                              <td className={tdC + " text-gray-300 w-4"}>{isOpen ? "▾" : "▸"}</td>
                              <td className={tdC + " font-semibold text-gray-300"}>{i + 1}</td>
                              <td className={tdC}>{e.name}</td>
                              <td className={tdC}>
                                <div className="flex flex-wrap gap-1">
                                  {Object.entries(e.counts).map(([t, c]) => (
                                    <span key={t} className={`text-[10px] font-medium px-1.5 py-0.5 rounded ${LEAVE_TYPES[t]?.color || "bg-gray-100 text-gray-500"}`}>{t}: {c}</span>
                                  ))}
                                </div>
                              </td>
                              <td className={tdCR + " font-semibold"}>{e.total}</td>
                            </tr>
                            {isOpen && (
                              <tr className="border-t border-gray-50 bg-gray-50/50">
                                <td colSpan={5} className="px-4 py-3">
                                  <p className="text-[11px] font-semibold text-gray-400 uppercase mb-2">{e.name}'s leave this month</p>
                                  <table className="w-full text-sm">
                                    <thead><tr className="text-left text-gray-400"><th className="pb-1 pr-4 font-medium">Date</th><th className="pb-1 pr-4 font-medium">Type</th><th className="pb-1 pr-4 font-medium">Duration</th><th className="pb-1 pr-4 font-medium">Remark</th><th className="pb-1"></th></tr></thead>
                                    <tbody>
                                      {e.details.sort((a, b) => a.date.localeCompare(b.date)).map(d => (
                                        <tr key={d.id} className="border-t border-gray-100">
                                          <td className="py-1.5 pr-4 text-gray-600">{d.date}</td>
                                          <td className="py-1.5 pr-4"><span className={`font-medium px-2 py-0.5 rounded-full text-xs ${LEAVE_TYPES[d.leave_type]?.color || "bg-gray-100 text-gray-500"}`}>{d.leave_type}</span></td>
                                          <td className="py-1.5 pr-4 text-gray-500">{durLabel[d.duration] || d.duration}</td>
                                          <td className="py-1.5 pr-4 text-gray-500">{d.remark || "—"}</td>
                                          <td className="py-1.5 text-right whitespace-nowrap">{isAdmin && <><button onClick={() => editLeave(d)} className="text-gray-400 hover:text-gray-700 text-sm px-1.5 py-0.5 rounded hover:bg-gray-100" title="Edit">✎</button><button onClick={() => deleteLeave(d.id)} className="text-red-400 hover:text-red-600 text-sm px-1.5 py-0.5 rounded hover:bg-red-50" title="Remove">✕</button></>}</td>
                                        </tr>
                                      ))}
                                    </tbody>
                                  </table>
                                </td>
                              </tr>
                            )}
                          </Fragment>
                        );
                      })}
                      {sleFromRecords.length === 0 && (
                        <tr><td colSpan={5} className="py-6 text-center text-gray-300 italic">No leave recorded for this month yet — use "+ Update Leave" to add some.</td></tr>
                      )}
                    </tbody>
                  </>
                )}
              </table>
            </div>
            )}
            {modal === "weekly" && weeklySubView === "summary" && (
            <div className="overflow-x-auto rounded-lg border border-gray-100">
              <table className="w-full text-sm">
                {(() => {
                  // Replaced the old aggregated-hours table (days present, total/avg hours)
                  // with a plain date-wise log: one row per person per day that had anything
                  // to report, its status, and the remark if any — this is what was actually
                  // asked for ("name, dates - present or wfh or work related, in a table"),
                  // and it sources leave/WFH/Work Related directly from the records rather
                  // than from the punch-date list, so an entry always shows up here even on
                  // a day nobody happened to clock in.
                  const durLabel = { full: "Full Day", half_am: "AM", half_pm: "PM" };
                  const monthDayStatuses = dayStatusRecords.filter(r => {
                    const d = new Date(r.date + "T00:00:00");
                    return d.getFullYear() === attYear && d.getMonth() + 1 === attMon;
                  });
                  const byKey = {};
                  const ensure = (date, name) => {
                    const k = date + "|" + name;
                    if (!byKey[k]) byKey[k] = { date, name, tags: [], remarks: [], present: false };
                    return byKey[k];
                  };
                  Object.values(curAtt.weekly).flat().forEach(r => {
                    const e = ensure(r.date, r.name);
                    e.present = r.st !== "absent" && r.st !== "leave"; e.absent = r.st === "absent"; e.ci = r.ci; e.co = r.co; e.hrs = r.hrs; e.dp = r.dp;
                  });
                  monthLeaves.forEach(r => {
                    const e = ensure(isoToDMY(r.date), r.person_name);
                    e.tags.push({ text: `${r.leave_type} · ${durLabel[r.duration]}`, color: LEAVE_TYPES[r.leave_type]?.color || "bg-gray-100 text-gray-500", kind: "leave", record: r });
                    if (r.remark) e.remarks.push(r.remark);
                  });
                  monthDayStatuses.forEach(r => {
                    const e = ensure(isoToDMY(r.date), r.person_name);
                    const isWfh = r.status_type === "WFH";
                    e.tags.push({ text: `${isWfh ? "WFH" : "Work Related"} · ${durLabel[r.duration]}`, color: isWfh ? "bg-cyan-50 text-cyan-600" : "bg-orange-50 text-orange-600", kind: "daystatus", record: r });
                    if (r.remark) e.remarks.push(r.remark);
                  });
                  const entries = Object.values(byKey).sort((a, b) => dmyToSortKey(a.date) - dmyToSortKey(b.date) || a.name.localeCompare(b.name));
                  return (
                    <>
                      <thead><tr className="bg-gray-50">{["Date","Name","Clock In","Clock Out","Hours","Status","Remark"].map(h => <th key={h} className={thC}>{h}</th>)}</tr></thead>
                      <tbody>
                        {entries.map((e, i) => {
                          const remarkText = e.remarks.join(" · ");
                          return (
                            <tr key={i} className="border-t border-gray-50">
                              <td className={tdC + " text-gray-500 whitespace-nowrap"}>{e.date}</td>
                              <td className={tdC + " font-medium"}>{e.name}</td>
                              {/* Clock in/out/hours are their own columns now (not folded into a
                                  "Present" status chip) — a half-day leave or Work Related entry
                                  still has a real punch for the half of the day they were in, and
                                  that was getting dropped because the old "Present" chip only
                                  showed up when it was the ONLY thing that day. */}
                              <td className={tdC + " text-gray-600"}>{e.ci || "—"}</td>
                              <td className={tdC + " text-gray-600"}>{e.co || "—"}</td>
                              <td className={tdC + " font-medium text-blue-500"}>{e.hrs || "—"}</td>
                              <td className={tdC}>
                                <div className="flex flex-wrap gap-1 items-center">
                                  {e.tags.map((t, ti) => (
                                    <span key={ti} className={`inline-flex items-center gap-1.5 text-[10px] font-medium pl-2 pr-1 py-0.5 rounded-full ${t.color}`}>
                                      <span>{t.text}</span>
                                      {isAdmin && !t.record.fromFile && (
                                        <span className="flex items-center gap-0.5">
                                          <button onClick={() => t.kind === "leave" ? editLeave(t.record) : editDayStatus(t.record)} className="w-4 h-4 flex items-center justify-center rounded hover:bg-black/10" title="Edit">✎</button>
                                          <button onClick={() => t.kind === "leave" ? deleteLeave(t.record.id) : deleteDayStatus(t.record.id)} className="w-4 h-4 flex items-center justify-center rounded hover:bg-black/10" title="Remove">✕</button>
                                        </span>
                                      )}
                                    </span>
                                  ))}
                                  {e.present && <span className="text-[10px] font-medium px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-600">Present</span>}
                                  {e.absent && !e.tags.length && <span className="text-[10px] font-medium px-2 py-0.5 rounded-full bg-red-50 text-red-600">Absent</span>}
                                  {!e.tags.length && !e.present && !e.absent && <span className="text-gray-300">—</span>}
                                </div>
                              </td>
                              <td className={tdC + " text-gray-400 max-w-[220px] truncate"} title={remarkText || undefined}>{remarkText || "—"}</td>
                            </tr>
                          );
                        })}
                        {entries.length === 0 && <tr><td colSpan={7} className="py-6 text-center text-gray-300 italic">No data for this month</td></tr>}
                      </tbody>
                    </>
                  );
                })()}
              </table>
            </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

const thC = "px-3 py-2.5 text-left text-[11px] font-semibold text-gray-400 uppercase tracking-wide";
const thCR = thC + " text-right";
const tdC = "px-3 py-2";
const tdCR = tdC + " text-right";

// Links straight into the real, live Google Drive folders (not copies) — any file the team
// adds/renames/removes in Drive shows up automatically, no re-sync needed.
const RESOURCE_FOLDERS = [
  { category: "SOP", name: "All SOPs", url: "https://drive.google.com/drive/folders/1fSPUyBligt4ckUWx24bL_5nZH-28hydl" },
  { category: "SOP", name: "Probationary Evaluation", url: "https://drive.google.com/drive/folders/1SBEqMf0-RCpgMooMVVWJiTGcYxCE4sXg" },
  { category: "SOP", name: "Expats", url: "https://drive.google.com/drive/folders/18xd_G4l-dbYxylR0asPQS4nZIxryOYvZ" },
  { category: "SOP", name: "Onboarding", url: "https://drive.google.com/drive/folders/1yRLIuWxmAdPQ1vMM3sHez0m8_VODGSjc" },
  { category: "SOP", name: "Offer For Hire", url: "https://drive.google.com/drive/folders/136tnNL-HGcAFC71qOBHwiW4hU8Ep7VRE" },
  { category: "SOP", name: "Sourcing & Screening", url: "https://drive.google.com/drive/folders/1t-VK0ydi-dL-gGQCI2ZqZHyKCk8KK0fa" },
  { category: "Template", name: "All Templates", url: "https://drive.google.com/drive/folders/1Bwq2D8Fuqwu_WgZI8RfvnE84o7deUkXV" },
  { category: "Template", name: "Acceptance of Resignation", url: "https://drive.google.com/drive/folders/1ctox7TYBzHz6UqumjoNjJb1j47h8AdLx" },
  { category: "Template", name: "LOA / Renewal / Confirmation", url: "https://drive.google.com/drive/folders/1BNElr2sOQw_twnmorBypjXyEBA_MHmMr" },
  { category: "Template", name: "Interview Sheet", url: "https://drive.google.com/drive/folders/1AHdlKC80OEaruxYwM1YxjDnVOU9MCxz1" },
  { category: "Template", name: "Onboarding Related Docs", url: "https://drive.google.com/drive/folders/1t6UWTJHbL5YV1y1B80xJ2ttPmSA_7XO_" },
  { category: "Template", name: "Promotion & Salary Revision", url: "https://drive.google.com/drive/folders/1Zjx4uMcTW_H2VK5x4J3qBYLAqD1bAHg_" },
  { category: "Template", name: "Interview Record & Hiring Recommendations", url: "https://drive.google.com/drive/folders/1p_fk4shfmSlj7r96sjglP1DrP2ffP4n8" },
  { category: "Template", name: "Probation Assessment", url: "https://drive.google.com/drive/folders/1G3a5DCDZWXVo9t8gZny8TmYjlRv9A1PF" },
];

function ResourceLibrary() {
  const [search, setSearch] = useState("");
  const q = search.trim().toLowerCase();
  const filtered = q ? RESOURCE_FOLDERS.filter(f => f.name.toLowerCase().includes(q)) : RESOURCE_FOLDERS;

  function renderSection(title, category) {
    const items = filtered.filter(f => f.category === category);
    if (items.length === 0) return null;
    return (
      <div className="mb-4">
        <p className="text-xs font-semibold text-gray-500 uppercase mb-2">{title}</p>
        <div className="bg-white rounded-lg border border-gray-100 divide-y divide-gray-50">
          {items.map((f, i) => (
            <a key={i} href={f.url} target="_blank" rel="noopener noreferrer"
              className="flex items-center gap-2 px-3 py-2.5 text-sm hover:bg-gray-50">
              <span className="shrink-0">📁</span>
              <span className="flex-1 min-w-0 truncate text-gray-700">{f.name}</span>
              <span className="text-gray-300 text-xs shrink-0">Open in Drive →</span>
            </a>
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="mt-2">
      <h3 className="text-sm font-semibold mb-3">Templates &amp; SOPs</h3>
      <input value={search} onChange={e => setSearch(e.target.value)} placeholder="Search folders..."
        className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm mb-3" />
      {renderSection("SOPs", "SOP")}
      {renderSection("Templates", "Template")}
      {filtered.length === 0 && <p className="text-sm text-gray-300 text-center py-6">No folders match your search</p>}
    </div>
  );
}

// Links to each team's live KPI package folder in Drive — every member's individual KPI
// scoring sheets, targets, revenue data, and monthly source docs live inside. Since these
// point straight at Drive (not copies), whatever gets added each month just shows up —
// nothing here needs to be re-synced or re-uploaded.
const KPI_PACKAGE_FOLDERS = [
  { name: "Account Managers", url: "https://drive.google.com/drive/folders/1_f9cPXG3KujNtXP3LvzUg84CwQscm-T_", live: true, emoji: "\ud83d\udcbc", gradient: "from-fuchsia-500 to-pink-600" },
  { name: "Content Curation Team", url: "https://drive.google.com/drive/folders/1EUFh1vrkQaaPxeCmO3et51PJInAI16We", live: true, emoji: "\ud83d\udcdd", gradient: "from-emerald-500 to-teal-600" },
  { name: "Design Team", url: "https://drive.google.com/drive/folders/1I6X5X31LmJuRXULDAqNhJdnMr9nJtWuO", live: true, emoji: "\ud83c\udfa8", gradient: "from-indigo-500 to-purple-600" },
  { name: "Operations", url: "https://drive.google.com/drive/folders/1x-paz_jOw2J0uh_3SRnoWHMTEaODN2tv", emoji: "\u2699\ufe0f", gradient: "from-slate-500 to-slate-700" },
  { name: "Sales Team", url: "https://drive.google.com/drive/folders/1Qsqf1BhS9tO8pf-nxPfkygmiHVVnqC-T", emoji: "\ud83d\udcc8", gradient: "from-violet-500 to-purple-600" },
  { name: "Social Team", url: "https://drive.google.com/drive/folders/1zb8vnZ7ikSIS88bGMK3pBuJ_u0Yej8mi", emoji: "\ud83d\udcf1", gradient: "from-amber-400 to-orange-500" },
  { name: "Tech Team", url: "https://drive.google.com/drive/folders/1bOQ8vVrbNWG-YpNXcbvpnzxh2KsLwFQp", emoji: "\ud83d\udcbb", gradient: "from-cyan-500 to-blue-600" },
  { name: "Video Team", url: "https://drive.google.com/drive/folders/1HRCjmkjr2DESfQEOanf5tfWF4Ij-PiMJ", live: true, emoji: "\ud83c\udfa5", gradient: "from-blue-500 to-cyan-500" },
  { name: "Edunexa", url: "https://drive.google.com/drive/folders/1-w4pfSZVErco_3xbI21eL5utU94GaLOw", live: true, emoji: "\ud83e\udd16", gradient: "from-rose-500 to-red-600" },
];

const MONTH_ORDER = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

// Score -> a tier color, so a strong month reads as a strong month at a glance.
function scoreTier(scoreStr) {
  const n = parseFloat(String(scoreStr).replace(/[^0-9.-]/g, ""));
  if (isNaN(n)) return { bg: "bg-gray-100", text: "text-gray-600", ring: "ring-gray-200" };
  if (n >= 90) return { bg: "bg-emerald-50", text: "text-emerald-700", ring: "ring-emerald-200" };
  if (n >= 70) return { bg: "bg-blue-50", text: "text-blue-700", ring: "ring-blue-200" };
  if (n >= 50) return { bg: "bg-amber-50", text: "text-amber-700", ring: "ring-amber-200" };
  return { bg: "bg-red-50", text: "text-red-700", ring: "ring-red-200" };
}

function initials(name) {
  return (name || "?").trim().split(/\s+/).slice(0, 2).map(w => w[0]?.toUpperCase()).join("");
}

// Default to whichever month actually has the most real data, not just the chronologically
// latest one mentioned anywhere — a single person's stray leftover column for an odd month
// shouldn't make the whole team's default view look empty.
function pickDefaultMonth(people, allMonths) {
  let best = null, bestCount = -1;
  for (const month of allMonths) {
    const count = people.filter(p => p.months.some(m => m.month === month && (m.score || m.note))).length;
    if (count > bestCount) { bestCount = count; best = month; }
  }
  return best || allMonths[allMonths.length - 1] || null;
}

// A team whose live scores are built — click it and see each person's name + current KPI
// score, pulled straight from their real scoring sheet (or a maintained summary sheet).
function TeamPeopleCards({ team, folderUrl, gradient }) {
  const [people, setPeople] = useState(null); // null = loading
  const [error, setError] = useState(null);
  const [debug, setDebug] = useState(null);
  const [selectedMonth, setSelectedMonth] = useState(null);
  const [expanded, setExpanded] = useState(null); // name of the person whose breakdown is open

  useEffect(() => {
    let cancelled = false;
    setPeople(null);
    setError(null);
    setDebug(null);
    setSelectedMonth(null);
    fetch(`/api/kpi-packages?team=${encodeURIComponent(team)}`, { cache: "no-store" })
      .then(r => r.json())
      .then(data => {
        if (cancelled) return;
        if (data.status === "ok") {
          setPeople(data.people);
          if (data.debug) setDebug(data.debug);
          const allMonths = Array.from(new Set(data.people.flatMap(p => p.months.map(m => m.month))))
            .sort((a, b) => MONTH_ORDER.indexOf(a) - MONTH_ORDER.indexOf(b));
          setSelectedMonth(pickDefaultMonth(data.people, allMonths));
        } else setError(data.error || "Could not load live scores");
      })
      .catch(e => { if (!cancelled) setError(e.message); });
    return () => { cancelled = true; };
  }, [team]);

  const allMonths = people ? Array.from(new Set(people.flatMap(p => p.months.map(m => m.month))))
    .sort((a, b) => MONTH_ORDER.indexOf(a) - MONTH_ORDER.indexOf(b)) : [];

  return (
    <div className="mt-4">
      {people === null && !error && (
        <div className="flex items-center gap-2 py-4 text-xs text-gray-400">
          <span className="w-3 h-3 border-2 border-gray-300 border-t-transparent rounded-full animate-spin"></span>
          Loading live scores…
        </div>
      )}
      {error && <p className="text-xs text-red-400 py-3">Couldn't load live scores: {error}</p>}
      {people && people.length === 0 && (
        <div className="py-3">
          <p className="text-xs text-gray-300 mb-2">No individual sheets found for this team.</p>
          {debug && (
            <div className="bg-gray-50 rounded-lg p-2 space-y-1">
              {debug.map((d, i) => (
                <p key={i} className="text-[10px] text-gray-400 font-mono break-all">
                  {d.folderId}: {d.error ? `error — ${d.error}` : `${d.filesFound} file(s) found${d.names.length ? " (" + d.names.join(", ") + ")" : ""}`}
                </p>
              ))}
            </div>
          )}
        </div>
      )}
      {people && people.length > 0 && (
        <>
          {allMonths.length > 0 && (
            <select value={selectedMonth || ""} onChange={e => setSelectedMonth(e.target.value)}
              className="text-xs font-medium px-3 py-1.5 border border-gray-200 rounded-full mb-3 bg-white shadow-sm">
              {allMonths.map(m => <option key={m} value={m}>{m}</option>)}
            </select>
          )}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            {people.map((p, i) => {
              const entry = p.months.find(m => m.month === selectedMonth);
              const tier = entry?.score ? scoreTier(entry.score) : null;
              const isOpen = expanded === p.name;
              const hasBreakdown = entry?.breakdown && entry.breakdown.length > 0;
              return (
                <div key={i} className={`bg-white rounded-xl border ${tier ? `ring-1 ${tier.ring} border-transparent` : "border-gray-100"} overflow-hidden ${hasBreakdown ? "sm:col-span-2" : ""}`}>
                  <button onClick={() => hasBreakdown && setExpanded(isOpen ? null : p.name)}
                    className={`w-full flex items-center gap-3 px-3 py-2.5 text-sm text-left ${hasBreakdown ? "hover:bg-gray-50" : ""}`}>
                    <div className={`w-9 h-9 shrink-0 rounded-full bg-gradient-to-br ${gradient} flex items-center justify-center text-white text-xs font-bold`}>
                      {initials(p.name)}
                    </div>
                    <div className="flex-1 min-w-0">
                      <p className="font-medium text-gray-800 truncate">{p.name}</p>
                      {entry?.note ? (
                        <p className="text-[11px] text-gray-400 truncate" title={entry.note}>{entry.note}</p>
                      ) : (
                        <p className="text-[11px] text-gray-400">{selectedMonth || "—"}{hasBreakdown ? ` · ${isOpen ? "hide" : "show"} breakdown` : ""}</p>
                      )}
                      {p.months.length === 0 && p.debug && (
                        <p className="text-[10px] text-red-400 font-mono truncate" title={JSON.stringify(p.debug)}>
                          debug: tabs={p.debug.allTabs?.join(", ")} · matched={p.debug.matchedTabs?.join(", ") || "none"}{p.debug.perTab?.[0]?.issue ? ` · ${p.debug.perTab[0].issue}` : ""}
                        </p>
                      )}
                      {p.error && (
                        <p className="text-[10px] text-red-500 font-mono truncate" title={p.error}>error: {p.error}</p>
                      )}
                    </div>
                    {!entry || (!entry.score && !entry.note) ? (
                      <span className="text-[11px] text-gray-300 shrink-0">No data</span>
                    ) : entry.score ? (
                      <span className={`shrink-0 text-sm font-bold px-2.5 py-1 rounded-lg ${tier.bg} ${tier.text}`}>
                        {entry.score}
                        {entry.flagged && <span className="block text-[9px] font-normal text-red-500 -mt-0.5">⚠ check sheet</span>}
                      </span>
                    ) : (
                      <span className="text-[11px] font-medium text-amber-600 bg-amber-50 px-2 py-0.5 rounded-lg shrink-0">Pending</span>
                    )}
                  </button>
                  {isOpen && hasBreakdown && (
                    <div className="px-3 pb-3">
                      <div className="overflow-x-auto rounded-lg border border-gray-100">
                        <table className="w-full text-xs">
                          <thead>
                            <tr className="bg-gray-50 border-b border-gray-100">
                              <th className="text-left px-2.5 py-1.5 font-semibold text-gray-400 uppercase text-[10px]">Category</th>
                              <th className="text-right px-2.5 py-1.5 font-semibold text-gray-400 uppercase text-[10px]">Weightage</th>
                              <th className="text-right px-2.5 py-1.5 font-semibold text-gray-400 uppercase text-[10px]">Score</th>
                              <th className="text-right px-2.5 py-1.5 font-semibold text-gray-400 uppercase text-[10px]">Weighted</th>
                            </tr>
                          </thead>
                          <tbody>
                            {entry.breakdown.map((b, bi) => (
                              <tr key={bi} className="border-b border-gray-50 last:border-0">
                                <td className="px-2.5 py-1.5 text-gray-700">{b.category}</td>
                                <td className="px-2.5 py-1.5 text-right text-gray-500">{b.weightage}</td>
                                <td className="px-2.5 py-1.5 text-right text-gray-500">{b.scoreAchieved || "—"}</td>
                                <td className="px-2.5 py-1.5 text-right font-semibold text-gray-800">{b.weightedScore || "—"}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                      <a href={p.sheetUrl} target="_blank" rel="noopener noreferrer" className="inline-block text-[11px] text-blue-500 hover:text-blue-700 mt-2">Open {p.name}'s sheet →</a>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </>
      )}
      <a href={folderUrl} target="_blank" rel="noopener noreferrer" className="inline-block text-[11px] text-gray-400 hover:text-gray-600 mt-3">Open team folder in Drive →</a>
    </div>
  );
}

function TeamKpiPackages() {
  const [search, setSearch] = useState("");
  const [openTeam, setOpenTeam] = useState(null);
  const q = search.trim().toLowerCase();
  const filtered = q ? KPI_PACKAGE_FOLDERS.filter(f => f.name.toLowerCase().includes(q)) : KPI_PACKAGE_FOLDERS;

  return (
    <>
      <h1 className="text-xl font-semibold mb-1">Overall KPI</h1>
      <p className="text-sm text-gray-400 mb-5">Team-by-team, live from each person's real KPI scoring sheet.</p>
      <input value={search} onChange={e => setSearch(e.target.value)} placeholder="Search teams..."
        className="w-full px-4 py-2.5 border border-gray-200 rounded-xl text-sm mb-5 focus:outline-none focus:border-gray-400" />
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {filtered.map((f, i) => {
          const isOpen = openTeam === f.name;
          return (
            <div key={i} className={`bg-white rounded-2xl border border-gray-100 overflow-hidden shadow-sm hover:shadow-lg transition-shadow ${isOpen ? "md:col-span-2" : ""}`}>
              <button onClick={() => setOpenTeam(isOpen ? null : f.name)}
                className={`w-full flex items-center justify-between text-left px-5 py-4 bg-gradient-to-r ${f.gradient} text-white`}>
                <span className="flex items-center gap-2.5">
                  <span className="text-xl">{f.emoji}</span>
                  <span className="text-base font-bold">{f.name}</span>
                </span>
                {f.live ? (
                  <span className="text-[10px] font-semibold text-white bg-white/25 px-2.5 py-1 rounded-full flex items-center gap-1">● Live <span className="text-xs">{isOpen ? "▲" : "▼"}</span></span>
                ) : (
                  <span className="text-white/70 text-sm">{isOpen ? "▲" : "▼"}</span>
                )}
              </button>
              {isOpen && (
                <div className="px-5 pb-5">
                  {f.live
                    ? <TeamPeopleCards team={f.name} folderUrl={f.url} gradient={f.gradient} />
                    : <div className="mt-4">
                        <p className="text-xs text-gray-400 mb-2">Live scores for this team aren't built yet — for now, browse the sheets directly.</p>
                        <a href={f.url} target="_blank" rel="noopener noreferrer" className="text-xs text-blue-500 hover:text-blue-700">Open team folder in Drive →</a>
                      </div>
                  }
                </div>
              )}
            </div>
          );
        })}
        {filtered.length === 0 && <p className="text-sm text-gray-300 text-center py-6 col-span-2">No teams match your search</p>}
      </div>
    </>
  );
}

// ===== ADMIN PANEL =====
function AdminPanel({ user, onDataUpdated }) {
  const [users, setUsers] = useState([]);
  const [attStatus, setAttStatus] = useState(null);
  const [recording, setRecording] = useState(false);
  const [pendingAtt, setPendingAtt] = useState(null);

  useEffect(() => { loadUsers(); }, []);

  async function loadUsers() {
    const { data } = await supabase.from("profiles").select("*").order("created_at");
    if (data) setUsers(data);
  }

  async function updateRole(userId, newRole) {
    await supabase.from("profiles").update({ role: newRole }).eq("id", userId);
    loadUsers();
  }

  async function removeUser(email) {
    await supabase.from("profiles").delete().eq("email", email.toLowerCase());
    loadUsers();
  }

  function handleAttFile(e) {
    const fl = e.target.files; if (!fl || !fl.length) return;
    parseAttendanceFiles(fl).then(result => { setPendingAtt(result); setAttStatus({ ok: true, msg: `${result.count} records (${result.monthLabel})` }); })
      .catch(err => setAttStatus({ ok: false, msg: err.message }));
  }

  async function recordAtt() {
    if (!pendingAtt) return; setRecording(true);
    await saveAttendanceMerged(pendingAtt, user.id);
    setPendingAtt(null); setAttStatus(null); setRecording(false); onDataUpdated();
  }

  return (
    <>
      <h1 className="text-xl font-semibold mb-1">Admin</h1>
      <p className="text-sm text-gray-400 mb-6">Manage team access and upload data</p>

      {/* Users */}
      <div className="bg-gray-50 rounded-xl p-5 border border-gray-100 mb-5">
        <h3 className="text-sm font-semibold mb-1">Team access</h3>
        <p className="text-xs text-gray-400 mb-4">People sign in with Google. Set their role to approve access.</p>
        <div className="space-y-1.5">
          {users.map(u => (
            <div key={u.id} className="flex justify-between items-center px-3 py-2 bg-white rounded-lg text-sm border border-gray-100">
              <div className="flex items-center gap-2">
                <div className="w-6 h-6 rounded-full bg-gray-200 flex items-center justify-center text-[10px] font-semibold">{u.email?.[0]?.toUpperCase()}</div>
                <span className="text-sm">{u.email}</span>
                {u.role === "pending" && <span className="text-[10px] bg-amber-50 text-amber-600 px-1.5 py-0.5 rounded font-medium border border-amber-200">needs approval</span>}
              </div>
              <div className="flex items-center gap-2">
                <select value={u.role} onChange={e => updateRole(u.id, e.target.value)}
                  className={`text-xs font-medium px-2 py-1 rounded-md border-0 cursor-pointer ${u.role === "admin" ? "bg-blue-50 text-blue-600" : u.role === "pending" ? "bg-amber-50 text-amber-600" : "bg-gray-100 text-gray-500"}`}>
                  <option value="pending">Pending</option><option value="viewer">Viewer</option><option value="admin">Admin</option>
                </select>
                {u.id !== user.id && <button onClick={() => removeUser(u.email)} className="text-xs text-red-400 hover:text-red-600">Remove</button>}
              </div>
            </div>
          ))}
          {users.length === 0 && <p className="text-sm text-gray-300 text-center py-4">No users yet. Share your dashboard URL for people to sign in.</p>}
        </div>
      </div>

      {/* Attendance upload */}
      <div className="mb-5">
        <label className="block cursor-pointer">
          <div className={`border-2 border-dashed rounded-xl p-6 text-center transition-all ${attStatus?.ok ? "border-green-400 bg-green-50" : "border-gray-200 bg-gray-50 hover:border-gray-300"}`}>
            <div className={`text-xl mb-1 ${attStatus?.ok ? "text-green-500" : "text-gray-300"}`}>{attStatus?.ok ? "✓" : "📅"}</div>
            <div className={`text-sm font-medium ${attStatus?.ok ? "text-green-600" : "text-gray-500"}`}>{attStatus?.msg || "Upload attendance file"}</div>
            <div className="text-xs text-gray-400 mt-1">Excel, CSV, PDF, ODS</div>
          </div>
          <input type="file" accept=".xlsx,.xls,.csv,.tsv,.ods,.pdf" multiple onChange={handleAttFile} className="hidden" />
        </label>
        {pendingAtt && <button onClick={recordAtt} disabled={recording} className="mt-2 w-full py-2.5 bg-gray-900 text-white text-sm font-medium rounded-xl disabled:opacity-50">{recording ? "Recording..." : "Record"}</button>}
      </div>

      <ResourceLibrary />

      <DataManager onDataUpdated={onDataUpdated} userId={user.id} />
    </>
  );
}

// Lets an admin see every recorded Attendance month and every Weekly KPI entry individually,
// and pick exactly what to delete instead of only having an all-or-nothing wipe.
// Teams with a live sheet feed — nothing in Admin needs to manage their KPI entries,
// since any stored record here is stale and has no effect on what the KPI page shows.
const LIVE_COVERED_TEAMS = new Set(["Content", "Video", "Design"]);

function DataManager({ onDataUpdated, userId }) {
  const [attRecords, setAttRecords] = useState([]);
  const [kpiRowId, setKpiRowId] = useState(null);
  const [kpiEntries, setKpiEntries] = useState([]); // each carries its original array index as `idx`
  const [selectedKpi, setSelectedKpi] = useState(new Set());
  const [loading, setLoading] = useState(true);

  useEffect(() => { load(); }, []);

  async function load() {
    setLoading(true);
    const { data: att } = await supabase.from("attendance_records").select("id, month_key, month_label").order("month_key", { ascending: false });
    if (att) setAttRecords(att);
    const { data: kpiRows } = await supabase.from("weekly_kpi").select("*").order("uploaded_at", { ascending: false }).limit(1);
    if (kpiRows?.length) {
      setKpiRowId(kpiRows[0].id);
      setKpiEntries((kpiRows[0].data?.entries || []).map((e, idx) => ({ ...e, idx })).filter(e => !LIVE_COVERED_TEAMS.has(e.team)));
    } else { setKpiRowId(null); setKpiEntries([]); }
    setSelectedKpi(new Set());
    setLoading(false);
  }

  async function deleteAttendance(id) {
    if (!confirm("Delete this attendance month?")) return;
    setAttRecords(prev => prev.filter(r => r.id !== id));
    await supabase.from("attendance_records").delete().eq("id", id);
    onDataUpdated();
  }

  // Rewrites the whole weekly_kpi row from what's left. Note: since Content/Video/Design
  // entries are filtered out of view above, saving here also drops any of those from storage
  // as a side effect — harmless, since that data is never read (live always wins for those teams).
  async function saveKpiEntries(remaining) {
    await supabase.from("weekly_kpi").delete().neq("id", "00000000-0000-0000-0000-000000000000");
    if (remaining.length) await supabase.from("weekly_kpi").insert({ data: { entries: remaining.map(({ idx, ...rest }) => rest) }, uploaded_by: userId });
    onDataUpdated();
  }

  async function deleteKpiEntry(idx) {
    const remaining = kpiEntries.filter(e => e.idx !== idx);
    setKpiEntries(remaining.map((e, i) => ({ ...e, idx: i })));
    setSelectedKpi(prev => { const next = new Set(prev); next.delete(idx); return next; });
    await saveKpiEntries(remaining);
  }

  async function deleteSelectedKpi() {
    if (!selectedKpi.size) return;
    if (!confirm(`Delete ${selectedKpi.size} selected KPI entr${selectedKpi.size === 1 ? "y" : "ies"}?`)) return;
    const remaining = kpiEntries.filter(e => !selectedKpi.has(e.idx));
    setKpiEntries(remaining.map((e, i) => ({ ...e, idx: i })));
    setSelectedKpi(new Set());
    await saveKpiEntries(remaining);
  }

  async function deleteKpiGroup(month, week) {
    if (!confirm(`Delete all KPI entries for ${month} W${week}?`)) return;
    const remaining = kpiEntries.filter(e => !(e.month === month && String(e.week) === String(week)));
    setKpiEntries(remaining.map((e, i) => ({ ...e, idx: i })));
    await saveKpiEntries(remaining);
  }

  function toggleKpi(idx) {
    setSelectedKpi(prev => { const next = new Set(prev); next.has(idx) ? next.delete(idx) : next.add(idx); return next; });
  }

  function toggleKpiGroup(entriesInGroup, allSelected) {
    setSelectedKpi(prev => {
      const next = new Set(prev);
      entriesInGroup.forEach(e => allSelected ? next.delete(e.idx) : next.add(e.idx));
      return next;
    });
  }

  if (loading) return <p className="text-sm text-gray-400 text-center py-6">Loading recorded data...</p>;

  // Group KPI entries by Month + Week for a manageable list
  const groups = {};
  kpiEntries.forEach(e => { const key = `${e.month}|${e.week}`; if (!groups[key]) groups[key] = []; groups[key].push(e); });
  const groupKeys = Object.keys(groups).sort().reverse();

  return (
    <div className="mt-2">
      <h3 className="text-sm font-semibold mb-3">Manage recorded data</h3>

      {/* Attendance */}
      <div className="bg-gray-50 rounded-xl p-4 border border-gray-100 mb-4">
        <p className="text-xs font-semibold text-gray-500 uppercase mb-2">Attendance months</p>
        {attRecords.length === 0 && <p className="text-sm text-gray-300 py-2">No attendance records yet.</p>}
        <div className="space-y-1.5">
          {attRecords.map(r => (
            <div key={r.id} className="flex items-center justify-between px-3 py-2 bg-white rounded-lg text-sm border border-gray-100">
              <span>{r.month_label}</span>
              <button onClick={() => deleteAttendance(r.id)} className="text-xs text-red-400 hover:text-red-600">Delete</button>
            </div>
          ))}
        </div>
      </div>

      {/* Weekly KPI */}
      <div className="bg-gray-50 rounded-xl p-4 border border-gray-100">
        <div className="flex items-center justify-between mb-2">
          <p className="text-xs font-semibold text-gray-500 uppercase">Weekly KPI entries — manual teams only (Content/Video/Design are live)</p>
          {selectedKpi.size > 0 && (
            <button onClick={deleteSelectedKpi} className="text-xs px-2.5 py-1 bg-red-500 text-white rounded-md font-medium hover:bg-red-600">
              Delete selected ({selectedKpi.size})
            </button>
          )}
        </div>
        {groupKeys.length === 0 && <p className="text-sm text-gray-300 py-2">No KPI entries yet.</p>}
        <div className="space-y-3">
          {groupKeys.map(key => {
            const [month, week] = key.split("|");
            const entriesInGroup = groups[key];
            const allSelected = entriesInGroup.every(e => selectedKpi.has(e.idx));
            return (
              <div key={key} className="bg-white rounded-lg border border-gray-100 overflow-hidden">
                <div className="flex items-center gap-2 px-3 py-2 bg-gray-50 border-b border-gray-100">
                  <input type="checkbox" checked={allSelected} onChange={() => toggleKpiGroup(entriesInGroup, allSelected)} className="accent-gray-900" />
                  <span className="text-xs font-semibold">{month} — Week {week}</span>
                  <span className="text-[11px] text-gray-400">({entriesInGroup.length} entries)</span>
                  <button onClick={() => deleteKpiGroup(month, week)} className="ml-auto text-[11px] text-red-400 hover:text-red-600">Delete this week</button>
                </div>
                <div className="divide-y divide-gray-50">
                  {entriesInGroup.map(e => (
                    <div key={e.idx} className="flex items-center gap-2 px-3 py-1.5 text-xs">
                      <input type="checkbox" checked={selectedKpi.has(e.idx)} onChange={() => toggleKpi(e.idx)} className="accent-gray-900" />
                      <span className="px-1.5 py-0.5 rounded text-white text-[10px] font-medium shrink-0" style={{ background: TEAM_COLORS[e.team] || "#888" }}>{e.team}</span>
                      <span className="font-medium">{e.employee}</span>
                      <span className="text-gray-400 truncate flex-1">{e.target}</span>
                      <button onClick={() => deleteKpiEntry(e.idx)} className="text-red-300 hover:text-red-600 shrink-0">✕</button>
                    </div>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

// Pending approvals banner
function PendingBanner({ onGoToAdmin }) {
  const [pending, setPending] = useState([]);
  useEffect(() => {
    supabase.from("profiles").select("email").eq("role", "pending").then(({ data }) => {
      if (data) setPending(data);
    });
  }, []);
  if (!pending.length) return null;
  return (
    <div onClick={onGoToAdmin} className="mb-6 p-4 bg-amber-50 border border-amber-200 rounded-xl cursor-pointer hover:bg-amber-100 transition-all">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-3">
          <span className="text-xl">👤</span>
          <div>
            <p className="text-sm font-semibold text-amber-800">{pending.length} pending approval{pending.length > 1 ? "s" : ""}</p>
            <p className="text-xs text-amber-600">{pending.map(p => p.email).join(", ")}</p>
          </div>
        </div>
        <span className="text-xs text-amber-500 font-medium">Go to Admin &rarr;</span>
      </div>
    </div>
  );
}

// ===== PEOPLE (ONBOARDING / OFFBOARDING) =====
const PROBATION_LABELS = { m1: "Month 1", m2: "Month 2", m3: "Month 3", m4: "Month 4", m5: "Month 5", m6: "Month 6" };
const PEOPLE_LINK_LABELS = { staffFolder: "Staff Folder", hrRecording: "HR Recording", tlRecording: "TL Recording", plan: "Plan", confirmationLetter: "Confirmation Letter" };
const STATUS_OPTIONS = { Onboarding: ["Probation", "Confirmed", "Extended", "Terminated"], Offboarding: ["Pending", "Exited", "Terminated"], Internship: ["Active", "Completed"] };
const STATUS_COLORS = { Probation: "bg-amber-50 text-amber-600", Confirmed: "bg-green-50 text-green-600", Extended: "bg-blue-50 text-blue-600", Terminated: "bg-red-50 text-red-500", Pending: "bg-amber-50 text-amber-600", Exited: "bg-blue-50 text-blue-600", Active: "bg-purple-50 text-purple-600", Completed: "bg-green-50 text-green-600" };
// Clearer wording shown to the user — underlying values stay the same so existing records
// (and the confirmation dropdown's stored value) don't need any data migration.
const STATUS_LABELS = { Probation: "Probation", Confirmed: "Confirmation", Extended: "Extended", Terminated: "Termination", Pending: "Pending", Exited: "Acceptance of Resignation", Active: "Active", Completed: "Completed" };
const PROBATION_STATUS_COLORS = { Done: "bg-green-50 text-green-600", "In Progress": "bg-amber-50 text-amber-600", Scheduled: "bg-gray-100 text-gray-400" };

function parseFlexDate(str) {
  if (!str) return null;
  const s = String(str).trim();
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) { const d = new Date(+m[1], +m[2] - 1, +m[3]); return isNaN(d.getTime()) ? null : d; }
  m = s.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})/);
  if (m) {
    let [, d, mo, y] = m;
    y = y.length === 2 ? "20" + y : y;
    const dt = new Date(+y, +mo - 1, +d);
    return isNaN(dt.getTime()) ? null : dt;
  }
  return null;
}
function addMonths(date, n) { const d = new Date(date); d.setMonth(d.getMonth() + n); return d; }
function fmtDate(d) { return d ? d.toLocaleDateString("en-GB", { day: "2-digit", month: "2-digit", year: "numeric" }) : null; }

// Builds the probation checkpoint schedule for a record: Month 1-3 always,
// plus Month 4-6 for as long as they're within the active extension length,
// OR if that month already has recorded data — so confirming/terminating someone
// never hides an extension's history unless the data is explicitly cleared.
function buildProbationSchedule(r) {
  const join = parseFlexDate(r.join_date);
  const extMonths = r.status === "Extended" ? Math.min(Math.max(parseInt(r.extension_months) || 1, 1), 3) : 0;
  const keys = ["m1", "m2", "m3"];
  for (let i = 0; i < 3; i++) {
    const key = `m${4 + i}`;
    const stored = r.probation?.[key];
    const hasData = !!(stored && (stored.text || stored.url || stored.done));
    if (i < extMonths || hasData) keys.push(key);
  }
  const today = new Date();
  return keys.map((key) => {
    const monthNum = parseInt(key.slice(1), 10);
    const stored = r.probation?.[key] || null;
    const storedDate = stored?.text ? parseFlexDate(stored.text) : null;
    const dueDate = storedDate || (join ? addMonths(join, monthNum) : null);
    let status;
    if (stored?.done) status = "Done";
    else if (dueDate && dueDate <= today) status = "In Progress";
    else status = "Scheduled";
    return { key, label: PROBATION_LABELS[key], dueLabel: stored?.text || fmtDate(dueDate) || "Not scheduled", url: stored?.url || null, done: !!stored?.done, status };
  });
}

function normalizeName(name) { return String(name || "").trim().replace(/\s+/g, " ").toLowerCase(); }

function emptyPeopleForm() {
  return {
    type: "Onboarding", status: "Probation", month: "", staff_name: "", join_date: "", key_date: "",
    links: { staffFolder: "", hrRecording: "", tlRecording: "", plan: "", confirmationLetter: "" },
    probation: { m1: "", m2: "", m3: "", m4: "", m5: "", m6: "" },
  };
}

function PeopleLink({ label, item }) {
  if (!item) return <div className="text-xs text-gray-300">{label}: <span className="text-gray-300">—</span></div>;
  return item.url ? (
    <a href={item.url} target="_blank" rel="noopener noreferrer" className="text-xs text-blue-500 hover:underline block truncate">{label}: {item.text || "Open"}</a>
  ) : (
    <div className="text-xs text-gray-500 truncate">{label}: {item.text || "—"}</div>
  );
}

function PeoplePage({ isAdmin, userId }) {
  const [records, setRecords] = useState([]);
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState("all");
  const [search, setSearch] = useState("");
  const [expanded, setExpanded] = useState(null);
  const [modal, setModal] = useState(null); // null | "add" | record id
  const [form, setForm] = useState(emptyPeopleForm());
  const [uploadStatus, setUploadStatus] = useState(null);
  const [pendingUpload, setPendingUpload] = useState(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => { load(); }, []);

  async function load() {
    setLoading(true);
    const { data } = await supabase.from("people_lifecycle").select("*").order("uploaded_at", { ascending: false });
    if (data) setRecords(data);
    setLoading(false);
  }

  // Refetches quietly in the background, without the loading screen replacing the list.
  async function silentReload() {
    const { data } = await supabase.from("people_lifecycle").select("*").order("uploaded_at", { ascending: false });
    if (data) setRecords(data);
  }

  function openAdd() { setForm(emptyPeopleForm()); setModal("add"); }
  function openEdit(r) {
    setForm({
      type: r.type, status: r.status || STATUS_OPTIONS[r.type][0], month: r.month || "", staff_name: r.staff_name, join_date: r.join_date || "", key_date: r.key_date || "",
      links: {
        staffFolder: r.links?.staffFolder?.url || "", hrRecording: r.links?.hrRecording?.url || "",
        tlRecording: r.links?.tlRecording?.url || "", plan: r.links?.plan?.url || "", confirmationLetter: r.links?.confirmationLetter?.url || "",
      },
      probation: {
        m1: r.probation?.m1?.text || "", m2: r.probation?.m2?.text || "", m3: r.probation?.m3?.text || "",
        m4: r.probation?.m4?.text || "", m5: r.probation?.m5?.text || "", m6: r.probation?.m6?.text || "",
      },
    });
    setModal(r.id);
  }

  function buildPayload() {
    const links = {};
    Object.keys(PEOPLE_LINK_LABELS).forEach(k => { links[k] = form.links[k] ? { text: PEOPLE_LINK_LABELS[k], url: form.links[k] } : null; });
    const probation = {};
    Object.keys(PROBATION_LABELS).forEach(k => { probation[k] = form.probation[k] ? { text: form.probation[k], url: null } : null; });
    return { type: form.type, status: form.status, month: form.month.trim(), staff_name: form.staff_name.trim(), join_date: form.join_date.trim() || null, key_date: form.key_date.trim() || null, links, probation, uploaded_by: userId };
  }

  async function save() {
    const payload = buildPayload();
    if (!payload.staff_name) return;
    setBusy(true);
    const norm = normalizeName(payload.staff_name);
    const existing = records.find(x => x.id !== modal && normalizeName(x.staff_name) === norm);
    let error;
    if (existing) {
      // Same person already exists under this name (case/whitespace-insensitive) — merge into
      // that record instead of creating a duplicate row.
      ({ error } = await supabase.from("people_lifecycle").update(payload).eq("id", existing.id));
    } else if (modal === "add") {
      ({ error } = await supabase.from("people_lifecycle").upsert(payload, { onConflict: "staff_name" }));
    } else {
      ({ error } = await supabase.from("people_lifecycle").update(payload).eq("id", modal));
    }
    setBusy(false);
    if (error) { alert("Couldn't save: " + error.message); return; }
    setModal(null); silentReload();
  }

  async function del(id) {
    if (!confirm("Delete this person's record?")) return;
    const prevRecords = records;
    setRecords(prev => prev.filter(x => x.id !== id));
    const { error } = await supabase.from("people_lifecycle").delete().eq("id", id);
    if (error) { alert("Couldn't delete: " + error.message); setRecords(prevRecords); }
  }

  // Updates the row in place immediately, then saves in the background — no reload, no
  // flicker. If the actual write fails, the optimistic change is reverted and the real error
  // is shown, instead of silently looking successful and then disappearing on next refresh.
  async function changeStatus(id, status) {
    const patch = { status };
    const rec = records.find(x => x.id === id);
    if (status === "Extended" && !rec?.extension_months) patch.extension_months = 1;
    const prevRecords = records;
    setRecords(prev => prev.map(x => x.id === id ? { ...x, ...patch } : x));
    const { error } = await supabase.from("people_lifecycle").update(patch).eq("id", id);
    if (error) { alert("Couldn't update status: " + error.message); setRecords(prevRecords); }
  }

  // Sets how many extra months (1-3) the current extension covers. Calling this again later
  // (e.g. after the first extension month is up and they're still not confirmed) simply
  // bumps the count so another month gets added — same record, no new status change needed.
  async function setExtensionMonths(r, n) {
    const prevRecords = records;
    setRecords(prev => prev.map(x => x.id === r.id ? { ...x, extension_months: n } : x));
    const { error } = await supabase.from("people_lifecycle").update({ extension_months: n }).eq("id", r.id);
    if (error) { alert("Couldn't update: " + error.message); setRecords(prevRecords); }
  }

  async function changeKeyDate(id, value) {
    const prevRecords = records;
    setRecords(prev => prev.map(x => x.id === id ? { ...x, key_date: value } : x));
    const { error } = await supabase.from("people_lifecycle").update({ key_date: value }).eq("id", id);
    if (error) { alert("Couldn't update date: " + error.message); setRecords(prevRecords); }
  }

  async function toggleProbationDone(r, key) {
    const current = r.probation?.[key] || {};
    const updated = { ...r.probation, [key]: { ...current, done: !current.done } };
    const prevRecords = records;
    setRecords(prev => prev.map(x => x.id === r.id ? { ...x, probation: updated } : x));
    const { error } = await supabase.from("people_lifecycle").update({ probation: updated }).eq("id", r.id);
    if (error) { alert("Couldn't update: " + error.message); setRecords(prevRecords); }
  }

  async function setProbationLink(r, key) {
    const current = r.probation?.[key] || {};
    const input = window.prompt(`Link for ${PROBATION_LABELS[key]} (leave blank to remove)`, current.url || "");
    if (input === null) return; // cancelled
    const url = input.trim() || null;
    const updated = { ...r.probation, [key]: { ...current, url } };
    const prevRecords = records;
    setRecords(prev => prev.map(x => x.id === r.id ? { ...x, probation: updated } : x));
    const { error } = await supabase.from("people_lifecycle").update({ probation: updated }).eq("id", r.id);
    if (error) { alert("Couldn't update: " + error.message); setRecords(prevRecords); }
  }

  function handleFile(e) {
    const file = e.target.files?.[0]; if (!file) return;
    const reader = new FileReader();
    reader.onload = (evt) => {
      try {
        const result = parsePeopleLifecycle(evt.target.result, file.name);
        setPendingUpload(result);
        setUploadStatus({ ok: true, msg: `${result.count} staff records found in ${file.name}` });
      } catch (err) { setUploadStatus({ ok: false, msg: err.message }); }
    };
    reader.readAsArrayBuffer(file);
  }

  async function confirmUpload() {
    if (!pendingUpload) return;
    setBusy(true);
    // Match each row to an existing person by normalized name (trim/case-insensitive) so the
    // same person never ends up as two rows — whether the duplicate is already in the table
    // or appears twice within this same file.
    const nameToId = new Map(records.map(x => [normalizeName(x.staff_name), x.id]));
    for (const r of pendingUpload.records) {
      const row = {
        type: r.type, status: r.status, month: r.month, staff_name: r.staffName, join_date: r.joinDate, key_date: r.keyDate,
        links: r.links, probation: r.probation, uploaded_by: userId,
      };
      const norm = normalizeName(r.staffName);
      const existingId = nameToId.get(norm);
      if (existingId) {
        await supabase.from("people_lifecycle").update(row).eq("id", existingId);
      } else {
        const { data } = await supabase.from("people_lifecycle").upsert(row, { onConflict: "staff_name" }).select("id").single();
        if (data) nameToId.set(norm, data.id);
      }
    }
    setPendingUpload(null); setUploadStatus(null); setBusy(false); silentReload();
  }

  if (loading) return <p className="text-sm text-gray-400 text-center py-12">Loading...</p>;

  const onboardingRecs = records.filter(r => r.type === "Onboarding");
  const offboardingRecs = records.filter(r => r.type === "Offboarding");
  const inProbation = onboardingRecs.filter(r => (r.status || "Probation") === "Probation" || r.status === "Extended").length;
  const confirmed = onboardingRecs.filter(r => r.status === "Confirmed").length;
  const terminated = onboardingRecs.filter(r => r.status === "Terminated").length;
  const internRecs = records.filter(r => r.type === "Internship");

  const filtered = records
    .filter(r => tab === "all" || r.type === tab)
    .filter(r => !search.trim() || r.staff_name.toLowerCase().includes(search.trim().toLowerCase()));

  return (
    <>
      <div className="flex items-center justify-between mb-6">
        <div>
          <h1 className="text-xl font-semibold">People</h1>
          <p className="text-sm text-gray-400">Onboarding &amp; offboarding lifecycle</p>
        </div>
        {isAdmin && (
          <div className="flex gap-2">
            <button onClick={openAdd} className="px-3 py-1.5 bg-gray-900 text-white text-xs font-medium rounded-lg">+ Add person</button>
            <label className="cursor-pointer">
              <div className="px-3 py-1.5 bg-white text-gray-600 text-xs font-medium rounded-lg border border-gray-200 hover:bg-gray-50">Upload file</div>
              <input type="file" accept=".xlsx,.xls,.csv,.ods" onChange={handleFile} className="hidden" />
            </label>
          </div>
        )}
      </div>

      {uploadStatus && (
        <div className={`mb-4 p-3 rounded-xl text-xs flex items-center justify-between ${uploadStatus.ok ? "bg-green-50 border border-green-200 text-green-700" : "bg-red-50 border border-red-200 text-red-600"}`}>
          <span>{uploadStatus.ok ? "✓ " + uploadStatus.msg : uploadStatus.msg}</span>
          {uploadStatus.ok && pendingUpload && (
            <div className="flex gap-2">
              <button onClick={confirmUpload} disabled={busy} className="px-3 py-1 bg-gray-900 text-white rounded-lg disabled:opacity-50">{busy ? "Saving..." : "Confirm & save"}</button>
              <button onClick={() => { setPendingUpload(null); setUploadStatus(null); }} className="px-3 py-1 text-gray-400">Cancel</button>
            </div>
          )}
        </div>
      )}

      {/* Stats */}
      <div className="grid grid-cols-3 sm:grid-cols-6 gap-3 mb-5">
        <div className="bg-gray-50 rounded-xl p-4 border border-gray-100 text-center">
          <p className="text-2xl font-bold">{records.length}</p>
          <p className="text-[11px] text-gray-400">Total tracked</p>
        </div>
        <div className="bg-blue-50 rounded-xl p-4 border border-blue-100 text-center">
          <p className="text-2xl font-bold text-blue-600">{inProbation}</p>
          <p className="text-[11px] text-gray-400">In probation</p>
        </div>
        <div className="bg-green-50 rounded-xl p-4 border border-green-100 text-center">
          <p className="text-2xl font-bold text-green-600">{confirmed}</p>
          <p className="text-[11px] text-gray-400">Confirmed</p>
        </div>
        <div className="bg-purple-50 rounded-xl p-4 border border-purple-100 text-center">
          <p className="text-2xl font-bold text-purple-600">{internRecs.length}</p>
          <p className="text-[11px] text-gray-400">Internship</p>
        </div>
        <div className="bg-red-50 rounded-xl p-4 border border-red-100 text-center">
          <p className="text-2xl font-bold text-red-500">{terminated}</p>
          <p className="text-[11px] text-gray-400">Terminated</p>
        </div>
        <div className="bg-red-50 rounded-xl p-4 border border-red-100 text-center">
          <p className="text-2xl font-bold text-red-500">{offboardingRecs.length}</p>
          <p className="text-[11px] text-gray-400">Offboarded</p>
        </div>
      </div>

      {/* Tabs + search */}
      <div className="flex items-center gap-2 mb-4">
        {[["all", "All"], ["Onboarding", "Onboarding"], ["Internship", "Internship"], ["Offboarding", "Offboarding"]].map(([id, label]) => (
          <button key={id} onClick={() => setTab(id)}
            className={`px-3 py-1.5 rounded-lg text-xs font-medium ${tab === id ? "bg-gray-900 text-white" : "bg-gray-100 text-gray-500 hover:bg-gray-200"}`}>{label}</button>
        ))}
        <input value={search} onChange={e => setSearch(e.target.value)} placeholder="Search by name..."
          className="ml-auto px-3 py-1.5 border border-gray-200 rounded-lg text-xs w-48 focus:outline-none focus:border-gray-400" />
      </div>

      {/* List */}
      <div className="space-y-2">
        {filtered.map(r => (
          <div key={r.id} className="bg-white rounded-xl border border-gray-100 overflow-hidden">
            <div onClick={() => setExpanded(expanded === r.id ? null : r.id)} className="flex items-center gap-3 px-4 py-3 cursor-pointer hover:bg-gray-50">
              <div className="w-8 h-8 rounded-full bg-gray-100 flex items-center justify-center text-xs font-semibold text-gray-500 shrink-0">
                {r.staff_name?.[0]?.toUpperCase()}
              </div>
              <div className="flex-1 min-w-0">
                <p className="text-sm font-medium truncate">{r.staff_name}</p>
                <p className="text-[11px] text-gray-400">{r.month || "—"}{r.join_date ? ` · Joined ${r.join_date}` : ""}</p>
              </div>
              {r.links?.staffFolder?.url && (
                <a href={r.links.staffFolder.url} target="_blank" rel="noopener noreferrer" onClick={e => e.stopPropagation()}
                  title="Open employee folder" className="text-xs text-gray-400 hover:text-gray-700 shrink-0">📁 Folder</a>
              )}
              <span className={`text-[11px] font-medium px-2 py-0.5 rounded shrink-0 ${r.type === "Onboarding" ? "bg-blue-50 text-blue-600" : r.type === "Internship" ? "bg-purple-50 text-purple-600" : "bg-red-50 text-red-500"}`}>{r.type}</span>
              {isAdmin ? (
                <select value={r.status || STATUS_OPTIONS[r.type][0]} onClick={e => e.stopPropagation()} onChange={e => changeStatus(r.id, e.target.value)}
                  className={`text-[11px] font-medium px-2 py-0.5 rounded shrink-0 border-0 cursor-pointer ${STATUS_COLORS[r.status] || STATUS_COLORS[STATUS_OPTIONS[r.type][0]]}`}>
                  {STATUS_OPTIONS[r.type].map(s => <option key={s} value={s}>{STATUS_LABELS[s] || s}</option>)}
                </select>
              ) : (
                <span className={`text-[11px] font-medium px-2 py-0.5 rounded shrink-0 ${STATUS_COLORS[r.status] || STATUS_COLORS[STATUS_OPTIONS[r.type][0]]}`}>{STATUS_LABELS[r.status] || r.status || STATUS_OPTIONS[r.type][0]}</span>
              )}
              {isAdmin && (
                <div className="flex gap-2 shrink-0" onClick={e => e.stopPropagation()}>
                  <button onClick={() => openEdit(r)} className="text-xs text-blue-500 hover:text-blue-700">Edit</button>
                  <button onClick={() => del(r.id)} className="text-xs text-red-400 hover:text-red-600">Del</button>
                </div>
              )}
              <span className="text-gray-300 text-xs shrink-0">{expanded === r.id ? "▲" : "▼"}</span>
            </div>
            {expanded === r.id && (
              <div className="px-4 pb-4 pt-1 border-t border-gray-50 grid grid-cols-2 gap-4">
                <div>
                  <p className="text-[11px] font-semibold text-gray-400 uppercase mb-2">
                    {r.type === "Onboarding" ? "Probation (3 months from hire date)" : r.type === "Internship" ? "Internship" : "Timeline"}
                  </p>
                  <div className="space-y-1.5">
                    <div className="text-xs text-gray-600">Join date: <span className="text-gray-800">{r.join_date || "—"}</span></div>
                    {r.type === "Onboarding" && buildProbationSchedule(r).map(p => (
                      <div key={p.key} className="flex items-center gap-2 text-xs">
                        <input type="checkbox" checked={p.done} disabled={!isAdmin} onChange={() => toggleProbationDone(r, p.key)} className="accent-gray-900 shrink-0" />
                        <span className={`w-16 shrink-0 ${p.done ? "text-gray-400 line-through" : "text-gray-600"}`}>{p.label}</span>
                        <span className="text-gray-800 truncate">{p.url ? <a href={p.url} target="_blank" rel="noopener noreferrer" className="text-blue-500 hover:underline">{p.dueLabel}</a> : p.dueLabel}</span>
                        {isAdmin && (
                          <button onClick={() => setProbationLink(r, p.key)} title={p.url ? "Edit link" : "Add link"} className="text-gray-300 hover:text-blue-500 shrink-0">🔗</button>
                        )}
                        <span className={`ml-auto shrink-0 px-1.5 py-0.5 rounded text-[10px] font-medium ${PROBATION_STATUS_COLORS[p.status]}`}>{p.status}</span>
                      </div>
                    ))}
                    <div className="text-xs text-gray-600 pt-1">{r.type === "Onboarding" ? "Confirmation date" : r.type === "Internship" ? "Internship End Date" : "Last Working Day"}: <span className="text-gray-800">{r.key_date || "—"}</span></div>
                  </div>
                  {r.type === "Onboarding" && (
                    <div className="mt-3 pt-3 border-t border-gray-50">
                      <p className="text-[11px] font-semibold text-gray-400 uppercase mb-1.5">Confirmation decision</p>
                      {isAdmin ? (
                        <select value={r.status || "Probation"} onChange={e => changeStatus(r.id, e.target.value)} className="w-full px-2 py-1.5 border border-gray-200 rounded-lg text-xs">
                          <option value="Probation">Still on probation</option>
                          <option value="Confirmed">{STATUS_LABELS.Confirmed}</option>
                          <option value="Extended">Extended</option>
                          <option value="Terminated">{STATUS_LABELS.Terminated}</option>
                        </select>
                      ) : (
                        <span className={`text-[11px] font-medium px-2 py-0.5 rounded ${STATUS_COLORS[r.status] || STATUS_COLORS.Probation}`}>{STATUS_LABELS[r.status] || r.status || "Probation"}</span>
                      )}
                      {r.status === "Extended" && (
                        <div className="mt-2 flex items-center gap-1.5">
                          <span className="text-[11px] text-gray-400 mr-0.5">Extended by:</span>
                          {isAdmin ? [1, 2, 3].map(n => (
                            <button key={n} onClick={() => setExtensionMonths(r, n)}
                              className={`px-2 py-1 rounded text-[11px] font-medium ${(r.extension_months || 1) === n ? "bg-gray-900 text-white" : "bg-gray-100 text-gray-500 hover:bg-gray-200"}`}>
                              {n} {n === 1 ? "month" : "months"}
                            </button>
                          )) : (
                            <span className="text-[11px] text-gray-600">{r.extension_months || 1} {(r.extension_months || 1) === 1 ? "month" : "months"}</span>
                          )}
                        </div>
                      )}
                      {r.status === "Terminated" && (
                        <div className="mt-2">
                          <span className="text-[11px] text-gray-400 block mb-1">Last Working Day:</span>
                          {isAdmin ? (
                            <input type="date" value={r.key_date || ""} onChange={e => changeKeyDate(r.id, e.target.value)} className="w-full px-2 py-1.5 border border-gray-200 rounded-lg text-xs" />
                          ) : (
                            <span className="text-xs text-gray-600">{r.key_date || "—"}</span>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                  {r.type === "Offboarding" && (
                    <div className="mt-3 pt-3 border-t border-gray-50">
                      <p className="text-[11px] font-semibold text-gray-400 uppercase mb-1.5">Outcome</p>
                      {isAdmin ? (
                        <select value={r.status || "Pending"} onChange={e => changeStatus(r.id, e.target.value)} className="w-full px-2 py-1.5 border border-gray-200 rounded-lg text-xs">
                          <option value="Pending">Pending</option>
                          <option value="Exited">{STATUS_LABELS.Exited}</option>
                          <option value="Terminated">{STATUS_LABELS.Terminated}</option>
                        </select>
                      ) : (
                        <span className={`text-[11px] font-medium px-2 py-0.5 rounded ${STATUS_COLORS[r.status] || STATUS_COLORS.Pending}`}>{STATUS_LABELS[r.status] || r.status || "Pending"}</span>
                      )}
                      {(r.status === "Exited" || r.status === "Terminated") && (
                        <div className="mt-2">
                          <span className="text-[11px] text-gray-400 block mb-1">Last Working Day:</span>
                          {isAdmin ? (
                            <input type="date" value={r.key_date || ""} onChange={e => changeKeyDate(r.id, e.target.value)} className="w-full px-2 py-1.5 border border-gray-200 rounded-lg text-xs" />
                          ) : (
                            <span className="text-xs text-gray-600">{r.key_date || "—"}</span>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
                <div>
                  <p className="text-[11px] font-semibold text-gray-400 uppercase mb-2">Documents</p>
                  <div className="space-y-1.5">
                    {Object.keys(PEOPLE_LINK_LABELS).map(k => <PeopleLink key={k} label={PEOPLE_LINK_LABELS[k]} item={r.links?.[k]} />)}
                  </div>
                </div>
              </div>
            )}
          </div>
        ))}
        {filtered.length === 0 && <p className="text-sm text-gray-400 text-center py-8">No records found</p>}
      </div>

      {/* Add/Edit Modal */}
      {modal && (
        <div onClick={() => setModal(null)} className="fixed inset-0 bg-black/30 z-50 flex items-center justify-center p-4">
          <div onClick={e => e.stopPropagation()} className="bg-white rounded-2xl p-6 w-[560px] max-w-full max-h-[88vh] overflow-y-auto shadow-xl">
            <h3 className="text-base font-semibold mb-4">{modal === "add" ? "Add person" : "Edit person"}</h3>
            <div className="space-y-3">
              <div className="grid grid-cols-2 gap-3">
                <input value={form.staff_name} onChange={e => setForm({ ...form, staff_name: e.target.value })} placeholder="Staff name"
                  className="px-3 py-2 border border-gray-200 rounded-lg text-sm" />
                <select value={form.type} onChange={e => { const type = e.target.value; setForm({ ...form, type, status: STATUS_OPTIONS[type][0] }); }} className="px-3 py-2 border border-gray-200 rounded-lg text-sm">
                  <option>Onboarding</option><option>Internship</option><option>Offboarding</option>
                </select>
              </div>
              <div>
                <select value={form.status} onChange={e => setForm({ ...form, status: e.target.value })} className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm">
                  {STATUS_OPTIONS[form.type].map(s => <option key={s} value={s}>{STATUS_LABELS[s] || s}</option>)}
                </select>
              </div>
              <div className="grid grid-cols-3 gap-3">
                <input value={form.month} onChange={e => setForm({ ...form, month: e.target.value })} placeholder="Month (e.g. August)"
                  className="px-3 py-2 border border-gray-200 rounded-lg text-sm" />
                <input value={form.join_date} onChange={e => setForm({ ...form, join_date: e.target.value })} placeholder="Join date"
                  className="px-3 py-2 border border-gray-200 rounded-lg text-sm" />
                <input value={form.key_date} onChange={e => setForm({ ...form, key_date: e.target.value })}
                  placeholder={form.type === "Onboarding" ? "Confirmation date" : form.type === "Internship" ? "Internship End Date" : "Last Working Day"}
                  className="px-3 py-2 border border-gray-200 rounded-lg text-sm" />
              </div>

              <p className="text-[11px] font-semibold text-gray-400 uppercase pt-2">Document links (URLs)</p>
              {Object.keys(PEOPLE_LINK_LABELS).filter(k => !(form.type === "Internship" && k === "confirmationLetter")).map(k => (
                <input key={k} value={form.links[k]} onChange={e => setForm({ ...form, links: { ...form.links, [k]: e.target.value } })} placeholder={PEOPLE_LINK_LABELS[k]}
                  className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm" />
              ))}

              {form.type !== "Internship" && (
                <>
                  <p className="text-[11px] font-semibold text-gray-400 uppercase pt-2">Probation evaluations</p>
                  <div className="grid grid-cols-3 gap-2">
                    {Object.keys(PROBATION_LABELS).map(k => (
                      <input key={k} value={form.probation[k]} onChange={e => setForm({ ...form, probation: { ...form.probation, [k]: e.target.value } })} placeholder={PROBATION_LABELS[k]}
                        className="px-3 py-2 border border-gray-200 rounded-lg text-sm" />
                    ))}
                  </div>
                </>
              )}
            </div>
            <div className="flex gap-2 mt-4">
              <button onClick={save} disabled={busy} className="flex-1 py-2 bg-gray-900 text-white text-sm font-medium rounded-lg disabled:opacity-50">{busy ? "Saving..." : modal === "add" ? "Add" : "Save"}</button>
              <button onClick={() => setModal(null)} className="px-4 py-2 text-sm text-gray-500 border border-gray-200 rounded-lg">Cancel</button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

// Inline upload for empty states
function InlineUpload({ type, onRecorded, userId }) {
  const [status, setStatus] = useState(null);
  const [pending, setPending] = useState(null);
  const [recording, setRecording] = useState(false);

  function handleFile(e) {
    if (type === "att") {
      const fl = e.target.files; if (!fl || !fl.length) return;
      parseAttendanceFiles(fl).then(r => { setPending(r); setStatus({ ok: true, msg: r.count + " records (" + r.monthLabel + ")" }); })
        .catch(err => { setStatus({ ok: false, msg: err.message }); alert("Error: " + err.message); });
      return;
    }
    const file = e.target.files?.[0]; if (!file) return;
    const reader = new FileReader();
    reader.onload = async (evt) => {
      try {
        if (type === "prod") {
          const result = await parseProductivity(evt.target.result, file.name);
          setPending(result); setStatus({ ok: true, msg: result.dates.length + " days from " + file.name });
        } else if (type === "kpi") {
          const result = parseWeeklyKPI(evt.target.result, file.name);
          setPending(result); setStatus({ ok: true, msg: result.count + " entries from " + file.name });
        } else {
          const result = await parseAttendanceAuto(evt.target.result, file.name);
          setPending(result); setStatus({ ok: true, msg: result.count + " records (" + result.monthLabel + ")" });
        }
      } catch (err) { setStatus({ ok: false, msg: err.message }); }
    }; reader.readAsArrayBuffer(file);
  }

  async function record() {
    if (!pending) return; setRecording(true);
    if (type === "prod") {
      await supabase.from("productivity_records").delete().neq("id", "00000000-0000-0000-0000-000000000000");
      await supabase.from("productivity_records").insert({ data: pending.data, dates: pending.dates, members: pending.members, uploaded_by: userId });
    } else if (type === "kpi") {
      await supabase.from("weekly_kpi").delete().neq("id", "00000000-0000-0000-0000-000000000000");
      await supabase.from("weekly_kpi").insert({ data: { entries: pending.entries }, uploaded_by: userId });
    } else {
      await saveAttendanceMerged(pending, userId);
    }
    setPending(null); setRecording(false); onRecorded();
  }

  return (
    <div className="text-center py-12">
      <div className="text-4xl mb-3">{type === "prod" ? "📊" : "📅"}</div>
      <p className="text-gray-400 mb-4">No {type === "prod" ? "productivity" : type === "kpi" ? "weekly KPI" : "attendance"} data yet</p>
      <label className="inline-block cursor-pointer">
        <div className={`px-6 py-3 rounded-xl text-sm font-medium transition-all ${status?.ok ? "bg-green-50 text-green-600 border border-green-200" : "bg-gray-900 text-white hover:bg-gray-800"}`}>
          {status?.ok ? "✓ " + status.msg : "Upload " + (type === "prod" ? "productivity" : type === "kpi" ? "weekly KPI" : "attendance") + " file"}
        </div>
        <input type="file" accept=".xlsx,.xls,.csv,.tsv,.ods,.pdf" multiple={type === "att"} onChange={handleFile} className="hidden" />
      </label>
      {status?.ok === false && <p className="text-xs text-red-500 mt-2">{status.msg}</p>}
      {pending && <button onClick={record} disabled={recording} className="mt-3 px-6 py-2.5 bg-gray-900 text-white text-sm font-medium rounded-xl disabled:opacity-50 block mx-auto">{recording ? "Recording..." : "Record"}</button>}
    </div>
  );
}

// Small upload button for when data already exists
function SmallUpload({ type, onRecorded, userId }) {
  const [pending, setPending] = useState(null);
  const [recording, setRecording] = useState(false);

  function handleFile(e) {
    if (type === "att") {
      const fl = e.target.files; if (!fl || !fl.length) return;
      parseAttendanceFiles(fl).then(r => { setPending(r); })
        .catch(err => alert("Error: " + err.message));
      return;
    }
    const file = e.target.files?.[0]; if (!file) return;
    const reader = new FileReader();
    reader.onload = async (evt) => {
      try {
        if (type === "prod") {
          const result = await parseProductivity(evt.target.result, file.name);
          setPending(result);
        } else if (type === "kpi") {
          const result = parseWeeklyKPI(evt.target.result, file.name);
          setPending(result);
        } else {
          const result = await parseAttendanceAuto(evt.target.result, file.name);
          setPending(result);
        }
      } catch (err) { alert("Error: " + err.message); }
    }; reader.readAsArrayBuffer(file);
  }

  async function record() {
    if (!pending) return; setRecording(true);
    if (type === "prod") {
      await supabase.from("productivity_records").delete().neq("id", "00000000-0000-0000-0000-000000000000");
      await supabase.from("productivity_records").insert({ data: pending.data, dates: pending.dates, members: pending.members, uploaded_by: userId });
    } else if (type === "kpi") {
      await supabase.from("weekly_kpi").delete().neq("id", "00000000-0000-0000-0000-000000000000");
      await supabase.from("weekly_kpi").insert({ data: { entries: pending.entries }, uploaded_by: userId });
    } else {
      await saveAttendanceMerged(pending, userId);
    }
    setPending(null); setRecording(false); onRecorded();
  }

  return (
    <div className="flex items-center gap-2 ml-auto">
      {pending ? (
        <button onClick={record} disabled={recording} className="px-3 py-1.5 bg-green-600 text-white text-xs font-medium rounded-lg disabled:opacity-50">
          {recording ? "..." : "Record"}
        </button>
      ) : null}
      <label className="cursor-pointer">
        <div className="px-3 py-1.5 bg-gray-100 text-gray-500 text-xs font-medium rounded-lg hover:bg-gray-200 transition-all">
          {pending ? "✓ Ready" : "Upload"}
        </div>
        <input type="file" accept=".xlsx,.xls,.csv,.tsv,.ods,.pdf" multiple={type === "att"} onChange={handleFile} className="hidden" />
      </label>
    </div>
  );
}

// Paste data area for quick entry
function PasteArea({ onRecorded, userId }) {
  const [text, setText] = useState("");
  const [month, setMonth] = useState("");
  const [week, setWeek] = useState("1");
  const [team, setTeam] = useState("Content");
  const [recording, setRecording] = useState(false);
  const [msg, setMsg] = useState("");
  const [open, setOpen] = useState(false);

  async function handleRecord() {
    if (!text.trim() || !month) { setMsg("Enter month and paste data"); return; }
    setRecording(true); setMsg("");
    try {
      const lines = text.trim().split("\n").map(l => l.split("\t").map(c => c.trim()));
      // Skip header if first row looks like headers
      let startIdx = 0;
      if (lines[0]?.some(c => c.toLowerCase().includes("name") || c.toLowerCase().includes("target"))) startIdx = 1;
      
      const entries = [];
      for (let i = startIdx; i < lines.length; i++) {
        const row = lines[i];
        if (!row || row.every(c => !c)) continue;
        // Auto-detect: if first cell is a name (no number), it's Name, Target, Completed, Progress
        // If it has numbers, try to match sheet format
        const name = row[0] || "";
        if (!name) continue;
        
        const target = row[1] || "";
        const completed = row[2] || "";
        const progress = parseFloat(row[3]) || parseFloat(row[row.length - 1]) || null;
        const notes = row[4] || "";
        const status = row[5] || (progress >= 0.9 ? "On Target" : progress >= 0.7 ? "Slightly Behind" : "Behind");
        const links = row[6] || "";

        entries.push({ month, week, team, employee: name, target, completed, kpiPct: isNaN(progress) ? null : progress, notes, status, links });
      }

      if (!entries.length) { setMsg("No data found. Check format."); setRecording(false); return; }

      // Merge with existing KPI data
      const { data: existing } = await supabase.from("weekly_kpi").select("*").order("uploaded_at", { ascending: false }).limit(1);
      let allEntries = existing?.[0]?.data?.entries || [];
      // Remove old entries for this month+week+team
      allEntries = allEntries.filter(e => !(e.month === month && String(e.week) === String(week) && e.team === team));
      allEntries = allEntries.concat(entries);

      await supabase.from("weekly_kpi").delete().neq("id", "00000000-0000-0000-0000-000000000000");
      await supabase.from("weekly_kpi").insert({ data: { entries: allEntries }, uploaded_by: userId });
      setText(""); setMsg("Added " + entries.length + " entries for " + team + " " + month + " W" + week);
      onRecorded();
    } catch (err) { setMsg("Error: " + err.message); }
    setRecording(false);
  }

  return (
    <div className="mt-8 border-t border-gray-100 pt-6">
      <button onClick={() => setOpen(!open)} className="text-sm font-medium text-gray-500 hover:text-gray-700 flex items-center gap-1 mb-3">
        {open ? "▾" : "▸"} Paste weekly data
      </button>
      {open && (
        <>
          <div className="flex gap-3 mb-3 flex-wrap">
            <div className="flex flex-col gap-1">
              <label className="text-[10px] text-gray-400 uppercase">Team</label>
              <select value={team} onChange={e => setTeam(e.target.value)} className="px-3 py-1.5 border border-gray-200 rounded-lg text-sm">
                <option>Content</option><option>Video</option><option>Design</option>
              </select>
            </div>
            <div className="flex flex-col gap-1">
              <label className="text-[10px] text-gray-400 uppercase">Month</label>
              <input value={month} onChange={e => setMonth(e.target.value)} placeholder="e.g. July" className="px-3 py-1.5 border border-gray-200 rounded-lg text-sm w-24" />
            </div>
            <div className="flex flex-col gap-1">
              <label className="text-[10px] text-gray-400 uppercase">Week</label>
              <select value={week} onChange={e => setWeek(e.target.value)} className="px-3 py-1.5 border border-gray-200 rounded-lg text-sm">
                <option value="1">W1</option><option value="2">W2</option><option value="3">W3</option><option value="4">W4</option>
              </select>
            </div>
          </div>
          <p className="text-xs text-gray-400 mb-2">Copy rows from your sheet and paste below. Format: Name, Target, Completed, Progress (tab-separated)</p>
          <textarea value={text} onChange={e => setText(e.target.value)} rows={5}
            placeholder={"Jeremiah\t2 videos\t2 videos\t1.0\nMahal\t2 videos\t2 videos\t1.0\nRosie\tEnsure delivery\t1\t0.9"}
            className="w-full px-3 py-2 border border-gray-200 rounded-xl text-xs font-mono bg-gray-50 focus:outline-none focus:border-gray-400 resize-y" />
          <div className="flex items-center gap-3 mt-2">
            <button onClick={handleRecord} disabled={recording || !text.trim()}
              className="px-4 py-2 bg-gray-900 text-white text-sm font-medium rounded-lg disabled:opacity-50">
              {recording ? "Recording..." : "Record"}
            </button>
            {msg && <span className={`text-xs ${msg.startsWith("Error") ? "text-red-500" : "text-green-500"}`}>{msg}</span>}
          </div>
        </>
      )}
    </div>
  );
}

function EmptyState({ icon, text }) {
  return <div className="text-center py-16 text-gray-300"><div className="text-4xl mb-3">{icon}</div><p className="text-gray-400">{text}</p></div>;
}
