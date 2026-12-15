// Exhaustive MusicXML piano part extractor for v2 corpus building.
// Isolates 2-staff keyboard <part>s, validates >=85% 1-5 fingering purity, and parses with src/musicxml/parser.ts.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createJiti } from "jiti";
import { JSDOM } from "jsdom";

const { parseMusicXml } = createJiti(import.meta.url)("../../../src/musicxml/parser.ts");
const dom = new JSDOM("");
const { DOMParser, XMLSerializer } = dom.window;

const KEYBOARD_RE = /piano|klavier|clavier|pianoforte|fortepiano|harpsichord|cembalo|keyboard|pno/i;
const NON_KEYBOARD_RE = /organ|orgel|pipe|harp|guitar|violin|viola|cello|bass|flute|clarinet|oboe|trumpet|horn|voice|soprano|alto|tenor|baritone|choir|vocal|drum|percussion/i;

function isPianoScorePart(scorePartEl, partEl) {
  const stavesEls = Array.from(partEl.querySelectorAll("attributes > staves"));
  const hasTwoStaves = stavesEls.some((el) => el.textContent?.trim() === "2");
  const hasMoreStaves = stavesEls.some((el) => {
    const v = Number.parseInt(el.textContent?.trim() ?? "", 10);
    return Number.isFinite(v) && v >= 3;
  });
  if (!hasTwoStaves || hasMoreStaves) return false;

  // Reject scores with explicit Pedal clef / organ staff markers
  const partText = [
    scorePartEl?.querySelector("part-name")?.textContent ?? "",
    scorePartEl?.querySelector("part-abbreviation")?.textContent ?? "",
    ...Array.from(scorePartEl?.querySelectorAll("score-instrument > instrument-name") ?? []).map(
      (x) => x.textContent ?? ""
    ),
  ]
    .join(" ")
    .trim();

  if (partText && NON_KEYBOARD_RE.test(partText) && !KEYBOARD_RE.test(partText)) {
    return false;
  }

  const midiProgs = Array.from(
    scorePartEl?.querySelectorAll("midi-instrument > midi-program") ?? []
  )
    .map((el) => Number.parseInt(el.textContent?.trim() ?? "", 10))
    .filter(Number.isFinite);

  if (midiProgs.length > 0) {
    // General MIDI 1..8 are Piano/Chromatic Keyboard (Acoustic Grand .. Clavinet), excluding Organ (17..24) & Guitar (25..32)
    return midiProgs.some((p) => p >= 1 && p <= 8);
  }
  return !partText || KEYBOARD_RE.test(partText);
}

function isSingleStaffPianoPart(scorePartEl, partEl) {
  const stavesEls = Array.from(partEl.querySelectorAll("attributes > staves"));
  const explicitStaves = stavesEls
    .map((el) => Number.parseInt(el.textContent?.trim() ?? "", 10))
    .filter(Number.isFinite);
  if (explicitStaves.some((v) => v !== 1)) return false;

  const partText = [
    scorePartEl?.querySelector("part-name")?.textContent ?? "",
    scorePartEl?.querySelector("part-abbreviation")?.textContent ?? "",
    ...Array.from(scorePartEl?.querySelectorAll("score-instrument > instrument-name") ?? []).map(
      (x) => x.textContent ?? ""
    ),
  ]
    .join(" ")
    .trim();

  if (partText && NON_KEYBOARD_RE.test(partText) && !KEYBOARD_RE.test(partText)) {
    return false;
  }
  const midiProgs = Array.from(
    scorePartEl?.querySelectorAll("midi-instrument > midi-program") ?? []
  )
    .map((el) => Number.parseInt(el.textContent?.trim() ?? "", 10))
    .filter(Number.isFinite);
  if (midiProgs.length > 0) {
    return midiProgs.some((p) => p >= 1 && p <= 8);
  }
  return !partText || KEYBOARD_RE.test(partText);
}

