import * as XLSX from "xlsx";

// ========== PDF TEXT EXTRACTION ==========
async function extractPdfText(buffer) {
  // Dynamic import of pdf.js
  const pdfjsLib = await import("pdfjs-dist/build/pdf.mjs");
  pdfjsLib.GlobalWorkerOptions.workerSrc = "";
  const doc = await pdfjsLib.getDocument({ data: buffer }).promise;
  let fullText = "";
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const content = await page.getTextContent();
    const lines = {};
    content.items.forEach(item => {
      const y = Math.round(item.transform[5]);
      if (!lines[y]) lines[y] = [];
      lines[y].push({ x: item.transform[4], text: item.str });
    });
    // Sort by Y (top to bottom) then X (left to right)
    const sortedYs = Object.keys(lines).sort((a, b) => b - a);
    for (const y of sortedYs) {
      const lineItems = lines[y].sort((a, b) => a.x - b.x);
      fullText += lineItems.map(i => i.text).join("\t") + "\n";
    }
  }
  return fullText;
}

// Convert PDF text to a workbook-like structure for parsing
function pdfTextToRows(text) {
  return text.split("\n").map(line => line.split("\t").map(cell => cell.trim())).filter(row => row.some(c => c));
}

const LEAVE_RE =
  /^(sl|el|al|ul|rl|wfh|mc|on al|on leave|sick leave|birthday leave|half.?day|emergency leave|not updated|on mc|annual leave|-|0)$/i;

function parseTasks(raw) {
  if (!raw || raw === "NaN" || raw === "nan")
    return { tasks: [], hours: 0, leave: null };
  const s = String(raw).trim();
  if (!s || s === "-" || s === "0")
    return { tasks: [], hours: 0, leave: null };
  if (LEAVE_RE.test(s.replace(/\(.*?\)/g, "").trim()))
    return { tasks: [], hours: 0, leave: s.toUpperCase().replace(/^ON /, "") };
  if (/(leave|LEAVE TODAY)/i.test(s) && s.length < 60)
    return { tasks: [], hours: 0, leave: s };

  const lines = s
    .split(/\n/)
    .map((l) => l.trim())
    .filter((l) => l);
  const tasks = [];
  let total = 0;

  for (let line of lines) {
    if (LEAVE_RE.test(line.replace(/\(.*?\)/g, "").trim())) continue;
    if (/^sorry/i.test(line)) continue;
    line = line
      .replace(/^\d+[\.\)]\s*/, "")
      .replace(/^[\-\u2022\uFEFF]\s*/, "");
    if (!line || line.length < 3) continue;

    // Accept comma, tab, semicolon or pipe as a separator, and find the hours value
    // wherever it sits in the line (not just the last field) — handles glitchy manual
    // entries where the order got mixed up.
    const parts = line
      .split(/[,\t;|]+/)
      .map((p) => p.trim())
      .filter((p) => p);

    let hrs = 0, hrsIdx = -1;
    for (let idx = 0; idx < parts.length; idx++) {
      const m = parts[idx].match(/^(\d+(?:\.\d+)?)\s*(?:hrs?|hours?|h)?$/i);
      if (m) { const n = parseFloat(m[1]); if (n > 0 && n <= 24) { hrs = n; hrsIdx = idx; break; } }
    }
    const rest = hrsIdx === -1 ? parts : parts.filter((_, i) => i !== hrsIdx);

    let project = "", desc = "";
    if (rest.length >= 2) { project = rest[0]; desc = rest.slice(1).join(", "); }
    else if (rest.length === 1) { project = rest[0]; }
    else { project = line; }

    if (hrs === 0 && desc) {
      const m = desc.match(/(\d+\.?\d*)\s*(?:hrs?|hours?|h)?\s*$/i);
      if (m) {
        hrs = parseFloat(m[1]);
        desc = desc.replace(m[0], "").replace(/,\s*$/, "").trim();
      }
    }

    tasks.push({
      project: project.substring(0, 60),
      desc: desc.substring(0, 150),
      hrs,
    });
    total += hrs;
  }
  return { tasks, hours: Math.round(total * 100) / 100, leave: null };
}

