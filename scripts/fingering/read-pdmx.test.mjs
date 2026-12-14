import assert from "node:assert/strict";
import test from "node:test";
import { extractHands } from "./read-pdmx.mjs";

test("training follows the web parser, joining ties, voices and duplicate attacks", () => {
  const pitch = "<pitch><step>C</step><octave>4</octave></pitch>";
  const note = (staff, finger, tie = "") => `<note>${pitch}<duration>2</duration>${tie}
    <voice>${staff === 1 ? 1 : 5}</voice><staff>${staff}</staff>
    <notations><technical><fingering alternate="yes">3</fingering>
    <fingering>${finger}</fingering></technical></notations></note>`;
  const back = "<backup><duration>2</duration></backup>";
  const xml = `<score-partwise><part-list><score-part id="P1"><part-name>Piano</part-name>
    </score-part></part-list><part id="P1"><measure number="1">
    <attributes><divisions>2</divisions><staves>2</staves></attributes>
    ${note(1, "1-3", '<tie type="start"/>')}${back}${note(1, "")}${back}
    ${note(2, 5)}</measure><measure number="2">${note(1, 2, '<tie type="stop"/>')}
    ${note(1, "")}</measure></part></score-partwise>`;
  const [rh, lh] = extractHands("sample", xml);
  assert.equal(rh.hand, "RH");
  assert.deepEqual(rh.notes, [[0, 4, 60], [4, 2, 60]]);
  assert.deepEqual(rh.labels, [[1, 0]]);
  assert.equal(rh.sec, 0.25);
  assert.equal(lh.hand, "LH");
  assert.deepEqual(lh.labels, [[5]]);
});