function fingeringPurityOk(partEls, minDigits = 5) {
  const els = Array.isArray(partEls) ? partEls : [partEls];
  const fings = els.flatMap((p) => Array.from(p.querySelectorAll("notations > technical > fingering")));
  if (fings.length < minDigits) return false;
  let valid = 0;
  for (const el of fings) {
    const txt = (el.textContent ?? "").trim();
    if (/^[1-5](?:[-/][1-5])?$/.test(txt)) {
      valid++;
    }
  }
  return valid >= minDigits && valid / fings.length >= 0.85;
}

function serializeSinglePart(doc, scorePartEl, partEl) {
  const cloneDoc = doc.implementation.createDocument(null, "score-partwise", null);
  const root = cloneDoc.documentElement;
  root.setAttribute("version", doc.documentElement.getAttribute("version") ?? "4.0");
  const partList = cloneDoc.createElement("part-list");
  if (scorePartEl) {
    partList.appendChild(cloneDoc.importNode(scorePartEl, true));
  } else {
    const sp = cloneDoc.createElement("score-part");
    sp.setAttribute("id", partEl.getAttribute("id") ?? "P1");
    partList.appendChild(sp);
  }
  root.appendChild(partList);
  root.appendChild(cloneDoc.importNode(partEl, true));
  return new XMLSerializer().serializeToString(cloneDoc);
}