// ========== PRODUCTIVITY PARSER ==========
export async function parseProductivity(buffer, filename) {
  let rows;
  if (filename?.toLowerCase().endsWith(".pdf")) {
    const text = await extractPdfText(buffer);
    rows = pdfTextToRows(text);
  } else {
    const wb = XLSX.read(buffer, { type: "array", cellDates: true });
    const sn = wb.SheetNames.find((s) =>
      s.toLowerCase().includes("form response")
    );
    if (!sn) throw new Error("No \"Form Responses\" sheet found");
    rows = XLSX.utils.sheet_to_json(wb.Sheets[sn], {
      header: 1,
      raw: false,
      dateNF: "yyyy-mm-dd",
    });
  }
  const header = rows[0];
  const colMap = {};
  const dupCols = {};

  const teamMap = {
    marcus: "Design", aiem: "Design", fatanah: "Design",
    nich: "Video", zul: "Video", roshan: "Video",
    maha: "Content", jeremiah: "Content",
    jeng: "Knowledge", divya: "Knowledge", jon: "Knowledge", rahul: "Knowledge",
    yash: "Social",
    shiman: "CSE", jev: "CSE", mika: "CSE", naz: "CSE",
    luc: "Sales", dinesh: "Finance",
  };

  for (let c = 2; c < header.length; c++) {
    const h = String(header[c] || "");
    const m = h.match(/^(.+?)['\u2019]s\s+Tasks/i);
    if (m) {
      // Strip a trailing "(Company Name)" tag some form sections add, and fold ANY
      // repeated column for the same person into their one primary entry — not just
      // numbered overflow columns — so the same person never shows up as two people.
      const name = m[1].trim().replace(/\s*\(.*?\)\s*$/, "").trim();
      const pri = Object.keys(colMap).find(
        (k) => colMap[k].name.toLowerCase() === name.toLowerCase()
      );
      if (pri) {
        dupCols[c] = parseInt(pri);
      } else {
        colMap[c] = { name, team: teamMap[name.toLowerCase()] || "Other" };
      }
    }
  }

  const data = {};
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    if (!row || !row[0]) continue;
    let dateStr;
    const ts = row[0];
    if (typeof ts === "string") {
      const dm = ts.match(/(\d{4})-(\d{2})-(\d{2})/);
      if (dm) dateStr = dm[0];
      else {
        const d = new Date(ts);
        if (!isNaN(d)) dateStr = d.toISOString().split("T")[0];
      }
    } else if (ts instanceof Date) {
      dateStr = ts.toISOString().split("T")[0];
    }
    if (!dateStr) continue;
    if (!data[dateStr]) data[dateStr] = {};

    // Combine a person's primary column with any overflow "Name's Tasks 2" columns
    // from THIS SAME row before deciding what to do with it.
    const rowResults = {};
    const combineIntoRow = (col, info) => {
      const raw = row[col];
      if (!raw || raw === "NaN") return;
      const p = parseTasks(raw);
      if (p.tasks.length === 0 && !p.leave) return;
      const ex = rowResults[info.name];
      if (ex) {
        if (p.leave && !ex.leave) ex.leave = p.leave;
        ex.tasks = ex.tasks.concat(p.tasks);
        ex.hours = Math.round((ex.hours + p.hours) * 100) / 100;
      } else {
        rowResults[info.name] = { tasks: p.tasks, hours: p.hours, leave: p.leave, team: info.team };
      }
    };

    Object.keys(colMap).forEach((cs) => combineIntoRow(parseInt(cs), colMap[parseInt(cs)]));
    Object.keys(dupCols).forEach((ds) => {
      const pc = dupCols[parseInt(ds)];
      if (colMap[pc]) combineIntoRow(parseInt(ds), colMap[pc]);
    });

    // A later row for the same date + person is a corrected resubmission — it REPLACES
    // the earlier entry rather than adding to it, avoiding doubled hours.
    Object.keys(rowResults).forEach((name) => { data[dateStr][name] = rowResults[name]; });
  }

  const dates = Object.keys(data).sort().reverse();
  const members = Object.values(colMap);
  return { data, dates, members };
}

// ========== ATTENDANCE PARSER ==========
export async function parseAttendance(buffer, filename) {
  const wb = XLSX.read(buffer, { type: "array", cellDates: true });
  const MN = ["jan","feb","mar","apr","may","jun","jul","aug","sep","oct","nov","dec"];
  let detMonth = null;
  let detYear = 2026;
  MN.forEach((m, i) => {
    if (filename.toLowerCase().includes(m)) detMonth = i + 1;
  });

  const allRows = [];
  wb.SheetNames.forEach((sn) => {
    if (sn.toLowerCase().includes("summary")) return;
    const json = XLSX.utils.sheet_to_json(wb.Sheets[sn], {
      header: 1, raw: false,
    });
    let hIdx = -1;
    for (let i = 0; i < Math.min(5, json.length); i++) {
      if (
        json[i]?.some(
          (c) =>
            String(c || "").toLowerCase().includes("names") ||
            String(c || "").toLowerCase().includes("clock in")
        )
      ) { hIdx = i; break; }
    }
    if (hIdx === -1) return;

    const h = json[hIdx].map((x) => String(x || "").toLowerCase().trim());
    const dC = h.findIndex((x) => x.includes("date"));
    const nC = h.findIndex((x) => x.includes("name"));
    const ciC = h.findIndex((x) => x.includes("clock in"));
    const coC = h.findIndex((x) => x.includes("clock out"));
    const hC = h.findIndex((x) => x.includes("productive") || x.includes("total"));
    const rC = h.findIndex((x) => x.includes("remark"));
    if (nC === -1) return;

    let lastDate = "";
    for (let i = hIdx + 1; i < json.length; i++) {
      const row = json[i];
      if (!row || row.every((c) => !c)) continue;
      const rd = dC >= 0 ? row[dC] : "";
      if (rd) lastDate = rd;
      const name = row[nC];
      if (!name || !String(name).trim()) continue;

      const ci = ciC >= 0 ? String(row[ciC] || "-") : "-";
      const co = coC >= 0 ? String(row[coC] || "-") : "-";
      const rm = rC >= 0 ? String(row[rC] || "") : "";
      let th = 0;
      if (hC >= 0 && row[hC]) {
        const v = row[hC];
        if (typeof v === "number") th = v;
        else {
          const mt = String(v).match(/(\d+):(\d+)/);
          if (mt) th = parseInt(mt[1]) + parseInt(mt[2]) / 60;
          else th = parseFloat(v) || 0;
        }
      }
      const lc = row[row.length - 1];
      if (th === 0 && lc && typeof lc === "number" && lc > 0 && lc < 24) th = lc;

      let cim = null;
      const cs = String(ci).replace(/\s/g, "");
      if (cs !== "-" && cs !== "" && !cs.includes("#")) {
        const tm = cs.match(/(\d{1,2}):(\d{2})/);
        if (tm) {
          let hr = parseInt(tm[1]), mn = parseInt(tm[2]);
          if (cs.toLowerCase().includes("pm") && hr < 12) hr += 12;
          if (cs.toLowerCase().includes("am") && hr === 12) hr = 0;
          if (!/am|pm/i.test(cs) && hr >= 1 && hr <= 6) hr += 12;
          cim = hr * 60 + mn;
        }
      }

      let pd = "", dm = null;
      const ds = String(lastDate);
      if (ds) {
        const mx = ds.match(/(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})/);
        if (mx) {
          const a = parseInt(mx[1]), b = parseInt(mx[2]), c = parseInt(mx[3]);
          if (a > 12) { pd = `${a}/${b}/${c}`; dm = b; }
          else if (b > 12) { pd = `${b}/${a}/${c}`; dm = a; }
          else { pd = `${a}/${b}/${c}`; dm = b; }
          if (c > 100) detYear = c;
        }
      }
      if (dm && !detMonth) detMonth = dm;
      allRows.push({ date: pd || ds, name: String(name).trim(), ci, co, th, rm: rm.replace(/\\n/g, " ").trim(), cim });
    }
  });

  if (!allRows.length) throw new Error("No attendance data found");
  if (!detMonth) detMonth = 7;

  const lT = 9 * 60 + 45;
  const latC = {}, shC = {}, slC = {}, elC = {};
  const wR = {};

  // Deduplicate by date+name, keeping the entry with more data
  const dedupMap = {};
  allRows.forEach((r) => {
    if (!r.name) return;
    const key = (r.date + "|" + r.name).toLowerCase();
    if (dedupMap[key]) {
      // Keep entry with more hours or more data
      if (r.th > dedupMap[key].th) dedupMap[key] = r;
    } else {
      dedupMap[key] = r;
    }
  });
  const uniqueRows = Object.values(dedupMap);

  uniqueRows.forEach((r) => {
    if (!r.name) return;
    if (r.cim && r.cim > lT) latC[r.name] = (latC[r.name] || 0) + 1;
    const isL = r.rm && /^(SL|EL|AL|UL|WFH)$/i.test(r.rm.split(" ")[0].replace(/[()]/g, ""));
    if (r.th > 0 && r.th < 7.5 && !isL) shC[r.name] = (shC[r.name] || 0) + 1;
    const ru = r.rm.toUpperCase();
    if (ru.includes("SL")) slC[r.name] = (slC[r.name] || 0) + 1;
    if (ru.includes("EL")) elC[r.name] = (elC[r.name] || 0) + 1;
    if (r.date) {
      const p = r.date.match(/(\d{1,2})/);
      if (p) {
        const day = parseInt(p[1]);
        let wn = day <= 5 ? "w1" : day <= 12 ? "w2" : day <= 19 ? "w3" : day <= 26 ? "w4" : "w5";
        if (!wR[wn]) wR[wn] = [];
        let hd = "-";
        if (r.th > 0) {
          const hh = Math.floor(r.th), mm = Math.round((r.th - hh) * 60);
          hd = `${hh}h ${mm}m`;
        }
        wR[wn].push({ date: r.date, name: r.name, ci: r.ci, co: r.co, hrs: hd, rm: r.rm });
      }
    }
  });

  const late = Object.entries(latC).map(([n, c]) => ({ name: n, count: c })).sort((a, b) => b.count - a.count);
  const short = Object.entries(shC).map(([n, c]) => ({ name: n, count: c })).sort((a, b) => b.count - a.count);
  const sleN = new Set([...Object.keys(slC), ...Object.keys(elC)]);
  const sle = Array.from(sleN).map((n) => ({ name: n, sl: slC[n] || 0, el: elC[n] || 0 })).sort((a, b) => b.sl + b.el - (a.sl + a.el));
  const mNames = ["","January","February","March","April","May","June","July","August","September","October","November","December"];

  return {
    monthKey: `${detYear}-${detMonth}`,
    monthLabel: `${mNames[detMonth]} ${detYear}`,
    data: { late, short, sle, weekly: wR },
    count: allRows.length,
  };
}

