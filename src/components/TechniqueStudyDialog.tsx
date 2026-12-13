import { useEffect, useRef, useState } from "react";
import type { ExampleScore } from "../musicxml/exampleScores";
import { buildTechniqueStudy, STUDY_KEYS, studyDegrees, type StudyKey, type StudyKind } from "../musicxml/techniqueStudy";
import { StudioIcon } from "./StudioIcon";

export function TechniqueStudyDialog({ onOpen, onClose }: {
  onOpen: (study: ExampleScore) => void;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [key, setKey] = useState<StudyKey>(STUDY_KEYS[0]);
  const [kind, setKind] = useState<StudyKind>("scale");
  const [octaves, setOctaves] = useState<1 | 2>(1);
  useEffect(() => {
    const el = dialog.current!;
    if (el.showModal) el.showModal();
    else el.open = true;
  }, []);
  const notes = studyDegrees(key, kind).map(p => p.label);
  return (
    <dialog ref={dialog} className="study-dialog" aria-labelledby="study-heading"
      onCancel={onClose} onKeyDown={event => event.stopPropagation()}>
      <div className="flex items-center justify-between">
        <h2 id="study-heading" className="welcome-heading"><StudioIcon name="piano" size={22} />基本功练习</h2>
        <button type="button" onClick={onClose} className="nav-action" aria-label="关闭"><StudioIcon name="close" /></button>
      </div>
      <fieldset>
        <legend>练习内容</legend>
        <div className="study-options">
          <button type="button" aria-pressed={kind === "scale"} onClick={() => setKind("scale")}>大调音阶</button>
          <button type="button" aria-pressed={kind === "arpeggio"} onClick={() => setKind("arpeggio")}>大三和弦琶音</button>
        </div>
      </fieldset>
      <fieldset>
        <legend>调性</legend>
        <div className="study-options study-keys">
          {STUDY_KEYS.map(k => (
            <button type="button" key={k.name} aria-pressed={key === k} onClick={() => setKey(k)}>
              {k.name}<small>{k.fifths === 0 ? "自然" : `${Math.abs(k.fifths)}${k.fifths > 0 ? "♯" : "♭"}`}</small>
            </button>
          ))}
        </div>
      </fieldset>
      <fieldset>
        <legend>上行再下行</legend>
        <div className="study-options">
          <button type="button" aria-pressed={octaves === 1} onClick={() => setOctaves(1)}>一个八度</button>
          <button type="button" aria-pressed={octaves === 2} onClick={() => setOctaves(2)}>两个八度</button>
        </div>
      </fieldset>
      <div className="study-preview">
        <div aria-live="polite">{[...notes, notes[0]].map((n, i) => <span key={i}>{n}</span>)}</div>
        <p>从 ♩ = 72 开始，可分手慢练或开启等待模式。双手指法都从拇指 1 数到小指 5。</p>
      </div>
      <div className="flex justify-end gap-3">
        <button className="nav-action" type="button" onClick={onClose}>取消</button>
        <button className="upload-score" type="button" onClick={() => {
          onClose();
          onOpen(buildTechniqueStudy(key, kind, octaves));
        }}>打开练习谱<StudioIcon name="right" /></button>
      </div>
    </dialog>
  );
}
