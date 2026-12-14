// Use the application's hand allocation, tie chains and fingering syntax.
// This script only reads the temporary files selected by pdmx.py.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createJiti } from "jiti";
import { JSDOM } from "jsdom";

const { parseMusicXml } = createJiti(import.meta.url)("../../src/musicxml/parser.ts");
const { DOMParser } = new JSDOM("").window;

export function extractHands(id, xml) {
  const { noteEvents, ticksPerQuarter } = parseMusicXml(xml, { DOMParser });
  const ends = new Map();
  for (const note of noteEvents) {
    const uid = note.tieChainRootUid ?? note.noteUid;
    ends.set(uid, Math.max(ends.get(uid) ?? 0, note.onsetTick + note.durationTick));
  }
  return ["RH", "LH"].map(hand => {
    const notes = [], labels = [];
    for (const n of noteEvents) {
      if (n.hand !== hand || n.isTieStop || n.isGrace || n.durationTick <= 0) continue;
      const duration = ends.get(n.noteUid) - n.onsetTick;
      const last = notes.at(-1);
      if (last && last[0] === n.onsetTick && last[2] === n.midi) {
        last[1] = Math.max(last[1], duration);
        labels[labels.length - 1] ||= n.anchorFinger ?? 0;
      } else {
        notes.push([n.onsetTick, duration, n.midi]);
        labels.push(n.anchorFinger ?? 0);
      }
    }
    return { name: id + "-" + hand, hand, notes, labels: [labels], sec: 0.5 / ticksPerQuarter };
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = process.argv[2];
  for (const id of JSON.parse(readFileSync(0, "utf8"))) {
    const xml = readFileSync(join(dir, id + ".musicxml"), "utf8");
    console.log(JSON.stringify([id, extractHands(id, xml)]));
  }
}