// ========== IN/OUT REPORT PARSER (raw HR biometric export) ==========
export async function parseInOutReport(buffer, filename) {
  let rows;
  if (filename?.toLowerCase().endsWith(".pdf")) {
    const text = await extractPdfText(buffer);
    rows = pdfTextToRows(text);
  } else {
    const wb = XLSX.read(buffer, { type: "array", cellDates: true });
    const sn = wb.SheetNames[0];
    rows = XLSX.utils.sheet_to_json(wb.Sheets[sn], { header: 1, raw: false });
  }
  
  const header = rows[0].map(h => String(h || "").toLowerCase().trim());
  const dateCol = header.findIndex(h => h.includes("empdate") || h.includes("date"));
  const nameCol = header.findIndex(h => h === "name" || h.includes("name"));
  
  // Find all CheckIn/CheckOut column pairs
  const checkCols = [];
  for (let i = 0; i < header.length; i++) {
    const m = header[i].match(/checkin(\d+)/);
    if (m) {
      const outIdx = header.findIndex(h => h === "checkout" + m[1]);
      if (outIdx >= 0) checkCols.push({ inCol: i, outCol: outIdx });
    }
  }
  
  if (dateCol < 0 || nameCol < 0 || !checkCols.length) {
    throw new Error("Not a valid In/Out Report format");
  }

  const MN = ["jan","feb","mar","apr","may","jun","jul","aug","sep","oct","nov","dec"];
  let detMonth = null, detYear = 2026;
  MN.forEach((m, i) => { if (filename.toLowerCase().includes(m)) detMonth = i + 1; });

  const lT = 9 * 60 + 45; // 9:45 AM
  const latC = {}, shC = {}, slC = {}, elC = {};
  const latD = {}, shD = {}; // per-person occurrence detail: date + exact time, for the click-through view
  const wR = {};
  let totalRows = 0;

  // First pass: collect all entries and deduplicate by date+name
  const seen = {};
  const entries = [];
  
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    if (!row || !row[dateCol]) continue;
    const name = String(row[nameCol] || "").trim();
    if (!name) continue;

    const ds = String(row[dateCol]);
    let day = 1, month = 1, year = 2026, pd = ds;
    const dm = ds.match(/(\d{4})[\/-](\d{1,2})[\/-](\d{1,2})/);
    if (dm) {
      year = parseInt(dm[1]); month = parseInt(dm[2]); day = parseInt(dm[3]);
      detYear = year;
      pd = day + "/" + month + "/" + year;
    } else {
      // M/D/YY or MM/DD/YY — 2-digit year, month first (seen in CheckTime's export, e.g. "9/2/26").
      const dm2 = ds.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2})$/);
      if (dm2) {
        month = parseInt(dm2[1]); day = parseInt(dm2[2]); year = 2000 + parseInt(dm2[3]);
        detYear = year;
        pd = day + "/" + month + "/" + year;
      }
    }
    if (!detMonth) detMonth = month;

    const firstIn = row[checkCols[0].inCol] ? String(row[checkCols[0].inCol]).trim() : "";
    let cim = null;
    if (firstIn) {
      const tm = firstIn.match(/(\d{1,2}):(\d{2})/);
      if (tm) cim = parseInt(tm[1]) * 60 + parseInt(tm[2]);
    }

    // Clock Out is simply whichever time value is LATEST in the row, scanning every check-in
    // AND check-out column together — not just the columns literally tagged "CheckOut". Real
    // device exports sometimes log the day's actual last punch under a CheckIn-numbered
    // column by mistake, and only looking at CheckOut columns would miss it. This is the
    // permanent rule going forward, not a one-off.
    let lastOut = "", lastOutTime = null;
    for (const cc of checkCols) {
      for (const col of [cc.inCol, cc.outCol]) {
        const v = row[col];
        if (!v || !String(v).trim()) continue;
        const s = String(v).trim();
        const tm = s.match(/(\d{1,2}):(\d{2})/);
        if (!tm) continue;
        const mins = parseInt(tm[1]) * 60 + parseInt(tm[2]);
        if (lastOutTime === null || mins > lastOutTime) { lastOutTime = mins; lastOut = s; }
      }
    }

    // Count how many check columns have data (to pick the most complete entry)
    let dataCount = 0;
    for (const cc of checkCols) {
      if (row[cc.inCol] && String(row[cc.inCol]).trim()) dataCount++;
      if (row[cc.outCol] && String(row[cc.outCol]).trim()) dataCount++;
    }

    const key = pd + "|" + name.toLowerCase();
    if (seen[key]) {
      // Duplicate found: keep the one with more check-in/out data
      if (dataCount > seen[key].dataCount) {
        seen[key] = { idx: entries.length, dataCount };
        entries.push({ name, day, month, year, pd, firstIn, cim, lastOut, lastOutTime, skip: false });
        entries[seen[key].idx - 1] && (entries.filter(e => e.pd === pd && e.name.toLowerCase() === name.toLowerCase() && e !== entries[entries.length-1]).forEach(e => e.skip = true));
      } else {
        continue; // Skip this duplicate, existing one is better
      }
    } else {
      seen[key] = { idx: entries.length, dataCount };
      entries.push({ name, day, month, year, pd, firstIn, cim, lastOut, lastOutTime, skip: false });
    }
  }

  // Second pass: process deduplicated entries
  for (const e of entries) {
    if (e.skip) continue;
    totalRows++;

    let th = 0;
    if (e.cim !== null && e.lastOutTime !== null && e.lastOutTime > e.cim) {
      th = (e.lastOutTime - e.cim) / 60;
      if (th > 5) th -= 1;
    }

    if (e.cim && e.cim > lT) {
      latC[e.name] = (latC[e.name] || 0) + 1;
      (latD[e.name] = latD[e.name] || []).push({ date: e.pd, time: e.firstIn });
    }
    if (th > 0 && th < 7.5) {
      shC[e.name] = (shC[e.name] || 0) + 1;
      const hh = Math.floor(th), mm = Math.round((th - hh) * 60);
      (shD[e.name] = shD[e.name] || []).push({ date: e.pd, ci: e.firstIn || "-", co: e.lastOut || "-", hrs: hh + "h " + mm + "m" });
    }

    const wn = e.day <= 7 ? "w1" : e.day <= 14 ? "w2" : e.day <= 21 ? "w3" : e.day <= 28 ? "w4" : "w5";
    if (!wR[wn]) wR[wn] = [];
    let hd = "-";
    if (th > 0) {
      const hh = Math.floor(th), mm = Math.round((th - hh) * 60);
      hd = hh + "h " + mm + "m";
    }
    wR[wn].push({ date: e.pd, name: e.name, ci: e.firstIn || "-", co: e.lastOut || "-", hrs: hd, rm: "" });
  }

  if (!totalRows) throw new Error("No attendance data found");
  if (!detMonth) detMonth = new Date().getMonth() + 1;

  const mNames = ["","January","February","March","April","May","June","July","August","September","October","November","December"];
  // Sort each person's occurrences chronologically (by day-of-month) so the detail view reads
  // in a sensible order, not sheet order.
  const dayOf = (pd) => parseInt(String(pd).split("/")[0], 10) || 0;
  Object.values(latD).forEach(arr => arr.sort((a, b) => dayOf(a.date) - dayOf(b.date)));
  Object.values(shD).forEach(arr => arr.sort((a, b) => dayOf(a.date) - dayOf(b.date)));
  const late = Object.entries(latC).map(([n, c]) => ({ name: n, count: c, details: latD[n] || [] })).sort((a, b) => b.count - a.count);
  const short = Object.entries(shC).map(([n, c]) => ({ name: n, count: c, details: shD[n] || [] })).sort((a, b) => b.count - a.count);
  const sleN = new Set([...Object.keys(slC), ...Object.keys(elC)]);
  const sle = Array.from(sleN).map(n => ({ name: n, sl: slC[n] || 0, el: elC[n] || 0 })).sort((a, b) => (b.sl + b.el) - (a.sl + a.el));

  return {
    monthKey: detYear + "-" + detMonth,
    monthLabel: mNames[detMonth] + " " + detYear,
    data: { late, short, sle, weekly: wR },
    count: totalRows,
  };
}

