"use strict";
// Ruteplanlegger: tegn eller generer ruter på norsk topokart, se høydeprofil, og send ruten til Garmin-klokken.
// Ruting: BRouter (OpenStreetMap-data, høyde fra SRTM). Kart: Kartverket. Stedssøk: Nominatim (OpenStreetMap).
// Rutene lagres som ruter/<id>.json i det private lopeapp-repoet; GitHub-jobben (sky/send_ruter.py) sender dem
// som løype (course) til Garmin Connect og videre til klokken.

const API = "https://api.github.com";
const BROUTER = "https://brouter.de/brouter";
const BERGEN = [60.3913, 5.3221];
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
function el(tag, attr, ...barn) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attr || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else if (k === "style") e.style.cssText = v;
    else e.setAttribute(k, v);
  }
  for (const b of barn.flat()) if (b != null && b !== false) e.append(b instanceof Node ? b : String(b));
  return e;
}
function toast(t, ms = 3500) { const e = el("div", { class: "toast" }, t); document.body.append(e); setTimeout(() => e.remove(), ms); }
const komma = (x, d = 1) => x.toFixed(d).replace(".", ",");
const sekFra = (t) => { const m = String(t).trim().match(/^(\d{1,2})[:.,](\d{2})$/); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };
const tidTekst = (s) => { s = Math.round(s / 60); return s >= 60 ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}` : `${s} min`; };
const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

// ---------- Geometri ----------
const RAD = Math.PI / 180;
function avstand(a, b) { // meter
  const dLat = (b[0] - a[0]) * RAD, dLng = (b[1] - a[1]) * RAD;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * RAD) * Math.cos(b[0] * RAD) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(h));
}
function flytt(p, meter, retning) { // retning i grader fra nord
  const dLat = (meter * Math.cos(retning * RAD)) / 111320;
  const dLng = (meter * Math.sin(retning * RAD)) / (111320 * Math.cos(p[0] * RAD));
  return [p[0] + dLat, p[1] + dLng];
}
function dekodPolyline(s) {
  const ut = []; let i = 0, lat = 0, lng = 0;
  while (i < s.length) {
    for (const k of [0, 1]) {
      let res = 0, skift = 0, b;
      do { b = s.charCodeAt(i++) - 63; res |= (b & 0x1f) << skift; skift += 5; } while (b >= 0x20);
      const d = res & 1 ? ~(res >> 1) : res >> 1;
      if (k === 0) lat += d; else lng += d;
    }
    ut.push([lat / 1e5, lng / 1e5]);
  }
  return ut;
}

// ---------- Tilstand ----------
const rute = { id: null, navn: "", punkter: [], segmenter: [] }; // segment: {modus:"følg"|"rett"|"fast", profil, coords:[[lat,lng,ele]]}
let profil = localStorage.getItem("ruter_profil") || "hiking-mountain";
let modus = "tegn";
let historikk = [];
let ko = Promise.resolve();
const brouterCache = new Map();
let rundtur = { start: null, retning: -1, siste: null, bakker: localStorage.getItem("ruter_bakker") || "middels" };

function snapshot() { historikk.push(JSON.stringify({ punkter: rute.punkter, segmenter: rute.segmenter })); if (historikk.length > 60) historikk.shift(); }
function angre() {
  const s = historikk.pop(); if (!s) return;
  Object.assign(rute, JSON.parse(s)); tegnRute();
}
const iKo = (fn) => (ko = ko.then(fn).catch((e) => { console.error(e); toast(e.message || String(e)); }));

// ---------- Ruting ----------
let ventTeller = 0;
function vent(paa) { ventTeller += paa ? 1 : -1; $("#vent").classList.toggle("skjult", ventTeller <= 0); }
const brouter = (a, b, p) => brouterVia([a, b], p);
// «Terreng»: fjellstiprofilen der veier og fast dekke koster mer, så ruten velger sti der den kan
// og bruker vei bare som transport mellom stiene.
const PROFILER = { terreng: "profile=hiking-mountain&profile:path_preference=20" };
async function brouterVia(punkter, p) {
  const n = (x) => `${x[1].toFixed(6)},${x[0].toFixed(6)}`;
  const lonlats = punkter.map(n).join("|");
  const nokkel = `${p}|${lonlats}`;
  if (brouterCache.has(nokkel)) return brouterCache.get(nokkel);
  vent(true);
  try {
    let r, tekst;
    for (let forsok = 0; ; forsok++) { // den gratis rutetjenesten ber oss vente når den har mye å gjøre
      r = await fetch(`${BROUTER}?lonlats=${lonlats}&${PROFILER[p] || `profile=${p}`}&alternativeidx=0&format=geojson`, { signal: AbortSignal.timeout(25000) });
      tekst = await r.text();
      if (r.ok || forsok >= 3 || !/retry later|watchdog|overload|busy/i.test(tekst)) break;
      await new Promise((ok) => setTimeout(ok, 1200 * (forsok + 1)));
    }
    if (!r.ok) throw new Error(tekst.trim().slice(0, 140) || `Ruting feilet (${r.status})`);
    const f = JSON.parse(tekst).features[0];
    const coords = f.geometry.coordinates.map(([lng, lat, ele]) => [lat, lng, ele ?? null]);
    coords.brouterOpp = Number(f.properties?.["filtered ascend"]);
    const meld = f.properties?.messages || [], kol = (meld[0] || []).indexOf("WayTags");
    coords.ferje = kol >= 0 && meld.slice(1).some((m) => /route=ferry/.test(m[kol] || ""));
    merkUnderlag(coords, meld);
    brouterCache.set(nokkel, coords);
    return coords;
  } finally { vent(false); }
}
// ---------- Underlag ----------
// Hvert punkt får underlaget på strekningen som ender i punktet, som 4. verdi:
// "a" asfalt/fast dekke, "g" grus, "s" sti, "u" ukjent. Kilden er OSM-taggene BRouter sender med.
const UNDERLAG = {
  a: { navn: "Asfalt", farge: "#2f62c9" },
  g: { navn: "Grus", farge: "#d4860b" },
  s: { navn: "Sti", farge: "#0f8f45" },
  u: { navn: "Ukjent", farge: "#8d8f99" },
};
const FAST_DEKKE = /^(asphalt|paved|concrete.*|paving_stones.*|sett|cobblestone|unhewn_cobblestone|metal|chipseal|bricks|tartan|rubber)$/;
const GRUS = /^(gravel|fine_gravel|compacted|pebblestone|unpaved|shells|grass_paver)$/;
const STI = /^(ground|dirt|earth|grass|mud|sand|rock|stone|wood|woodchips|bark|natural|forest_floor|moss|roots|snow|ice)$/;
const BILVEI = /^(motorway|trunk|primary|secondary|tertiary)(_link)?$|^(unclassified|residential|living_street|pedestrian|road|busway)$/;
function underlagFraTagger(t) {
  const tag = (k) => (t.match(new RegExp(`(?:^| )${k}=([^ ]+)`)) || [])[1];
  if (tag("route") === "ferry") return "u";
  const sf = tag("surface"), hw = tag("highway"), tt = tag("tracktype");
  if (sf) return FAST_DEKKE.test(sf) ? "a" : GRUS.test(sf) ? "g" : STI.test(sf) ? "s" : "u";
  if (hw === "track" && tt) return tt === "grade1" || tt === "grade2" ? "g" : "s";
  if (hw && BILVEI.test(hw)) return "a"; // bilveier uten oppgitt dekke er nesten alltid asfalt
  if (tag("sac_scale") || tag("trail_visibility")) return "s"; // merket som fjellsti
  return "u";
}
function merkUnderlag(coords, meld) {
  const hode = meld[0] || [], kol = hode.indexOf("WayTags"), kx = hode.indexOf("Longitude"), ky = hode.indexOf("Latitude");
  if (kol < 0 || kx < 0 || ky < 0) return;
  const rader = meld.slice(1).map((m) => ({ lng: Number(m[kx]) / 1e6, lat: Number(m[ky]) / 1e6, u: underlagFraTagger(m[kol] || "") }));
  let j = 0;
  for (let i = 0; i < coords.length && rader.length; i++) {
    const r = rader[Math.min(j, rader.length - 1)];
    coords[i][3] = r.u;
    if (j < rader.length && Math.abs(coords[i][0] - r.lat) < 2e-6 && Math.abs(coords[i][1] - r.lng) < 2e-6) j++;
  }
  if (coords.length) coords[0][3] = coords[1]?.[3] ?? coords[0][3];
}
// Snudd rute: underlaget skal fortsatt høre til strekningen det beskriver
const snuCoords = (c) => c.map((_, k) => { const p = c[c.length - 1 - k].slice(0, 3); const u = c[c.length - k]?.[3]; if (u) p.push(u); return p; });
let visUnderlag = localStorage.getItem("ruter_underlag") !== "nei";

async function lagSegment(a, b, p = profil) {
  if (p === "rett") return { modus: "rett", profil: p, coords: [[a[0], a[1], null], [b[0], b[1], null]] };
  try {
    return { modus: "følg", profil: p, coords: await brouter(a, b, p) };
  } catch (e) {
    toast("Fant ingen sti eller vei her, så jeg trakk en rett linje.");
    return { modus: "rett", profil: "rett", coords: [[a[0], a[1], null], [b[0], b[1], null]] };
  }
}

// ---------- Endringer ----------
function leggTilPunkt(p) {
  iKo(async () => {
    snapshot();
    rute.punkter.push(p);
    if (rute.punkter.length > 1) rute.segmenter.push(await lagSegment(rute.punkter.at(-2), p));
    tegnRute();
  });
}
function flyttPunkt(i, p) {
  iKo(async () => {
    snapshot();
    rute.punkter[i] = p;
    const nye = [];
    if (i > 0) nye.push([i - 1, lagSegment(rute.punkter[i - 1], p, segProfil(i - 1))]);
    if (i < rute.punkter.length - 1) nye.push([i, lagSegment(p, rute.punkter[i + 1], segProfil(i))]);
    for (const [k, lov] of nye) rute.segmenter[k] = await lov;
    tegnRute();
  });
}
const segProfil = (k) => { const s = rute.segmenter[k]; return s && s.modus !== "fast" ? s.profil : profil; };
function fjernPunkt(i) {
  iKo(async () => {
    snapshot();
    const n = rute.punkter.length;
    if (n <= 1) { rute.punkter = []; rute.segmenter = []; }
    else if (i === 0) { rute.punkter.shift(); rute.segmenter.shift(); }
    else if (i === n - 1) { rute.punkter.pop(); rute.segmenter.pop(); }
    else {
      const ny = await lagSegment(rute.punkter[i - 1], rute.punkter[i + 1], segProfil(i - 1));
      rute.punkter.splice(i, 1); rute.segmenter.splice(i - 1, 2, ny);
    }
    tegnRute();
  });
}
function snu() {
  snapshot();
  rute.punkter.reverse();
  rute.segmenter = rute.segmenter.reverse().map((s) => ({ ...s, coords: snuCoords(s.coords) }));
  tegnRute();
}
function tom() {
  snapshot();
  Object.assign(rute, { id: null, navn: "", punkter: [], segmenter: [] });
  rundtur.start = null; rundtur.siste = null; $("#ny-variant").disabled = true;
  tegnRute(); oppdaterRundturStart();
}
function settFastRute(coords, navn) {
  snapshot();
  Object.assign(rute, { id: null, navn: navn || "", punkter: [coords[0].slice(0, 2), coords.at(-1).slice(0, 2)],
    segmenter: [{ modus: "fast", profil: "fast", coords: coords.map((c) => [c[0], c[1], c[2] ?? null]) }] });
  tegnRute();
  passInn(coords.map((c) => [c[0], c[1]]));
  velgFane("planlegg");
}

// ---------- Rundtur ----------
// Prøver flere varianter (retning og størrelse), fjerner blindveier (ut og inn samme vei til et punkt som havnet
// i vann eller skog), og velger runden med riktigst lengde og minst frem og tilbake på samme vei.
function tilMeter(c) { const k = Math.cos(c[0][0] * RAD); return c.map((x) => [x[1] * 111320 * k, x[0] * 111320]); }
function fjernBlindveier(coords) {
  let c = coords.slice();
  for (let runde = 0; runde < 40; runde++) {
    const m = tilMeter(c), celle = 10, grid = new Map();
    const d = [0]; for (let i = 1; i < m.length; i++) d.push(d[i - 1] + Math.hypot(m[i][0] - m[i - 1][0], m[i][1] - m[i - 1][1]));
    const total = d.at(-1);
    let kutt = null;
    for (let j = 0; j < m.length && !kutt; j++) {
      const cx = Math.floor(m[j][0] / celle), cy = Math.floor(m[j][1] / celle);
      for (let dx = -1; dx <= 1 && !kutt; dx++) for (let dy = -1; dy <= 1 && !kutt; dy++) {
        const i = grid.get(`${cx + dx},${cy + dy}`);
        if (i == null || j - i < 4) continue;
        const L = d[j] - d[i];
        if (L < 30 || L > total * 0.45) continue;
        let A = 0; for (let k = i; k < j; k++) A += m[k][0] * m[k + 1][1] - m[k + 1][0] * m[k][1];
        A += m[j][0] * m[i][1] - m[i][0] * m[j][1];
        if (Math.abs(A / 2) < L * 6) kutt = [i, j];
      }
      const k = `${cx},${cy}`; if (!grid.has(k)) grid.set(k, j);
    }
    if (!kutt) break;
    c.splice(kutt[0] + 1, kutt[1] - kutt[0]);
  }
  return c;
}
function dobbeltAndel(coords) { // andel av lengden som går på vei du allerede har løpt
  const m = tilMeter(coords), celle = 15, sett = new Map();
  let dobbel = 0, total = 0;
  for (let i = 1; i < m.length; i++) {
    const s = Math.hypot(m[i][0] - m[i - 1][0], m[i][1] - m[i - 1][1]); total += s;
    const k = `${Math.floor(m[i][0] / celle)},${Math.floor(m[i][1] / celle)}`;
    if (sett.has(k) && i - sett.get(k) > 8) dobbel += s;
    if (!sett.has(k)) sett.set(k, i);
  }
  return total ? dobbel / total : 0;
}
function stigning(h, terskel = 3) {
  let opp = 0, ned = 0, ref = h[0];
  for (const v of h) { if (v == null) continue; if (ref == null) ref = v; if (v - ref >= terskel) { opp += v - ref; ref = v; } else if (ref - v >= terskel) { ned += ref - v; ref = v; } }
  return { opp, ned };
}
const BAKKER = { lite: { maal: 10, vekt: 0.8 }, middels: { maal: 25, vekt: 0.5 }, mye: { maal: 1e9, vekt: 0 } };
// Tillatt avvik i lengde: 5 % opp til 13 km, 10 % over
const toleranse = (maal) => (maal <= 13000 ? 0.05 : 0.1);
function terrengAndel(coords) { // andel sti (grus teller halvt)
  let sti = 0, tot = 0;
  for (let i = 1; i < coords.length; i++) { const s = avstand(coords[i - 1], coords[i]); tot += s; sti += coords[i][3] === "s" ? s : coords[i][3] === "g" ? s / 2 : 0; }
  return tot ? sti / tot : 0;
}
function kvalitet(k) { // lavere er bedre; lengden vurderes for seg
  const b = BAKKER[rundtur.bakker] || BAKKER.middels;
  const perKm = k.opp / (k.lengde / 1000);
  let p = 2.5 * k.dobbel + (k.ferje ? 5 : 0) + (k.hopp > 300 ? 2 : 0);
  if (rundtur.bakker === "mye") p += 0.4 * Math.max(0, (30 - perKm) / 30);
  else p += b.vekt * Math.min(2, Math.max(0, (perKm - b.maal) / b.maal));
  if (k.p === "terreng") p += 1.5 * (1 - k.terreng);
  return p;
}
function poeng(k, maal) {
  const avvik = Math.abs(k.lengde - maal) / maal, tol = toleranse(maal);
  return kvalitet(k) + (avvik <= tol ? avvik : 3 + 10 * (avvik - tol));
}
let rundturForsok = 0;
async function lagRundtur(nyVariant) {
  const start = rundtur.start || rute.punkter[0];
  if (!start) { toast("Trykk i kartet der du vil starte, eller bruk ◎."); return; }
  const maal = Math.max(1, parseFloat(String($("#rt-km").value).replace(",", ".")) || 10) * 1000;
  const p0 = profil === "rett" ? "hiking-mountain" : profil;
  const profilFor = (i) => (rundtur.bakker === "lite" && p0 !== "terreng" && i % 2 ? "trekking" : p0);
  const tol = toleranse(maal), avvik = (k) => Math.abs(k.lengde - maal) / maal;
  rundturForsok = nyVariant ? rundturForsok + 1 : 0;
  const forskyv = nyVariant ? Math.random() * 360 : 0;
  const retninger = rundtur.retning >= 0
    ? [0, -35, 35].map((x) => rundtur.retning + x + (nyVariant ? (Math.random() - 0.5) * 50 : 0))
    : [0, 60, 120, 180, 240, 300].map((x) => x + forskyv);
  const prov = async (retning, r, form, p) => {
    const sentrum = flytt(start, r, retning);
    const vinkler = form === 3 ? [100, 180, 260] : [70, 140, 220, 290];
    const via = [start, ...vinkler.map((v) => flytt(sentrum, r * (nyVariant ? 0.9 + Math.random() * 0.2 : 1), retning + 180 + v)), start];
    try {
      const ra = await brouterVia(via, p);
      const coords = fjernBlindveier(ra);
      const lengde = lengdeAv(coords);
      let hopp = 0; for (let i = 1; i < coords.length; i++) hopp = Math.max(hopp, avstand(coords[i - 1], coords[i]));
      return { retning, r, form, p, coords, lengde, hopp, ferje: ra.ferje, dobbel: dobbeltAndel(coords), terreng: terrengAndel(coords), opp: stigning(coords.map((x) => x[2])).opp, brouterOpp: ra.brouterOpp, poeng: 0 };
    } catch (e) { (window.rundturFeil ||= []).push(String(e.message || e).slice(0, 80)); return null; }
  };
  const r0 = maal / (2 * Math.PI) / 1.35;
  let ferdig = 0;
  const kandidater = [];
  const kjor = async (oppgaver) => {
    for (let i = 0; i < oppgaver.length; i += 2) {
      const svar = await Promise.all(oppgaver.slice(i, i + 2).map((f) => f()));
      ferdig += svar.length; $("#vent").textContent = `Prøver rundturer … ${ferdig}`;
      for (const k of svar) if (k) { k.poeng = poeng(k, maal); kandidater.push(k); }
    }
  };
  try {
    await kjor(retninger.map((ret, i) => () => prov(ret, r0, i % 2 ? 4 : 3, profilFor(i))));
    // Skaler de tre beste formene til lengden treffer innenfor toleransen.
    // Ny radius regnes ut fra de to siste forsøkene (sekantmetoden), siden lengden ikke vokser helt lineært.
    const nyRadius = (hist) => {
      const [a, b] = hist.slice(-2);
      let r = b && Math.abs(b.L - a.L) > 50 ? a.r + ((maal - a.L) * (b.r - a.r)) / (b.L - a.L) : (b || a).r * (maal / (b || a).L);
      const sist = (b || a).r;
      return Math.min(sist * 1.8, Math.max(sist * 0.55, r));
    };
    const kjeder = [...kandidater].sort((a, b) => kvalitet(a) - kvalitet(b)).slice(0, 3)
      .map((k) => ({ k, hist: [{ r: k.r, L: k.lengde }], treff: avvik(k) <= tol }));
    for (let runde = 0; runde < 4; runde++) {
      const aktive = kjeder.filter((kj) => !kj.treff);
      if (!aktive.length || kjeder.filter((kj) => kj.treff).length >= 2) break;
      await kjor(aktive.map((kj) => async () => {
        const ny = await prov(kj.k.retning, nyRadius(kj.hist), kj.k.form, kj.k.p);
        if (ny) { kj.hist.push({ r: ny.r, L: ny.lengde }); if (avvik(ny) < avvik(kj.k) || (avvik(ny) <= tol && kvalitet(ny) < kvalitet(kj.k))) kj.k = ny; kj.treff = avvik(kj.k) <= tol; }
        return ny;
      }));
    }
    // Fortsatt ingen som treffer: prøv litt andre vinkler rundt den beste
    if (!kandidater.some((k) => avvik(k) <= tol)) {
      const kj = kjeder.sort((a, b) => avvik(a.k) - avvik(b.k))[0];
      if (kj) await kjor([-20, 20, -40, 40].map((dv) => () => prov(kj.k.retning + dv, nyRadius(kj.hist), kj.k.form === 3 ? 4 : 3, kj.k.p)));
    }
  } finally { $("#vent").textContent = "Finner veien …"; }
  const best = kandidater.sort((a, b) => a.poeng - b.poeng)[0];
  window.sisteRundtur = best && { km: best.lengde / 1000, dobbel: best.dobbel, kandidater: kandidater.length, opp: best.opp, brouterOpp: best.brouterOpp, opp5: stigning(best.coords.map((x) => x[2]), 5).opp, profil: best.p, terreng: best.terreng, avvik: avvik(best), tol, hopp: Math.round(best.hopp), ferje: best.ferje, feil: window.rundturFeil || [] };
  if (!best) { toast("Klarte ikke å lage en rundtur her. Prøv et annet startpunkt eller en annen retning."); return; }
  // Del ruten i fire biter med dragbare punkter
  const c = best.coords, d = [0];
  for (let i = 1; i < c.length; i++) d.push(d[i - 1] + avstand(c[i - 1], c[i]));
  const kutt = [0, ...[0.25, 0.5, 0.75].map((f) => d.findIndex((v) => v >= f * best.lengde)), c.length - 1];
  snapshot();
  Object.assign(rute, { id: null, navn: `Rundtur ${komma(best.lengde / 1000)} km`,
    punkter: kutt.map((i) => [c[i][0], c[i][1]]),
    segmenter: kutt.slice(1).map((j, n) => ({ modus: "følg", profil: best.p, coords: c.slice(kutt[n], j + 1) })) });
  rundtur.siste = true; $("#ny-variant").disabled = false;
  tegnRute();
  settArk(true);
  passInn(c.map((x) => [x[0], x[1]]));
  if (best.dobbel > 0.15) toast(`Beste runde her har ${Math.round(best.dobbel * 100)} % på samme vei. Prøv «Ny variant» eller en annen retning.`, 5000);
  else if (avvik(best) > tol) toast(`Beste runde her ble ${komma(best.lengde / 1000)} km (du ba om ${komma(maal / 1000)}). Trykk «Ny variant» for flere forslag, eller dra i et punkt.`, 5000);
}
function lengdeAv(coords) { let m = 0; for (let i = 1; i < coords.length; i++) m += avstand(coords[i - 1], coords[i]); return m; }
function oppdaterRundturStart() {
  const s = rundtur.start || rute.punkter[0];
  $("#rt-start").textContent = s ? (rundtur.start ? "valgt punkt" : "første punkt") : "trykk i kartet for start";
  startMarkor?.remove(); startMarkor = null;
  if (rundtur.start && modus === "rundtur" && !rute.punkter.length) startMarkor = L.marker(rundtur.start, { icon: ikon("start") }).addTo(kart);
}

// ---------- Kart ----------
function passInn(punkter) { // zoomer til ruten, med plass til arket nederst
  const ark = $("#ark").getBoundingClientRect().height;
  kart.fitBounds(L.latLngBounds(punkter), { paddingTopLeft: [30, 70], paddingBottomRight: [30, Math.min(ark, innerHeight * 0.6) + 20] });
}
const LAG = {
  topo: { navn: "Topografisk (Kartverket + Europa)", url: "https://cache.kartverket.no/v1/wmts/1.0.0/topo/default/webmercator/{z}/{y}/{x}.png", attr: "© Kartverket", maks: 18, europa: true },
  graa: { navn: "Gråtone (Kartverket + Europa)", url: "https://cache.kartverket.no/v1/wmts/1.0.0/topograatone/default/webmercator/{z}/{y}/{x}.png", attr: "© Kartverket", maks: 18, europa: true },
  otm: { navn: "Topografisk (OpenTopoMap)", url: "https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png", attr: "© OpenTopoMap (CC-BY-SA), © OpenStreetMap-bidragsytere", maks: 17 },
  osm: { navn: "OpenStreetMap", url: "https://tile.openstreetmap.org/{z}/{x}/{y}.png", attr: "© OpenStreetMap-bidragsytere", maks: 19 },
  foto: { navn: "Flyfoto (Esri)", url: "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}", attr: "© Esri, Maxar, Earthstar Geographics", maks: 19 },
};
const lagret = JSON.parse(localStorage.getItem("ruter_kart") || "null");
const kart = L.map("kart", { zoomControl: false, attributionControl: true }).setView(lagret ? lagret.c : BERGEN, lagret ? lagret.z : 13);
let bakgrunn = null, underlag = null;
// Kartverket dekker bare Norge (gjennomsiktig utenfor). Utenfor Norge legges OpenTopoMap under, så kartet
// er helt for hele Europa. Grovt omriss av fastlands-Norge, godt innenfor riksgrensene (nær grensen lastes begge):
const NORGE = [[58.9,10.95], [59.8,11.4], [61.0,12.15], [62.2,11.75], [63.5,11.55], [64.5,13.35], [65.5,13.95], [66.5,14.95], [67.5,15.85], [68.4,17.55], [68.7,19.75], [69.3,21.1], [69.6,21.4], [69.2,22.5], [69.0,24.0], [69.35,25.6], [69.95,25.9], [70.2,27.0], [70.35,28.3], [70.05,29.2], [69.9,30.9], [70.6,31.6], [71.4,28.0], [71.3,24.0], [70.6,18.0], [69.5,14.5], [68.0,11.8], [66.0,11.3], [64.5,9.3], [63.0,6.3], [62.0,4.2], [60.5,3.9], [59.0,4.7], [57.75,6.8], [57.85,8.5], [58.7,10.6]];
function iNorge([lat, lng]) {
  let inne = false;
  for (let i = 0, j = NORGE.length - 1; i < NORGE.length; j = i++) {
    const [ai, bi] = NORGE[i], [aj, bj] = NORGE[j];
    if ((bi > lng) !== (bj > lng) && lat < ((aj - ai) * (lng - bi)) / (bj - bi) + ai) inne = !inne;
  }
  return inne;
}
function oppdaterUnderlagKart() {
  const l = LAG[localStorage.getItem("ruter_lag")] || LAG.topo;
  const b = kart.getBounds(), c = kart.getCenter();
  const utenfor = l.europa && [b.getNorthWest(), b.getNorthEast(), b.getSouthWest(), b.getSouthEast(), c].some((p) => !iNorge([p.lat, p.lng]));
  if (utenfor && !underlag) underlag = L.tileLayer(LAG.otm.url, { attribution: LAG.otm.attr, maxZoom: 18, maxNativeZoom: 17, pane: "tilePane", zIndex: 0 }).addTo(kart);
  else if (!utenfor && underlag) { underlag.remove(); underlag = null; }
}
function velgLag(k) {
  const l = LAG[k] || LAG.topo;
  bakgrunn?.remove();
  bakgrunn = L.tileLayer(l.url, { attribution: `${l.attr} · ruting BRouter/OpenStreetMap`, maxZoom: l.europa ? 18 : l.maks, maxNativeZoom: l.maks, zIndex: 1 }).addTo(kart);
  localStorage.setItem("ruter_lag", k);
  if (typeof kart !== "undefined" && kart.getBounds) oppdaterUnderlagKart();
  $("#lagmeny").replaceChildren(...Object.entries(LAG).map(([kk, v]) => el("button", { class: kk === k ? "valgt" : "", onclick: () => { velgLag(kk); $("#lagmeny").classList.add("skjult"); } }, v.navn)));
}
velgLag(localStorage.getItem("ruter_lag") || "topo");
oppdaterUnderlagKart();
kart.on("moveend", oppdaterUnderlagKart);
kart.on("moveend", () => localStorage.setItem("ruter_kart", JSON.stringify({ c: [kart.getCenter().lat, kart.getCenter().lng], z: kart.getZoom() })));

const sporRenderer = L.canvas({ tolerance: 6 });
const ruteLag = L.layerGroup().addTo(kart);
const punktLag = L.layerGroup().addTo(kart);
let startMarkor = null, profilMarkor = null, megMarkor = null;
const ikon = (kl) => L.divIcon({ className: "", html: `<div class="punkt ${kl}"></div>`, iconSize: kl ? [20, 20] : [16, 16], iconAnchor: kl ? [10, 10] : [8, 8] });

kart.on("click", (e) => {
  $("#treff").classList.add("skjult"); $("#lagmeny").classList.add("skjult");
  const p = [e.latlng.lat, e.latlng.lng];
  if (modus === "tegn" && !$("#fane-planlegg").classList.contains("skjult")) settArk(true);
  if (modus === "rundtur" && !rute.punkter.length) { rundtur.start = p; oppdaterRundturStart(); return; }
  leggTilPunkt(p);
});

// ---------- Tegn rute, tall og høydeprofil ----------
function alleCoords() {
  const ut = [];
  rute.segmenter.forEach((s, i) => s.coords.forEach((c, k) => { if (i > 0 && k === 0) return; ut.push(c); }));
  if (!ut.length && rute.punkter.length) ut.push([...rute.punkter[0], null]);
  return ut;
}
function beregn() {
  const c = alleCoords();
  const d = [0];
  for (let i = 1; i < c.length; i++) d.push(d[i - 1] + avstand(c[i - 1], c[i]));
  // Fyll inn manglende høyde (rette linjer) lineært mellom kjente punkter
  const h = c.map((x) => (x[2] == null ? null : x[2]));
  const kjente = h.map((v, i) => (v == null ? -1 : i)).filter((i) => i >= 0);
  if (kjente.length) {
    for (let i = 0; i < h.length; i++) {
      if (h[i] != null) continue;
      const f = [...kjente].reverse().find((k) => k < i), e = kjente.find((k) => k > i);
      h[i] = f == null ? h[e] : e == null ? h[f] : h[f] + ((h[e] - h[f]) * (d[i] - d[f])) / (d[e] - d[f] || 1);
    }
  }
  let opp = 0, ned = 0;
  if (kjente.length) {
    let ref = h[0];
    for (const v of h) { if (v - ref >= 3) { opp += v - ref; ref = v; } else if (ref - v >= 3) { ned += ref - v; ref = v; } }
  }
  const fordeling = { a: 0, g: 0, s: 0, u: 0 };
  for (let i = 1; i < c.length; i++) fordeling[UNDERLAG[c[i][3]] ? c[i][3] : "u"] += d[i] - d[i - 1];
  return { c, d, h: kjente.length ? h : null, m: d.at(-1) || 0, opp, ned, fordeling };
}
let sisteBeregning = null;
function tegnRute() {
  ruteLag.clearLayers(); punktLag.clearLayers();
  startMarkor?.remove(); startMarkor = null;
  const b = (sisteBeregning = beregn());
  if (b.c.length > 1) {
    const ll = b.c.map((x) => [x[0], x[1]]);
    if (visUnderlag) L.polyline(ll, { color: "#14141a", weight: 11, opacity: 0.22, interactive: false }).addTo(ruteLag);
    L.polyline(ll, { color: "#fff", weight: visUnderlag ? 9 : 8, opacity: visUnderlag ? 1 : 0.9, interactive: false }).addTo(ruteLag);
    rute.segmenter.forEach((s) => {
      const ll = s.coords.map((x) => [x[0], x[1]]);
      if (s.modus === "rett" || !visUnderlag) return L.polyline(ll, { color: "#f2541b", weight: 4.5, opacity: 1, dashArray: s.modus === "rett" ? "6 7" : null, interactive: false }).addTo(ruteLag);
      // én linje per strekning med samme underlag (punkt k bærer underlaget fra k-1 til k)
      const u = (k) => (UNDERLAG[s.coords[k]?.[3]] ? s.coords[k][3] : "u");
      let fra = 0;
      for (let i = 2; i <= s.coords.length; i++) {
        if (i < s.coords.length && u(i) === u(fra + 1)) continue;
        L.polyline(ll.slice(fra, i), { color: UNDERLAG[u(fra + 1)].farge, weight: 5, opacity: 1, interactive: false }).addTo(ruteLag);
        fra = i - 1;
      }
    });
    // km-merker
    if (b.m < 80000) {
      let neste = 1000;
      for (let i = 1; i < b.c.length && neste < b.m; i++) {
        while (b.d[i] >= neste && neste < b.m) {
          const t = (neste - b.d[i - 1]) / (b.d[i] - b.d[i - 1] || 1);
          const p = [b.c[i - 1][0] + (b.c[i][0] - b.c[i - 1][0]) * t, b.c[i - 1][1] + (b.c[i][1] - b.c[i - 1][1]) * t];
          const n = neste / 1000;
          L.marker(p, { interactive: false, icon: L.divIcon({ className: "km-merke", html: String(n), iconSize: [n >= 10 ? 20 : 16, 14], iconAnchor: [n >= 10 ? 10 : 8, 7] }) }).addTo(ruteLag);
          neste += 1000;
        }
      }
    }
  }
  const n = rute.punkter.length;
  const rundturLukket = n > 2 && avstand(rute.punkter[0], rute.punkter[n - 1]) < 15;
  rute.punkter.forEach((p, i) => {
    if (rundturLukket && i === n - 1) return;
    const kl = i === 0 ? "start" : i === n - 1 ? "slutt" : "";
    const m = L.marker(p, { icon: ikon(kl), draggable: true, autoPan: true }).addTo(punktLag);
    m.on("dragend", () => { const q = m.getLatLng(); flyttPunkt(i, [q.lat, q.lng]); if (rundturLukket && i === 0) flyttPunkt(n - 1, [q.lat, q.lng]); });
    m.on("click", (e) => { L.DomEvent.stopPropagation(e); fjernPunkt(i); });
  });
  $("#t-km").textContent = komma(b.m / 1000);
  $("#t-opp").textContent = b.h ? Math.round(b.opp) : "–";
  $("#t-ned").textContent = b.h ? Math.round(b.ned) : "–";
  const tempo = sekFra($("#tempo").value);
  $("#t-tid").textContent = tempo && b.m ? tidTekst(tempo * (b.m / 1000 + (b.h ? b.opp / 100 : 0))) : "–";
  const har = b.m > 0;
  for (const id of ["#hjem", "#snu", "#send", "#lagre", "#gpx-ut"]) $(id).disabled = !har;
  $("#tom").disabled = !n; $("#angre").disabled = !historikk.length;
  $("#hjem").disabled = !har || rundturLukket;
  $("#hjelp").classList.toggle("skjult", n > 2);
  tegnProfil(b);
  tegnUnderlag(b);
  oppdaterRundturStart();
}

function tegnUnderlag(b) {
  const boks = $("#underlag");
  const kjent = rute.segmenter.some((s) => s.modus !== "rett" && s.coords.some((c) => c[3]));
  if (b.m < 50 || !kjent) { boks.classList.add("skjult"); return; }
  boks.classList.remove("skjult");
  const deler = Object.entries(b.fordeling).filter(([, m]) => m > 0);
  $("#ul-stolpe").replaceChildren(...deler.map(([k, m]) => el("span", { style: `flex:${m} 1 0;background:${UNDERLAG[k].farge}`, title: `${UNDERLAG[k].navn} ${komma(m / 1000)} km` })));
  $("#ul-forklaring").replaceChildren(...["a", "g", "s", "u"].map((k) => el("div", { class: b.fordeling[k] > 0 ? "" : "tom" },
    el("small", {}, el("i", { style: `background:${UNDERLAG[k].farge}` }), UNDERLAG[k].navn),
    el("b", {}, b.fordeling[k] > 0 ? `${komma(b.fordeling[k] / 1000)} km` : "–"))));
  $("#ul-vis").checked = visUnderlag;
}

function tegnProfil(b) {
  const svg = $("#profil");
  if (!b.h || b.m < 50) { svg.classList.add("skjult"); return; }
  svg.classList.remove("skjult");
  const B = svg.clientWidth || 340, H = svg.clientHeight || 80, ml = 34, mb = 16, mt = 6;
  svg.setAttribute("viewBox", `0 0 ${B} ${H}`);
  let lav = Math.min(...b.h), hoy = Math.max(...b.h);
  if (hoy - lav < 40) { const midt = (hoy + lav) / 2; lav = midt - 20; hoy = midt + 20; }
  const x = (d) => ml + ((B - ml - 4) * d) / b.m;
  const y = (v) => mt + (H - mt - mb) * (1 - (v - lav) / (hoy - lav));
  const steg = Math.max(1, Math.floor(b.h.length / 600));
  let sti = "";
  for (let i = 0; i < b.h.length; i += steg) sti += `${i ? "L" : "M"}${x(b.d[i]).toFixed(1)},${y(b.h[i]).toFixed(1)}`;
  sti += `L${x(b.m).toFixed(1)},${y(b.h.at(-1)).toFixed(1)}`;
  const kmSteg = b.m > 30000 ? 5 : b.m > 12000 ? 2 : 1;
  let akse = "";
  for (let k = kmSteg; k * 1000 < b.m; k += kmSteg) akse += `<line x1="${x(k * 1000)}" x2="${x(k * 1000)}" y1="${mt}" y2="${H - mb}" stroke="#eee"/><text x="${x(k * 1000)}" y="${H - 3}" font-size="10" fill="#6d6d78" text-anchor="middle">${k}</text>`;
  svg.innerHTML = `${akse}
    <path d="${sti}L${x(b.m)},${H - mb}L${ml},${H - mb}Z" fill="rgba(242,84,27,.16)"/>
    <path d="${sti}" fill="none" stroke="#f2541b" stroke-width="2"/>
    <text x="2" y="${mt + 9}" font-size="10" fill="#6d6d78">${Math.round(hoy)} m</text>
    <text x="2" y="${H - mb}" font-size="10" fill="#6d6d78">${Math.round(lav)} m</text>
    <line id="pf-linje" y1="${mt}" y2="${H - mb}" stroke="#242428" stroke-width="1" class="skjult"/>
    <text id="pf-tekst" y="${mt + 9}" font-size="11" font-weight="700" fill="#242428" class="skjult"></text>`;
  svg.onpointermove = svg.onpointerdown = (e) => {
    const r = svg.getBoundingClientRect();
    const px = ((e.clientX - r.left) / r.width) * B;
    const d = Math.min(b.m, Math.max(0, ((px - ml) / (B - ml - 4)) * b.m));
    let i = b.d.findIndex((v) => v >= d); if (i < 0) i = b.d.length - 1;
    const linje = svg.querySelector("#pf-linje"), tekst = svg.querySelector("#pf-tekst");
    linje.classList.remove("skjult"); tekst.classList.remove("skjult");
    linje.setAttribute("x1", x(d)); linje.setAttribute("x2", x(d));
    const lokal = i > 5 ? ((b.h[i] - b.h[Math.max(0, i - 6)]) / (b.d[i] - b.d[Math.max(0, i - 6)] || 1)) * 100 : 0;
    const ul = UNDERLAG[b.c[i][3]];
    tekst.textContent = `${komma(d / 1000)} km · ${Math.round(b.h[i])} m · ${Math.round(lokal)} %${ul && ul !== UNDERLAG.u ? ` · ${ul.navn.toLowerCase()}` : ""}`;
    tekst.setAttribute("x", Math.min(B - 200, Math.max(ml + 2, x(d) + 4)));
    const p = [b.c[i][0], b.c[i][1]];
    if (!profilMarkor) profilMarkor = L.circleMarker(p, { radius: 7, color: "#242428", weight: 3, fillColor: "#fff", fillOpacity: 1 }).addTo(kart);
    else profilMarkor.setLatLng(p);
  };
  svg.onpointerleave = () => { profilMarkor?.remove(); profilMarkor = null; svg.querySelector("#pf-linje")?.classList.add("skjult"); svg.querySelector("#pf-tekst")?.classList.add("skjult"); };
}

// ---------- GPX ----------
const xmlTrygg = (s) => String(s).replace(/[<>&'"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;" }[c]));
function lagGpx(navn, coords) {
  const pkt = coords.map((c) => `<trkpt lat="${c[0].toFixed(6)}" lon="${c[1].toFixed(6)}">${c[2] != null ? `<ele>${Number(c[2]).toFixed(1)}</ele>` : ""}</trkpt>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="lopeapp" xmlns="http://www.topografix.com/GPX/1/1">\n<metadata><name>${xmlTrygg(navn)}</name></metadata>\n<trk><name>${xmlTrygg(navn)}</name><type>running</type><trkseg>\n${pkt}\n</trkseg></trk>\n</gpx>\n`;
}
function lesGpx(tekst) {
  const dok = new DOMParser().parseFromString(tekst, "application/xml");
  let pkt = [...dok.getElementsByTagName("trkpt")];
  if (!pkt.length) pkt = [...dok.getElementsByTagName("rtept")];
  const coords = pkt.map((p) => { const e = p.getElementsByTagName("ele")[0]; return [Number(p.getAttribute("lat")), Number(p.getAttribute("lon")), e ? Number(e.textContent) : null]; })
    .filter((c) => Number.isFinite(c[0]) && Number.isFinite(c[1]));
  const navn = dok.getElementsByTagName("name")[0]?.textContent?.trim() || "";
  return { coords, navn };
}

// ---------- GitHub ----------
const oppsett = { get token() { return localStorage.getItem("lopeapp_token") || ""; }, get repo() { return localStorage.getItem("lopeapp_repo") || "bjoroyaleksander-hub/lopeapp"; } };
async function gh(sti, valg = {}) {
  if (!oppsett.token) throw new Error("Mangler tilgangsnøkkel. Åpne forsiden av appen og koble til GitHub først.");
  const r = await fetch(API + sti, { ...valg, cache: "no-store", headers: { Authorization: `Bearer ${oppsett.token}`, Accept: "application/vnd.github+json", ...(valg.body ? { "Content-Type": "application/json" } : {}) } });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(r.status === 401 ? "Tilgangsnøkkelen virker ikke lenger. Lag en ny på forsiden." : `GitHub svarte ${r.status}`);
  return r.status === 204 ? {} : r.json();
}
const fraB64 = (b) => new TextDecoder().decode(Uint8Array.from(atob(b.replace(/\n/g, "")), (c) => c.charCodeAt(0)));
const tilB64 = (s) => { const u = new TextEncoder().encode(s); let b = ""; for (let i = 0; i < u.length; i += 0x8000) b += String.fromCharCode(...u.subarray(i, i + 0x8000)); return btoa(b); };
async function lesFil(sti) {
  const f = await gh(`/repos/${oppsett.repo}/contents/${sti}`);
  if (!f) return null;
  if (f.content) return { sha: f.sha, data: JSON.parse(fraB64(f.content)) };
  const blob = await gh(`/repos/${oppsett.repo}/git/blobs/${f.sha}`); // filer over 1 MB
  return { sha: f.sha, data: JSON.parse(fraB64(blob.content)) };
}
async function skrivFil(sti, data, sha, melding) {
  return gh(`/repos/${oppsett.repo}/contents/${sti}`, { method: "PUT", body: JSON.stringify({ message: melding, content: tilB64(JSON.stringify(data, null, 1) + "\n"), ...(sha ? { sha } : {}) }) });
}

// ---------- Lagre og sende ----------
const slug = (s) => s.toLowerCase().normalize("NFKD").replace(/æ/g, "ae").replace(/ø/g, "o").replace(/å/g, "a").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 50) || "rute";
const runde = (c) => { const r = [Math.round(c[0] * 1e6) / 1e6, Math.round(c[1] * 1e6) / 1e6, c[2] == null ? null : Math.round(c[2] * 10) / 10]; if (c[3]) r.push(c[3]); return r; };
let ruteFiler = {}; // id -> {sha, data}

function spørNavn(forslag) {
  return new Promise((ok) => {
    const inp = el("input", { value: forslag, maxlength: "60" });
    const lukk = (v) => { d.remove(); ok(v); };
    const d = el("div", { class: "dialog" }, el("div", {},
      el("h2", {}, "Navn på ruten"),
      el("p", { class: "hint" }, "Navnet vises under Løyper på klokken."),
      inp,
      el("div", { class: "rad" }, el("button", { onclick: () => lukk(null) }, "Avbryt"), el("button", { class: "hoved", onclick: () => lukk(inp.value.trim() || forslag) }, "OK"))));
    document.body.append(d); inp.focus(); inp.select();
    inp.addEventListener("keydown", (e) => { if (e.key === "Enter") lukk(inp.value.trim() || forslag); });
  });
}
async function lagre(send) {
  const b = sisteBeregning; if (!b || b.m < 50) return;
  const navn = await spørNavn(rute.navn || `Rute ${komma(b.m / 1000)} km`);
  if (!navn) return;
  const id = rute.id && rute.navn === navn ? rute.id : `${iso(new Date())}-${slug(navn)}`;
  const gammel = ruteFiler[id] || (rute.id === id ? await lesFil(`ruter/${id}.json`).catch(() => null) : null);
  const data = {
    id, navn, endret: new Date().toISOString(), send,
    km: Math.round(b.m / 10) / 100, opp: Math.round(b.opp), ned: Math.round(b.ned),
    punkter: rute.punkter.map((p) => [Math.round(p[0] * 1e6) / 1e6, Math.round(p[1] * 1e6) / 1e6]),
    segmenter: rute.segmenter.map((s) => ({ modus: s.modus, profil: s.profil, coords: s.coords.map(runde) })),
  };
  $("#send").disabled = $("#lagre").disabled = true;
  try {
    const svar = await skrivFil(`ruter/${id}.json`, data, gammel?.sha, `${send ? "Send" : "Lagre"} rute: ${navn}`);
    ruteFiler[id] = { sha: svar.content.sha, data };
    rute.id = id; rute.navn = navn;
    toast(send ? "Lagret. Ruten sendes til klokken om et par minutter." : "Ruten er lagret.", 4500);
    if (send) følgSending(id, data.endret);
  } catch (e) { toast(e.message); }
  finally { tegnRute(); }
}
let statusData = null;
async function hentStatus() { statusData = (await lesFil("ruter/sendt.json").catch(() => null))?.data?.ruter || {}; return statusData; }
function følgSending(id, endret, forsok = 0) {
  setTimeout(async () => {
    const st = (await hentStatus())[id];
    if (st && st.endret === endret && st.course_id) { toast("⌚ Ruten ligger klar for klokken. Synk klokken. Kommer den ikke under Navigasjon → Løyper, trykk «Send til enhet» på løypa i Garmin Connect-appen.", 7000); visRuter(); return; }
    if (st && st.endret === endret && st.feil) { toast(`Sending feilet: ${st.feil}`, 7000); visRuter(); return; }
    if (forsok < 16) følgSending(id, endret, forsok + 1);
  }, forsok ? 20000 : 45000);
}

// ---------- Mine ruter ----------
async function visRuter() {
  const liste = $("#ruter-liste"), status = $("#ruter-status");
  if (!oppsett.token) { status.textContent = "Koble til GitHub på forsiden av appen for å lagre og sende ruter."; return; }
  status.textContent = "Henter …";
  try {
    const [filer, st] = await Promise.all([gh(`/repos/${oppsett.repo}/contents/ruter`), hentStatus()]);
    const json = (filer || []).filter((f) => f.name.endsWith(".json") && f.name !== "sendt.json");
    await Promise.all(json.map(async (f) => {
      const id = f.name.slice(0, -5);
      if (ruteFiler[id]?.sha === f.sha) return;
      const c = sessionStorage.getItem("rute_" + f.sha);
      ruteFiler[id] = c ? { sha: f.sha, data: JSON.parse(c) } : await lesFil(`ruter/${f.name}`);
      try { sessionStorage.setItem("rute_" + f.sha, JSON.stringify(ruteFiler[id].data)); } catch { /* full */ }
    }));
    for (const id of Object.keys(ruteFiler)) if (!json.some((f) => f.name === `${id}.json`)) delete ruteFiler[id];
    const ruter = Object.values(ruteFiler).map((x) => x.data).sort((a, b) => (b.endret || "").localeCompare(a.endret || ""));
    status.textContent = ruter.length ? "" : "Ingen lagrede ruter ennå. Lag en rute og trykk «Lagre og send til klokken».";
    liste.replaceChildren(...ruter.map((r) => {
      const s = st[r.id];
      const merke = !r.send ? el("span", { class: "merke" }, "Lagret")
        : s?.endret === r.endret && s.course_id ? el("span", { class: "merke ok" }, "⌚ Sendt")
        : s?.endret === r.endret && s.feil ? el("span", { class: "merke feil", title: s.feil }, "Feilet")
        : el("span", { class: "merke venter" }, "Sendes …");
      return el("li", { onclick: () => aapneRute(r) },
        el("div", { class: "info" }, el("div", { class: "navn" }, r.navn), el("div", { class: "under" }, `${komma(r.km)} km · ${r.opp} m opp · ${new Date(r.endret).toLocaleDateString("no-NO")}`)),
        merke,
        el("button", { class: "fare", style: "padding:4px 10px", "aria-label": "Slett", onclick: (e) => { e.stopPropagation(); slettRute(r); } }, "✕"));
    }));
  } catch (e) { status.textContent = e.message; }
}
function aapneRute(r) {
  snapshot();
  Object.assign(rute, { id: r.id, navn: r.navn, punkter: r.punkter, segmenter: r.segmenter });
  tegnRute();
  passInn(alleCoords().map((c) => [c[0], c[1]]));
  velgFane("planlegg");
}
async function slettRute(r) {
  const ja = await new Promise((ok) => {
    const lukk = (v) => { d.remove(); ok(v); };
    const d = el("div", { class: "dialog" }, el("div", {}, el("h2", {}, `Slette «${r.navn}»?`),
      el("p", { class: "hint" }, "Den fjernes også fra Garmin Connect, og forsvinner fra klokken ved neste synk."),
      el("div", { class: "rad" }, el("button", { onclick: () => lukk(false) }, "Avbryt"), el("button", { class: "hoved", onclick: () => lukk(true) }, "Slett"))));
    document.body.append(d);
  });
  if (!ja) return;
  try {
    await gh(`/repos/${oppsett.repo}/contents/ruter/${r.id}.json`, { method: "DELETE", body: JSON.stringify({ message: `Slett rute: ${r.navn}`, sha: ruteFiler[r.id].sha }) });
    delete ruteFiler[r.id];
    if (rute.id === r.id) rute.id = null;
    toast("Slettet."); visRuter();
  } catch (e) { toast(e.message); }
}

// ---------- Hent: Strava-ruter, mine spor, GPX ----------
let sporData = null, sporLag = null;
async function hentSpor() {
  if (sporData) return sporData;
  sporData = (await lesFil("data/spor.json").catch(() => null))?.data || { spor: [] };
  return sporData;
}
async function visSpor(paa) {
  $("#knapp-spor").classList.toggle("paa", paa);
  localStorage.setItem("ruter_spor", paa ? "1" : "");
  if (!paa) { sporLag?.remove(); return; }
  if (!oppsett.token) { toast("Koble til GitHub på forsiden for å se dine egne spor."); return; }
  const d = await hentSpor();
  if (!d.spor.length) { toast("Ingen spor ennå. De hentes fra Strava av GitHub-jobben."); return; }
  if (!sporLag) {
    sporLag = L.layerGroup();
    for (const s of d.spor) {
      const ll = dekodPolyline(s.p);
      if (ll.length < 2) continue;
      const linje = L.polyline(ll, { renderer: sporRenderer, color: "#c2185b", weight: 2.5, opacity: 0.28 });
      linje.on("click", (e) => {
        L.DomEvent.stopPropagation(e);
        L.popup().setLatLng(e.latlng).setContent(el("div", {}, el("b", {}, s.navn), el("div", {}, `${s.dato} · ${komma(s.km)} km`),
          el("button", { style: "margin-top:6px", onclick: () => { kart.closePopup(); settFastRute(ll.map((x) => [x[0], x[1], null]), s.navn); } }, "Bruk som rute"))).openOn(kart);
      });
      sporLag.addLayer(linje);
    }
  }
  sporLag.addTo(kart);
  ruteLag.bringToFront?.();
}
async function visHent() {
  const sr = $("#strava-ruter"), st = $("#siste-turer");
  if (!oppsett.token) { sr.replaceChildren(el("li", { class: "hint" }, "Koble til GitHub på forsiden av appen først.")); return; }
  const [ruter, spor] = await Promise.all([lesFil("data/strava_ruter.json").catch(() => null), hentSpor()]);
  const rl = ruter?.data?.ruter || [];
  sr.replaceChildren(...(rl.length ? rl.map((r) => el("li", { onclick: () => {
      const ll = dekodPolyline(r.p);
      settFastRute(ll.map((x, i) => [x[0], x[1], r.h?.[i] ?? null]), r.navn);
    } }, el("div", { class: "info" }, el("div", { class: "navn" }, r.navn), el("div", { class: "under" }, `${komma(r.km)} km · ${r.opp ?? "–"} m opp`)), el("span", { class: "merke" }, "Åpne")))
    : [el("li", { class: "hint" }, ruter ? "Ingen ruter i Strava." : "Strava-rutene er ikke hentet ennå. GitHub-jobben henter dem hver natt.")]));
  st.replaceChildren(...spor.spor.slice(0, 15).map((s) => el("li", { onclick: () => settFastRute(dekodPolyline(s.p).map((x) => [x[0], x[1], null]), s.navn) },
    el("div", { class: "info" }, el("div", { class: "navn" }, s.navn), el("div", { class: "under" }, `${s.dato} · ${komma(s.km)} km`)), el("span", { class: "merke" }, "Bruk"))));
}

// ---------- Dagens økt (forslag til rundturlengde) ----------
async function dagensOkt() {
  if (!oppsett.token) return;
  const d = new Date();
  const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate())); const dag = t.getUTCDay() || 7; t.setUTCDate(t.getUTCDate() + 4 - dag);
  const aar = t.getUTCFullYear(); const uke = Math.ceil(((t - Date.UTC(aar, 0, 1)) / 864e5 + 1) / 7);
  const fil = await lesFil(`okter/${aar}-W${String(uke).padStart(2, "0")}.json`).catch(() => null);
  const okt = fil?.data?.okter?.find((o) => o.dato === iso(d));
  if (!okt) return;
  let m = 0;
  const tempo = (s) => (s.tempo ? (sekFra(s.tempo[0]) + sekFra(s.tempo[1])) / 2 : 305);
  const gaa = (l, n) => l.forEach((s) => { if (s.gjenta) return gaa(s.steg, n * s.gjenta); m += n * (s.distanse_m || (s.tid_s ? (s.tid_s / tempo(s)) * 1000 : s.type === "pause" ? 0 : 2000)); });
  gaa(okt.steg || [], 1);
  if (m < 2000) return;
  const km = Math.round(m / 500) / 2;
  $("#dagens-okt").replaceChildren(`I dag: ${okt.navn} (ca. ${komma(km)} km). `, el("a", { href: "#", onclick: (e) => { e.preventDefault(); $("#rt-km").value = km; } }, "Bruk lengden"));
}

// ---------- Stedssøk ----------
let sokTimer = null;
$("#sok").addEventListener("input", () => {
  clearTimeout(sokTimer);
  const q = $("#sok").value.trim();
  if (q.length < 3) { $("#treff").classList.add("skjult"); return; }
  sokTimer = setTimeout(async () => {
    try {
      const c = kart.getCenter();
      const r = await fetch(`https://nominatim.openstreetmap.org/search?format=jsonv2&limit=6&accept-language=no&q=${encodeURIComponent(q)}&viewbox=${c.lng - 1},${c.lat + 0.6},${c.lng + 1},${c.lat - 0.6}`);
      const treff = await r.json();
      const ul = $("#treff");
      ul.replaceChildren(...(treff.length ? treff.map((t) => el("li", { onclick: () => { kart.setView([+t.lat, +t.lon], 15); ul.classList.add("skjult"); $("#sok").blur(); } },
        t.name || t.display_name.split(",")[0], el("small", {}, t.display_name))) : [el("li", {}, "Fant ingenting")]));
      ul.classList.remove("skjult");
    } catch { /* stille */ }
  }, 450);
});