export function extractPianoParts(id, xmlText, minDigits = 5) {
  const doc = new DOMParser().parseFromString(xmlText, "application/xml");
  if (doc.querySelector("parsererror")) return [];

  const scoreParts = new Map();
  for (const sp of Array.from(doc.querySelectorAll("part-list > score-part"))) {
    const pid = sp.getAttribute("id");
    if (pid) scoreParts.set(pid, sp);
  }

  const results = [];
  const parts = Array.from(doc.querySelectorAll("score-partwise > part"));
  for (let pIdx = 0; pIdx < parts.length; pIdx++) {
    const partEl = parts[pIdx];
    const partId = partEl.getAttribute("id") || `P${pIdx + 1}`;
    const spEl = scoreParts.get(partId);
    if (!isPianoScorePart(spEl, partEl)) continue;
    if (!fingeringPurityOk(partEl, minDigits)) continue;

    const singleXml = parts.length === 1 ? xmlText : serializeSinglePart(doc, spEl, partEl);
    let parsed;
    try {
      parsed = parseMusicXml(singleXml, { DOMParser });
    } catch {
      continue;
    }
    const { noteEvents, ticksPerQuarter } = parsed;
    if (!noteEvents.length || !(ticksPerQuarter > 0)) continue;

    const ends = new Map();
    for (const note of noteEvents) {
      const uid = note.tieChainRootUid ?? note.noteUid;
      ends.set(uid, Math.max(ends.get(uid) ?? 0, note.onsetTick + note.durationTick));
    }
    const hands = ["RH", "LH"].map((hand) => {
      const notes = [];
      const labels = [];
      for (const n of noteEvents) {
        if (n.hand !== hand || n.isTieStop || n.isGrace || n.durationTick <= 0) continue;
        if (n.midi < 21 || n.midi > 108) continue;
        const duration = ends.get(n.noteUid) - n.onsetTick;
        if (!(duration > 0)) continue;
        const last = notes.at(-1);
        if (last && last[0] === n.onsetTick && last[2] === n.midi) {
          last[1] = Math.max(last[1], duration);
          labels[labels.length - 1] ||= n.anchorFinger ?? 0;
        } else {
          notes.push([n.onsetTick, duration, n.midi]);
          labels.push(n.anchorFinger ?? 0);
        }
      }
      return {
        name: `${id}_${partId}-${hand}`,
        piece_id: `${id}_${partId}`,
        hand,
        notes,
        labels: [labels],
        sec: 0.5 / ticksPerQuarter,
      };
    });
    const validHands = hands.filter((h) => h.notes.length > 0 && h.labels[0].some((f) => f > 0));
    if (validHands.length > 0) {
      results.push({ id, partId, hands: validHands });
    }
  }
  if (results.length === 0 && parts.length === 2) {
    const sp0 = scoreParts.get(parts[0].getAttribute("id") || "P1");
    const sp1 = scoreParts.get(parts[1].getAttribute("id") || "P2");
    if (isSingleStaffPianoPart(sp0, parts[0]) && isSingleStaffPianoPart(sp1, parts[1]) && fingeringPurityOk(parts, minDigits)) {
      const parsedPair = parts.map((pEl, idx) => {
        const sp = scoreParts.get(pEl.getAttribute("id") || `P${idx + 1}`);
        const singleXml = serializeSinglePart(doc, sp, pEl);
        try {
          return { el: pEl, parsed: parseMusicXml(singleXml, { DOMParser }) };
        } catch {
          return null;
        }
      });
      if (parsedPair.every((x) => x && x.parsed.noteEvents.length > 0 && x.parsed.ticksPerQuarter > 0)) {
        const med = (evs) => {
          const ms = evs.map((e) => e.midi).sort((a, b) => a - b);
          return ms[ms.length >> 1] ?? 60;
        };
        const m0 = med(parsedPair[0].parsed.noteEvents);
        const m1 = med(parsedPair[1].parsed.noteEvents);
        const clef0 = (parsedPair[0].el.querySelector("attributes > clef > sign")?.textContent ?? "").trim();
        const clef1 = (parsedPair[1].el.querySelector("attributes > clef > sign")?.textContent ?? "").trim();
        const rhFirst = clef0 === "G" && clef1 === "F" ? true : clef0 === "F" && clef1 === "G" ? false : m0 >= m1;
        const assign = rhFirst ? ["RH", "LH"] : ["LH", "RH"];
        const hands = [];
        for (let idx = 0; idx < 2; idx++) {
          const hand = assign[idx];
          const { noteEvents, ticksPerQuarter } = parsedPair[idx].parsed;
          const ends = new Map();
          for (const note of noteEvents) {
            const uid = note.tieChainRootUid ?? note.noteUid;
            ends.set(uid, Math.max(ends.get(uid) ?? 0, note.onsetTick + note.durationTick));
          }
          const notes = [];
          const labels = [];
          for (const n of noteEvents) {
            if (n.isTieStop || n.isGrace || n.durationTick <= 0) continue;
            if (n.midi < 21 || n.midi > 108) continue;
            const duration = ends.get(n.noteUid) - n.onsetTick;
            if (!(duration > 0)) continue;
            const last = notes.at(-1);
            if (last && last[0] === n.onsetTick && last[2] === n.midi) {
              last[1] = Math.max(last[1], duration);
              labels[labels.length - 1] ||= n.anchorFinger ?? 0;
            } else {
              notes.push([n.onsetTick, duration, n.midi]);
              labels.push(n.anchorFinger ?? 0);
            }
          }
          if (notes.length > 0 && labels.some((f) => f > 0)) {
            hands.push({
              name: `${id}_P12-${hand}`,
              piece_id: `${id}_P12`,
              hand,
              notes,
              labels: [labels],
              sec: 0.5 / ticksPerQuarter,
            });
          }
        }
        if (hands.length > 0) {
          results.push({ id, partId: "P12", hands });
        }
      }
    }
  }
  return results;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = process.argv[2];
  const minDigits = Number(process.argv[3] ?? 5);
  const items = JSON.parse(readFileSync(0, "utf8"));
  for (const item of items) {
    const id = typeof item === "string" ? item : item.id;
    const file = typeof item === "string" ? join(dir, `${id}.musicxml`) : item.path;
    try {
      const xml = readFileSync(file, "utf8");
      const parts = extractPianoParts(id, xml, minDigits);
      if (parts.length > 0) {
        console.log(JSON.stringify({ id, parts }));
      }
    } catch {
      // Skip malformed individual files cleanly
    }
  }
}