// ========== AUTO-DETECT: figures out which format and calls the right parser ==========
// ========== READ ATTENDANCE SUMMARY DIRECTLY FROM EXCEL ==========
function parseAttendanceSummary(wb, filename) {
  const summarySheet = wb.SheetNames.find(s => 
    s.toLowerCase().includes("summary") || s.toLowerCase().includes("attendance")
  );
  if (!summarySheet) return null;

  const ws = wb.Sheets[summarySheet];
  const rows = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true });
  
  const late = [];
  const short = [];
  const sle = [];

  // Scan ALL columns for section headers and read tables below them
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r];
    if (!row) continue;

    for (let c = 0; c < row.length; c++) {
      const cell = String(row[c] || "").toLowerCase();
      
      // Found "Late Clock-Ins" header
      if (cell.includes("late clock-in") || cell.includes("late clock in")) {
        // Skip to the header row (Employee Name | Count)
        let dataStart = r + 1;
        for (let s = r + 1; s < Math.min(r + 4, rows.length); s++) {
          if (rows[s]?.[c] && String(rows[s][c]).toLowerCase().includes("employee")) { dataStart = s + 1; break; }
        }
        // Read data rows from column c (name) and c+1 (count)
        for (let d = dataStart; d < rows.length; d++) {
          const name = rows[d]?.[c];
          const count = rows[d]?.[c + 1];
          if (!name || String(name).trim() === "" || String(name).toLowerCase().includes("employee")) break;
          if (typeof count === "number" || (count && !isNaN(parseFloat(count)))) {
            late.push({ name: String(name).trim(), count: Math.round(parseFloat(count)) });
          }
        }
      }

      // Found "Short Hours" header
      if (cell.includes("short hour")) {
        let dataStart = r + 1;
        for (let s = r + 1; s < Math.min(r + 4, rows.length); s++) {
          if (rows[s]?.[c] && String(rows[s][c]).toLowerCase().includes("employee")) { dataStart = s + 1; break; }
        }
        for (let d = dataStart; d < rows.length; d++) {
          const name = rows[d]?.[c];
          const count = rows[d]?.[c + 1];
          if (!name || String(name).trim() === "" || String(name).toLowerCase().includes("employee")) break;
          if (typeof count === "number" || (count && !isNaN(parseFloat(count)))) {
            short.push({ name: String(name).trim(), count: Math.round(parseFloat(count)) });
          }
        }
      }

      // Found "SL/EL" header
      if (cell.includes("sl/el") || cell.includes("sl / el") || cell.includes("frequent sl")) {
        let dataStart = r + 1;
        for (let s = r + 1; s < Math.min(r + 4, rows.length); s++) {
          if (rows[s]?.[c] && String(rows[s][c]).toLowerCase().includes("employee")) { dataStart = s + 1; break; }
        }
        for (let d = dataStart; d < rows.length; d++) {
          const name = rows[d]?.[c];
          const sl = rows[d]?.[c + 1];
          const el = rows[d]?.[c + 2];
          if (!name || String(name).trim() === "" || String(name).toLowerCase().includes("employee")) break;
          const slNum = parseFloat(sl) || 0;
          const elNum = parseFloat(el) || 0;
          if (slNum > 0 || elNum > 0) {
            sle.push({ name: String(name).trim(), sl: Math.round(slNum), el: Math.round(elNum) });
          }
        }
      }
    }
  }

  if (late.length === 0 && short.length === 0 && sle.length === 0) return null;

  late.sort((a, b) => b.count - a.count);
  short.sort((a, b) => b.count - a.count);
  sle.sort((a, b) => (b.sl + b.el) - (a.sl + a.el));

  // Build weekly data from daily sheets
  const weekly = {};
  wb.SheetNames.forEach(sn => {
    if (sn.toLowerCase().includes("summary") || sn.toLowerCase().includes("flag")) return;
    const json = XLSX.utils.sheet_to_json(wb.Sheets[sn], { header: 1, raw: false });
    let hIdx = -1;
    for (let i = 0; i < Math.min(5, json.length); i++) {
      if (json[i]?.some(c => String(c || "").toLowerCase().includes("names") || String(c || "").toLowerCase().includes("clock in"))) { hIdx = i; break; }
    }
    if (hIdx === -1) return;
    const h = json[hIdx].map(x => String(x || "").toLowerCase().trim());
    const dC = h.findIndex(x => x.includes("date"));
    const nC = h.findIndex(x => x.includes("name"));
    const ciC = h.findIndex(x => x.includes("clock in"));
    const coC = h.findIndex(x => x.includes("clock out"));
    const hC = h.findIndex(x => x.includes("productive") || x.includes("total"));
    const rC = h.findIndex(x => x.includes("remark"));
    if (nC === -1) return;
    let lastDate = "";
    for (let i = hIdx + 1; i < json.length; i++) {
      const row = json[i]; if (!row || row.every(c => !c)) continue;
      const rd = dC >= 0 ? row[dC] : ""; if (rd) lastDate = rd;
      const name = row[nC]; if (!name || !String(name).trim()) continue;
      const ci = ciC >= 0 ? String(row[ciC] || "-") : "-";
      const co = coC >= 0 ? String(row[coC] || "-") : "-";
      const rm = rC >= 0 ? String(row[rC] || "") : "";
      let th = 0;
      if (hC >= 0 && row[hC]) { const v = row[hC]; if (typeof v === "number") th = v; else { const mt = String(v).match(/(\d+):(\d+)/); if (mt) th = parseInt(mt[1]) + parseInt(mt[2]) / 60; else th = parseFloat(v) || 0; } }
      const pd = String(lastDate);
      const dm = pd.match(/(\d{1,2})/);
      if (dm) {
        const day = parseInt(dm[1]);
        const wn = day <= 7 ? "w1" : day <= 14 ? "w2" : day <= 21 ? "w3" : day <= 28 ? "w4" : "w5";
        if (!weekly[wn]) weekly[wn] = [];
        let hd = "-";
        if (th > 0) { const hh = Math.floor(th), mm = Math.round((th - hh) * 60); hd = hh + "h " + mm + "m"; }
        weekly[wn].push({ date: pd, name: String(name).trim(), ci, co, hrs: hd, rm: rm.replace(/\\n/g, " ").trim() });
      }
    }
  });

  // Detect month from filename
  const MN = ["jan","feb","mar","apr","may","jun","jul","aug","sep","oct","nov","dec"];
  let detMonth = null, detYear = 2026;
  MN.forEach((m, i) => { if (filename.toLowerCase().includes(m)) detMonth = i + 1; });
  if (!detMonth) detMonth = new Date().getMonth() + 1;
  const mNames = ["","January","February","March","April","May","June","July","August","September","October","November","December"];

  return {
    monthKey: detYear + "-" + detMonth,
    monthLabel: mNames[detMonth] + " " + detYear,
    data: { late, short, sle, weekly },
    count: late.length + short.length + sle.length,
  };
}