// ---------- Posisjon ----------
function finnMeg() {
  if (!navigator.geolocation) return toast("Telefonen deler ikke posisjon.");
  navigator.geolocation.getCurrentPosition((p) => {
    const ll = [p.coords.latitude, p.coords.longitude];
    megMarkor?.remove();
    megMarkor = L.circleMarker(ll, { radius: 8, color: "#fff", weight: 3, fillColor: "#2f6fb3", fillOpacity: 1 }).addTo(kart);
    kart.setView(ll, Math.max(kart.getZoom(), 15));
    if (modus === "rundtur" && !rute.punkter.length) { rundtur.start = ll; oppdaterRundturStart(); }
  }, () => toast("Fikk ikke posisjonen. Sjekk at nettleseren har lov til å bruke posisjon."), { enableHighAccuracy: true, timeout: 10000 });
}

// ---------- Faner og knapper ----------
function velgFane(f) {
  $$(".faner button").forEach((b) => b.classList.toggle("valgt", b.dataset.fane === f));
  const panel = f === "rundtur" ? "planlegg" : f;
  for (const n of ["planlegg", "ruter", "hent"]) $(`#fane-${n}`).classList.toggle("skjult", n !== panel);
  if (f === "planlegg" || f === "rundtur") settModus(f === "rundtur" ? "rundtur" : "tegn");
  settArk(f === "planlegg" && $("#ark").classList.contains("liten"));
  if (f === "ruter") visRuter();
  if (f === "hent") visHent();
}
$$(".faner button").forEach((b) => b.addEventListener("click", () => velgFane(b.dataset.fane)));
const brei = matchMedia("(min-width: 900px)");
function settArk(liten) {
  if (brei.matches) liten = false; // på PC er panelet en fast sidekolonne
  $("#ark").classList.toggle("liten", liten);
  $("#grep-tekst").textContent = liten ? "Vis mer ▴" : "Vis mindre ▾";
}
brei.addEventListener("change", () => brei.matches && settArk(false));
if (brei.matches) settArk(false);
{ // trykk eller dra i håndtaket for å vise mer eller mindre
  let y0 = null;
  const g = $("#grep");
  g.addEventListener("pointerdown", (e) => { y0 = e.clientY; g.setPointerCapture(e.pointerId); });
  g.addEventListener("pointerup", (e) => {
    if (y0 == null) return;
    const dy = e.clientY - y0; y0 = null;
    settArk(Math.abs(dy) < 8 ? !$("#ark").classList.contains("liten") : dy > 0);
  });
}
new ResizeObserver(() => document.documentElement.style.setProperty("--ark-h", `${$("#ark").getBoundingClientRect().height}px`)).observe($("#ark"));
function respons(knapp, tekst) {
  navigator.vibrate?.(12);
  knapp.classList.remove("blink"); void knapp.offsetWidth; knapp.classList.add("blink");
  if (tekst) toast(tekst, 2200);
}
function settModus(m) {
  modus = m;
  $("#rundtur-valg").classList.toggle("skjult", modus !== "rundtur");
  $("#hjelp").textContent = modus === "rundtur" ? "Velg startpunkt i kartet (eller ◎), lengde og retning, og trykk «Lag rundtur». Du kan dra punktene etterpå." : "Trykk i kartet for å sette punkter. Ruten følger stier og veier. Dra et punkt for å flytte det, trykk på det for å fjerne det.";
  oppdaterRundturStart();
}
$$("#rt-bakker button").forEach((b) => {
  b.classList.toggle("valgt", b.dataset.b === rundtur.bakker);
  b.addEventListener("click", () => { rundtur.bakker = b.dataset.b; localStorage.setItem("ruter_bakker", rundtur.bakker); $$("#rt-bakker button").forEach((x) => x.classList.toggle("valgt", x === b)); });
});
$$("#rt-retning button").forEach((b) => b.addEventListener("click", () => { rundtur.retning = Number(b.dataset.r); $$("#rt-bakker button").forEach((b) => {
  b.classList.toggle("valgt", b.dataset.b === rundtur.bakker);
  b.addEventListener("click", () => { rundtur.bakker = b.dataset.b; localStorage.setItem("ruter_bakker", rundtur.bakker); $$("#rt-bakker button").forEach((x) => x.classList.toggle("valgt", x === b)); });
});
$$("#rt-retning button").forEach((x) => x.classList.toggle("valgt", x === b)); }));
$("#profilvalg").value = profil;
$("#profilvalg").addEventListener("change", () => { profil = $("#profilvalg").value; localStorage.setItem("ruter_profil", profil); });
$("#ul-vis").addEventListener("change", (e) => { visUnderlag = e.target.checked; localStorage.setItem("ruter_underlag", visUnderlag ? "ja" : "nei"); tegnRute(); });
$("#mer").addEventListener("click", () => { settArk(false); $("#mer-valg").classList.toggle("skjult"); });
$("#lag-rundtur").addEventListener("click", () => iKo(() => lagRundtur(false)));
$("#ny-variant").addEventListener("click", () => iKo(() => lagRundtur(true)));
$("#angre").addEventListener("click", () => { respons($("#angre"), "Angret"); iKo(async () => angre()); });
$("#hjem").addEventListener("click", () => { if (!rute.punkter.length) return; respons($("#hjem"), "Ruten går tilbake til start"); leggTilPunkt([...rute.punkter[0]]); });
$("#snu").addEventListener("click", () => { respons($("#snu"), "Ruten er snudd"); iKo(async () => snu()); });
$("#tom").addEventListener("click", () => { respons($("#tom"), "Ruten er tømt. Trykk Angre for å få den tilbake."); iKo(async () => tom()); });
$("#send").addEventListener("click", () => lagre(true));
$("#lagre").addEventListener("click", () => lagre(false));
$("#tempo").value = localStorage.getItem("ruter_tempo") || "5:00";
$("#tempo").addEventListener("change", () => { localStorage.setItem("ruter_tempo", $("#tempo").value); tegnRute(); });
$("#gpx-ut").addEventListener("click", () => {
  const navn = rute.navn || `Rute ${komma(sisteBeregning.m / 1000)} km`;
  const b = sisteBeregning;
  const gpx = lagGpx(navn, b.c.map((c, i) => [c[0], c[1], b.h ? b.h[i] : null]));
  const a = el("a", { href: URL.createObjectURL(new Blob([gpx], { type: "application/gpx+xml" })), download: `${slug(navn)}.gpx` });
  document.body.append(a); a.click(); a.remove();
});
$("#gpx-inn").addEventListener("click", () => $("#gpx-fil").click());
$("#gpx-fil").addEventListener("change", async (e) => {
  const f = e.target.files[0]; if (!f) return;
  const { coords, navn } = lesGpx(await f.text());
  e.target.value = "";
  if (coords.length < 2) return toast("Fant ingen spor i fila.");
  settFastRute(coords, navn || f.name.replace(/\.gpx$/i, ""));
});
$("#knapp-lag").addEventListener("click", (e) => { e.stopPropagation(); $("#lagmeny").classList.toggle("skjult"); });
$("#knapp-spor").addEventListener("click", () => visSpor(!$("#knapp-spor").classList.contains("paa")).catch((e) => toast(e.message)));
$("#knapp-meg").addEventListener("click", finnMeg);
window.addEventListener("resize", () => sisteBeregning && tegnProfil(sisteBeregning));

tegnRute();
(async () => {
  if (new URLSearchParams(location.search).has("pc")) { // inne i PC-appen: bruk GitHub-tilgangen derfra
    document.body.classList.add("pc");
    try {
      const g = await (await fetch("/api/ruter/github")).json();
      if (g.token) { localStorage.setItem("lopeapp_token", g.token); localStorage.setItem("lopeapp_repo", g.repo); }
    } catch { /* appen kjører uten GitHub */ }
  }
  if (localStorage.getItem("ruter_spor")) visSpor(true).catch(() => {});
  dagensOkt().catch(() => {});
})();