// ========== KAKITANGAN "GROUP ATTENDANCE SUMMARY" PARSER ==========
// Kakitangan exports one workbook per group: an "In Office" sheet and an "Out of Office" sheet
// (a person is listed on both), with one column per day in the date range — a whole week or a
// single day, it doesn't matter, the day columns are read from the header. A day cell is one of:
//   "Working Day (09:38 , 18:08)"   -> present, first punch / last punch
//   "Absent"                        -> no punch on a scheduled day
//   "Annual" / "Sick" (+ optional "(09:44 , 14:26)") -> leave; punches present = half day
// Both sheets are merged per person per day: a day only counts as absent when it is absent on
// BOTH sheets (someone who worked Out of Office is "Absent" on the In Office sheet and vice versa).
const KK_LEAVE_CODES = {
  annual: "AL", sick: "SL", emergency: "EL", unpaid: "UL", replacement: "RL",
  birthday: "BL", compassionate: "CL", hospitalization: "HL", hospitalisation: "HL", maternity: "ML",
};
const KK_MONTHS = ["", "January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

function kkMins(t) {
  const m = String(t || "").match(/(\d{1,2}):(\d{2})/);
  return m ? parseInt(m[1], 10) * 60 + parseInt(m[2], 10) : null;
}

function kkDateOf(headerCell) {
  const m = String(headerCell || "").trim().match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  return m ? { y: +m[1], m: +m[2], d: +m[3] } : null;
}

function kkFindHeader(rows) {
  for (let r = 0; r < Math.min(rows.length, 15); r++) {
    const cells = (rows[r] || []).map(c => String(c == null ? "" : c).trim());
    if (cells[0].toLowerCase() === "name" && cells.some(c => kkDateOf(c)) && cells.some(c => /worked day/i.test(c))) return r;
  }
  return -1;
}

export function isKakitanganWorkbook(wb) {
  return wb.SheetNames.some(sn => {
    const rows = XLSX.utils.sheet_to_json(wb.Sheets[sn], { header: 1, raw: true, defval: "" });
    return kkFindHeader(rows) !== -1;
  });
}

function kkParseCell(raw) {
  const s = String(raw == null ? "" : raw).trim();
  if (!s) return { kind: "none" };
  const inner = s.match(/\(([^)]*)\)\s*$/);
  const times = inner ? (inner[1].match(/\d{1,2}:\d{2}/g) || []) : [];
  const inT = times[0] || "", outT = times[1] || "";
  const label = s.replace(/\([^)]*\)\s*$/, "").trim();
  const low = label.toLowerCase();
  if (low === "absent") return { kind: "absent" };
  if (low === "working day") return { kind: "work", inT, outT };
  if (/no record/.test(low)) return { kind: "none" };
  const code = KK_LEAVE_CODES[low.replace(/\s*leave$/, "")];
  if (code) return { kind: "leave", code, inT, outT };
  return { kind: "other", label, inT, outT };
}

// Same rule the earlier In/Out reports used: hours = last punch - first punch, minus a 1h break
// when the day is longer than 5h. A clock-out that is missing, or earlier than (or within an
// hour of) the clock-in, is a bad punch (forgot to tap out, punched the next morning): hours can't
// be worked out, so it is shown as "-" and flagged instead of being counted as a short day.
function kkHours(inT, outT) {
  const a = kkMins(inT), b = kkMins(outT);
  if (a === null) return { hrs: "-", flag: "" };
  if (b === null) return { hrs: "-", flag: "No clock-out recorded" };
  if (b - a < 60) return { hrs: "-", flag: "Clock-out is missing or earlier than clock-in, so hours can't be worked out" };
  let th = (b - a) / 60;
  if (th > 5) th -= 1;
  let hh = Math.floor(th), mm = Math.round((th - hh) * 60);
  if (mm === 60) { hh += 1; mm = 0; }
  return { hrs: `${hh}h ${mm}m`, flag: "" };
}

function attWeekKey(dateStr) {
  const day = parseInt(String(dateStr).split("/")[0], 10) || 1;
  return day <= 7 ? "w1" : day <= 14 ? "w2" : day <= 21 ? "w3" : day <= 28 ? "w4" : "w5";
}

// Late (first punch after 9:45) and Short (under 7.5 productive hours) from a flat list of daily
// rows. Used by both the parser and the merge-on-upload step so the two can never disagree.
// Absent rows, half-day leave and bad punches never count as short; a morning off (half-day AM
// leave) never counts as late.
export function deriveLateShort(rows) {
  const lT = 9 * 60 + 45;
  const latC = {}, latD = {}, shC = {}, shD = {};
  rows.forEach(r => {
    if (r.st === "absent" || r.st === "leave" || r.st === "other") return;
    if (r.ci && r.ci !== "-" && !(r.lv && r.lvd === "half_am")) {
      const tm = String(r.ci).match(/(\d{1,2}):(\d{2})/);
      if (tm && parseInt(tm[1], 10) * 60 + parseInt(tm[2], 10) > lT) {
        latC[r.name] = (latC[r.name] || 0) + 1;
        (latD[r.name] = latD[r.name] || []).push({ date: r.date, time: r.ci });
      }
    }
    if (r.hrs && r.hrs !== "-" && !r.lv && !r.fl) {
      const hm = String(r.hrs).match(/(\d+)h\s*(\d+)m/);
      if (hm) {
        const th = (parseInt(hm[1], 10) * 60 + parseInt(hm[2], 10)) / 60;
        if (th > 0 && th < 7.5) {
          shC[r.name] = (shC[r.name] || 0) + 1;
          (shD[r.name] = shD[r.name] || []).push({ date: r.date, ci: r.ci, co: r.co, hrs: r.hrs });
        }
      }
    }
  });
  const dayOf = (pd) => parseInt(String(pd).split("/")[0], 10) || 0;
  Object.values(latD).forEach(arr => arr.sort((a, b) => dayOf(a.date) - dayOf(b.date)));
  Object.values(shD).forEach(arr => arr.sort((a, b) => dayOf(a.date) - dayOf(b.date)));
  const late = Object.entries(latC).map(([n, c]) => ({ name: n, count: c, details: latD[n] || [] })).sort((a, b) => b.count - a.count);
  const short = Object.entries(shC).map(([n, c]) => ({ name: n, count: c, details: shD[n] || [] })).sort((a, b) => b.count - a.count);
  return { late, short };
}

function parseKakitangan(wb) {
  const byDay = {}; // "name|y-m-d" -> { name, dt, cells: [one per sheet] }
  const summaries = {}, deptOf = {};
  let sheetsRead = 0;
  wb.SheetNames.forEach(sn => {
    const rows = XLSX.utils.sheet_to_json(wb.Sheets[sn], { header: 1, raw: true, defval: "" });
    const hIdx = kkFindHeader(rows);
    if (hIdx === -1) return;
    sheetsRead++;
    const header = rows[hIdx].map(c => String(c == null ? "" : c).trim());
    const dateCols = header.map((h, i) => ({ i, dt: kkDateOf(h) })).filter(x => x.dt);
    const shiftCol = header.findIndex(h => /^shift name/i.test(h));
    const col = re => header.findIndex(h => re.test(h));
    const cDept = col(/^department/i), cSched = col(/^shift schedule day/i), cDur = col(/^total of shift duration/i),
      cAct = col(/^actual worked day/i), cStd = col(/^total standard worked/i), cOt = col(/^total ot worked/i),
      cTot = col(/^total worked hour/i), cAbs = col(/^total absent/i);
    const num = (row, c) => { const v = parseFloat(c >= 0 ? row[c] : 0); return isNaN(v) ? 0 : v; };
    const first = dateCols[0] ? dateCols[0].dt : null, lastD = dateCols.length ? dateCols[dateCols.length - 1].dt : null;
    for (let r = hIdx + 1; r < rows.length; r++) {
      const row = rows[r] || [];
      const name = String(row[0] == null ? "" : row[0]).replace(/\s+/g, " ").trim();
      // The company's own placeholder account ("Edunexa AI Sdn Bhd") is not a person.
      if (!name || /\b(sdn|bhd)\b/i.test(name)) continue;
      if (first) {
        const sk = `${name.toLowerCase()}|${first.y}-${first.m}-${first.d}`;
        const sm = summaries[sk] || (summaries[sk] = { name, dept: "", from: `${first.d}/${first.m}/${first.y}`, to: `${lastD.d}/${lastD.m}/${lastD.y}`, sched: 0, dur: 0, actual: 0, std: 0, ot: 0, total: 0, absentSheet: 0, shifts: [] });
        if (cDept >= 0 && row[cDept]) sm.dept = String(row[cDept]).trim();
        sm.sched = Math.max(sm.sched, num(row, cSched)); sm.dur = Math.max(sm.dur, num(row, cDur));
        sm.actual += num(row, cAct); sm.std += num(row, cStd); sm.ot += num(row, cOt); sm.total += num(row, cTot);
        sm.shifts.push(String((shiftCol >= 0 && row[shiftCol]) || sn).trim());
        deptOf[name.toLowerCase()] = sm.dept;
      }
      const shift = String((shiftCol >= 0 && row[shiftCol]) || sn).trim();
      dateCols.forEach(({ i, dt }) => {
        const key = `${name.toLowerCase()}|${dt.y}-${dt.m}-${dt.d}`;
        if (!byDay[key]) byDay[key] = { name, dt, cells: [] };
        byDay[key].cells.push({ shift, ...kkParseCell(row[i]) });
      });
    }
  });
  if (!sheetsRead) return null;

  const rowsByMonth = {};
  Object.values(byDay).forEach(({ name, dt, cells }) => {
    const date = `${dt.d}/${dt.m}/${dt.y}`;
    const work = cells.filter(c => c.kind === "work");
    const leaveP = cells.filter(c => c.kind === "leave" && c.inT);
    const leaveF = cells.filter(c => c.kind === "leave" && !c.inT);
    const other = cells.filter(c => c.kind === "other");
    const absent = cells.some(c => c.kind === "absent");

    const earliestIn = list => list.map(c => c.inT).filter(Boolean).sort((a, b) => kkMins(a) - kkMins(b))[0] || "";
    const latestOut = list => list.map(c => c.outT).filter(Boolean).sort((a, b) => kkMins(b) - kkMins(a))[0] || "";
    const shiftOf = list => { const u = Array.from(new Set(list.map(c => c.shift))); return u.length > 1 ? "In + Out of Office" : (u[0] || ""); };

    let row = null;
    if (work.length) {
      const inT = earliestIn(work), outT = latestOut(work), h = kkHours(inT, outT);
      row = { date, name, ci: inT || "-", co: outT || "-", hrs: h.hrs, rm: "", st: "present", sh: shiftOf(work), fl: h.flag };
    } else if (leaveP.length) {
      const inT = earliestIn(leaveP), outT = latestOut(leaveP), h = kkHours(inT, outT);
      row = { date, name, ci: inT || "-", co: outT || "-", hrs: h.hrs, rm: "", st: "present", sh: shiftOf(leaveP), fl: h.flag,
        lv: leaveP[0].code, lvd: kkMins(inT) >= 12 * 60 ? "half_am" : "half_pm" };
    } else if (leaveF.length) {
      row = { date, name, ci: "-", co: "-", hrs: "-", rm: "", st: "leave", sh: "", fl: "", lv: leaveF[0].code, lvd: "full" };
    } else if (other.length) {
      row = { date, name, ci: "-", co: "-", hrs: "-", rm: other[0].label, st: "other", sh: "", fl: "" };
    } else if (absent) {
      row = { date, name, ci: "-", co: "-", hrs: "-", rm: "", st: "absent", sh: "", fl: "" };
    }
    if (!row) return;
    row.src = "kk";
    if (deptOf[name.toLowerCase()]) row.dp = deptOf[name.toLowerCase()];
    if (!row.fl) delete row.fl;
    const mk = `${dt.y}-${dt.m}`;
    (rowsByMonth[mk] = rowsByMonth[mk] || { y: dt.y, m: dt.m, rows: [] }).rows.push(row);
  });

  const dmyKey = (d) => { const [dd, mm, yy] = String(d).split("/").map(Number); return (yy || 0) * 10000 + (mm || 0) * 100 + (dd || 0); };
  const batches = Object.entries(rowsByMonth)
    .sort((a, b) => (a[1].y * 100 + a[1].m) - (b[1].y * 100 + b[1].m))
    .map(([monthKey, { y, m, rows }]) => {
      const weekly = {};
      rows.sort((a, b) => dmyKey(a.date) - dmyKey(b.date) || a.name.localeCompare(b.name));
      rows.forEach(r => { (weekly[attWeekKey(r.date)] = weekly[attWeekKey(r.date)] || []).push(r); });
      const { late, short } = deriveLateShort(rows);
      const kk = {};
      Object.entries(summaries).forEach(([k, v]) => { const [dd, mm] = v.from.split("/").map(Number); if (mm === m) kk[k] = { ...v, shifts: Array.from(new Set(v.shifts)).join(" + ") }; });
      return { monthKey, monthLabel: `${KK_MONTHS[m]} ${y}`, data: { late, short, sle: [], weekly, kk }, count: rows.length };
    });
  if (!batches.length) throw new Error("No attendance rows found in this Kakitangan report");
  return { ...batches[0], batches };
}

export async function parseAttendanceAuto(buffer, filename) {
  if (filename?.toLowerCase().endsWith(".pdf")) {
    return parseInOutReport(buffer, filename);
  }
  const wb = XLSX.read(buffer, { type: "array", cellDates: true });

  // Kakitangan "Group Attendance Summary" (weekly or daily) — the current source of attendance.
  if (isKakitanganWorkbook(wb)) return parseKakitangan(wb);

  // Try reading the Attendance Summary sheet directly first (most accurate)
  const summaryResult = parseAttendanceSummary(wb, filename);
  if (summaryResult) return summaryResult;

  // Fall back to raw data parsing
  const sn = wb.SheetNames[0];
  const rows = XLSX.utils.sheet_to_json(wb.Sheets[sn], { header: 1, raw: false });
  const header = rows[0]?.map(h => String(h || "").toLowerCase().trim()) || [];
  
  const hasCheckIn1 = header.some(h => h.includes("checkin1"));
  
  if (hasCheckIn1) {
    return parseInOutReport(buffer, filename);
  } else {
    return parseAttendance(buffer, filename);
  }
}


// ========== WEEKLY KPI PARSER ==========
function normalizeMonth(m) {
  const s = String(m || "").trim().toLowerCase();
  const map = { january:"Jan", february:"Feb", march:"Mar", april:"Apr", may:"May", june:"Jun",
    july:"Jul", august:"Aug", september:"Sep", october:"Oct", november:"Nov", december:"Dec",
    jan:"Jan", feb:"Feb", mar:"Mar", apr:"Apr", jun:"Jun", jul:"Jul", aug:"Aug", sep:"Sep", sept:"Sep", oct:"Oct", nov:"Nov", dec:"Dec" };
  return map[s] || (s.charAt(0).toUpperCase() + s.slice(1, 3));
}

export function parseWeeklyKPI(buffer, filename) {
  const wb = XLSX.read(buffer, { type: "array", cellDates: true });
  const allEntries = [];

  // Parse Content and Video sheets (same structure)
  ["Content", "Video"].forEach(team => {
    const sn = wb.SheetNames.find(s => s.toLowerCase() === team.toLowerCase());
    if (!sn) return;
    const rows = XLSX.utils.sheet_to_json(wb.Sheets[sn], { header: 1, raw: true });
    let lastMonth = "", lastWeek = "", lastName = "";

    for (let i = 2; i < rows.length; i++) {
      const row = rows[i];
      if (!row || row.every(c => !c && c !== 0)) continue;

      const month = row[0] ? String(row[0]).trim() : "";
      const week = row[1] ? String(Math.round(parseFloat(row[1]))) : "";
      const name = row[3] ? String(row[3]).trim() : "";
      const target = row[4] ? String(row[4]).trim() : "";
      const completed = row[6] !== null && row[6] !== undefined ? String(row[6]).trim() : "";
      const progress = row[9] !== null && row[9] !== undefined ? parseFloat(row[9]) : null;
      const notes = row[10] ? String(row[10]).trim() : "";
      const status = row[11] ? String(row[11]).trim() : "";
      const links = row[12] ? String(row[12]).trim() : "";

      if (month) lastMonth = normalizeMonth(month);
      if (week) lastWeek = week;
      if (name) lastName = name;

      if (!name) continue;
      if (!lastMonth || !lastWeek) continue;

      allEntries.push({
        month: lastMonth, week: lastWeek, team, employee: name,
        target, completed,
        kpiPct: (progress !== null && !isNaN(progress)) ? progress : null,
        notes, status, links,
      });
    }
  });

  // Parse Design sheet (different columns: Efficiency in C8, Progress in C11)
  const designSn = wb.SheetNames.find(s => s.toLowerCase() === "design");
  if (designSn) {
    const rows = XLSX.utils.sheet_to_json(wb.Sheets[designSn], { header: 1, raw: true });
    let lastMonth = "", lastWeek = "";

    for (let i = 2; i < rows.length; i++) {
      const row = rows[i];
      if (!row || row.every(c => !c && c !== 0)) continue;

      const month = row[0] ? String(row[0]).trim() : "";
      const week = row[1] ? String(Math.round(parseFloat(row[1]))) : "";
      const name = row[3] ? String(row[3]).trim() : "";
      const tasks = row[4] !== null ? String(row[4]) : "";
      const estTime = row[5] !== null ? String(row[5]) : "";
      const prodTime = row[6] !== null ? String(row[6]) : "";
      const efficiency = row[7] !== null ? parseFloat(row[7]) : null;
      const status = row[12] ? String(row[12]).trim() : "";
      const links = row[13] ? String(row[13]).trim() : "";

      if (month) lastMonth = normalizeMonth(month);
      if (week) lastWeek = week;
      if (!name || !lastMonth || !lastWeek) continue;

      allEntries.push({
        month: lastMonth, week: lastWeek, team: "Design", employee: name,
        target: tasks + " tasks, " + estTime + "h est",
        completed: prodTime + "h produced",
        kpiPct: (efficiency !== null && !isNaN(efficiency)) ? efficiency : null,
        notes: "", status, links,
      });
    }
  }

  if (!allEntries.length) throw new Error("No KPI data found in Content, Video, or Design sheets");
  return { entries: allEntries, count: allEntries.length };
}

// ========== PARSE PASTED CSV ==========
export function parsePastedCSV(text) {
  const lines = text.trim().split("\n").map(l => l.split(/[,\t]/).map(c => c.trim().replace(/^"|"$/g, "")));
  if (lines.length < 2) throw new Error("Need at least a header row and one data row");
  
  const h = lines[0].map(x => x.toLowerCase());
  const teamCol = h.findIndex(x => x === "team");
  const nameCol = h.findIndex(x => x === "name" || x.includes("employee"));
  const targetCol = h.findIndex(x => x.includes("target") || x.includes("task"));
  const estCol = h.findIndex(x => x.includes("estimated") || x.includes("est"));
  const prodCol = h.findIndex(x => x.includes("produced") || x.includes("time prod"));
  const completedCol = h.findIndex(x => x.includes("completed") || x.includes("actual"));
  const progressCol = h.findIndex(x => x.includes("progress") || x.includes("kpi"));

  if (nameCol === -1) throw new Error("Could not find Name/Employee column");

  const entries = [];
  for (let i = 1; i < lines.length; i++) {
    const row = lines[i];
    if (!row || row.every(c => !c)) continue;
    entries.push({
      team: teamCol >= 0 ? row[teamCol] || "" : "",
      employee: nameCol >= 0 ? row[nameCol] || "" : "",
      target: targetCol >= 0 ? row[targetCol] || "" : "",
      estimated: estCol >= 0 ? row[estCol] || "" : "",
      produced: prodCol >= 0 ? row[prodCol] || "" : "",
      completed: completedCol >= 0 ? row[completedCol] || "" : "",
      progress: progressCol >= 0 ? row[progressCol] || "" : "",
    });
  }
  return entries;
}

// ========== PEOPLE (ONBOARDING / OFFBOARDING) PARSER ==========
// Column layout (0-indexed, absolute from column A):
// B=1 Month, C=2 Join Date, D=3 Type, E=4 Staff, F=5 Key Date (confirmation/last day),
// G=6 Staff Folder, H=7 HR Recording, I=8 TL Recording, J=9 Plan,
// K-P=10-15 Probation Mth 1-6, Q=16 Confirmation Letter / Acceptance of resignation
function plCellText(ws, r, c) {
  const cell = ws[XLSX.utils.encode_cell({ r, c })];
  if (!cell) return "";
  const v = cell.w !== undefined ? cell.w : (cell.v !== undefined ? String(cell.v) : "");
  return String(v).trim();
}
function plCellLink(ws, r, c) {
  const cell = ws[XLSX.utils.encode_cell({ r, c })];
  return cell && cell.l ? cell.l.Target : null;
}
function plClean(v) {
  if (!v) return null;
  const s = String(v).trim();
  if (!s || s === "-" || /^na$/i.test(s) || /^nan$/i.test(s)) return null;
  return s;
}
function plLinkField(ws, r, textCol, linkCol) {
  const text = plClean(plCellText(ws, r, textCol));
  const url = plCellLink(ws, r, linkCol !== undefined ? linkCol : textCol);
  if (!text && !url) return null;
  return { text, url };
}

export function parsePeopleLifecycle(buffer, filename) {
  const wb = XLSX.read(buffer, { type: "array" });
  const sn = wb.SheetNames[0];
  const ws = wb.Sheets[sn];
  const ref = ws["!ref"] ? XLSX.utils.decode_range(ws["!ref"]) : { e: { r: 200 } };
  const maxRow = ref.e.r;

  // Locate the header row by finding one containing both "Staff" and "Onboarding" text
  let headerRow = -1;
  for (let r = 0; r <= Math.min(maxRow, 10); r++) {
    const staffCell = plCellText(ws, r, 4);
    const typeCell = plCellText(ws, r, 3);
    if (staffCell.toLowerCase() === "staff" && /onboarding/i.test(typeCell)) { headerRow = r; break; }
  }
  if (headerRow === -1) headerRow = 2; // fallback to observed layout

  const records = [];
  for (let r = headerRow + 1; r <= maxRow; r++) {
    const staffName = plClean(plCellText(ws, r, 4));
    if (!staffName) continue;
    const typeRaw = plCellText(ws, r, 3);
    const type = /off/i.test(typeRaw) ? "Offboarding" : "Onboarding";
    const confirmationLetter = plLinkField(ws, r, 16, 16);
    const status = type === "Onboarding" ? (confirmationLetter ? "Confirmed" : "Probation") : (confirmationLetter ? "Exited" : "Pending");

    records.push({
      month: plClean(plCellText(ws, r, 1)),
      type,
      status,
      staffName,
      joinDate: plClean(plCellText(ws, r, 2)),
      keyDate: plClean(plCellText(ws, r, 5)),
      links: {
        staffFolder: plLinkField(ws, r, 6, 6),
        hrRecording: plLinkField(ws, r, 7, 7),
        tlRecording: plLinkField(ws, r, 8, 8),
        plan: plLinkField(ws, r, 9, 9),
        confirmationLetter,
      },
      probation: {
        m1: plLinkField(ws, r, 10, 10),
        m2: plLinkField(ws, r, 11, 11),
        m3: plLinkField(ws, r, 12, 12),
        m4: plLinkField(ws, r, 13, 13),
        m5: plLinkField(ws, r, 14, 14),
        m6: plLinkField(ws, r, 15, 15),
      },
    });
  }

  if (!records.length) throw new Error("No onboarding/offboarding records found in the sheet");
  return { records, count: records.length };
}

// ========== STAFF MASTERLIST PARSER (Overview: date joined, folder, status) ==========
// Sheet columns (0-indexed): No.(0), Official Name(1), Work Email(2), Gender(3), Company(4),
// Department(5), Position(6), Reports To(7), Birthday(8), Phone(9), NRIC/Passport(10),
// Nationality(11), Working Location(12), Start Date(13), Employment Status(14), ... ,
// Staff Folder Checklist(23). Only Name/Company/Department/Start Date/Employment Status/Folder
// are imported — sensitive personal fields (NRIC, phone, address, birthday, gender, nationality,
// marital status) are intentionally never read or stored.
function mlCellValue(ws, r, c) {
  const cell = ws[XLSX.utils.encode_cell({ r, c })];
  if (!cell) return "";
  if (cell.v instanceof Date) return cell.v;
  return cell.w !== undefined ? cell.w : (cell.v !== undefined ? cell.v : "");
}
function mlToISODate(v) {
  if (!v) return null;
  if (v instanceof Date) return v.toISOString().split("T")[0];
  const s = String(v).trim();
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;
  m = s.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})/);
  if (m) { let [, d, mo, y] = m; y = y.length === 2 ? "20" + y : y; return `${y}-${mo.padStart(2, "0")}-${d.padStart(2, "0")}`; }
  return null;
}

export function parseStaffMasterlist(buffer, filename) {
  const wb = XLSX.read(buffer, { type: "array", cellDates: true });
  const sn = wb.SheetNames.find(n => /masterlist/i.test(n)) || wb.SheetNames[0];
  const ws = wb.Sheets[sn];
  const ref = ws["!ref"] ? XLSX.utils.decode_range(ws["!ref"]) : { e: { r: 200 } };

  const records = [];
  for (let r = 2; r <= ref.e.r; r++) {
    const no = mlCellValue(ws, r, 0);
    if (!no || isNaN(parseInt(no))) continue; // skips blank rows and the summary/count rows at the bottom
    const name = String(mlCellValue(ws, r, 1)).trim();
    if (!name) continue;
    const company = String(mlCellValue(ws, r, 4)).trim();
    const department = String(mlCellValue(ws, r, 5)).trim();
    const empStatus = String(mlCellValue(ws, r, 14)).trim();
    const folderRaw = String(mlCellValue(ws, r, 23)).trim();

    records.push({
      name,
      company: company || null,
      department: department || null,
      date_joined: mlToISODate(mlCellValue(ws, r, 13)),
      status: /confirmed/i.test(empStatus) ? "Confirmed" : "Probation",
      folder_url: folderRaw.startsWith("http") ? folderRaw : null,
    });
  }

  if (!records.length) throw new Error("No staff rows found in the masterlist");
  return { records, count: records.length };
}
