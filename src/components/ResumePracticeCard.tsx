import { StudioIcon } from "./StudioIcon";
import { useState } from "react";
import type { ResumePractice, resumeTarget } from "../practice/resumePractice";

interface Props {
  state: ResumePractice;
  target: ReturnType<typeof resumeTarget>;
  count: number;
  selected: number;
  playingStarted: boolean;
  onBegin: (index: number) => boolean;
  onDismiss: (measure: number, lastEvidenceAt: number) => void;
  onUpdate: (change: (current: ResumePractice) => ResumePractice) => void;
}

export function ResumePracticeCard({state, target, count, selected, playingStarted, onBegin, onUpdate, onDismiss}: Props) {
  const [choosing, setChoosing] = useState(false);
  const [choice, setChoice] = useState("");
  const [settings, setSettings] = useState(false);
  const [noPlayableStep, setNoPlayableStep] = useState(false);
  function begin(index: number) {
    const success = onBegin(index);
    setNoPlayableStep(!success);
    if (!success) setChoosing(true);
  }
  const number = choice === "" ? selected + 1 : Number(choice);
  const valid = Number.isInteger(number) && number >= 1 && number <= count;
  const button = "rounded-md bg-white px-2 py-1 text-slate-600 hover:bg-teal-50 hover:text-teal-800";
  const primary = "rounded-md bg-teal-700 px-2.5 py-1.5 font-semibold text-white hover:bg-teal-800 disabled:opacity-50";
  return <section aria-label="续练" className="resume-tools text-xs">
    <div className="flex flex-wrap items-center gap-1.5">
      {!playingStarted && <><strong className="hidden text-teal-900 xl:inline">接着练</strong>
        {target && !choosing ? <>
          <span>{target.reason === "chosen" ? "你指定了下次的起点。" : target.reason === "missed"
            ? `${new Date(target.at).toLocaleDateString()} 记录：最近两遍在第 ${target.trouble + 1} 小节都有漏音。`
            : "上次弹到这里。"}</span>
          <button className={primary} onClick={() => begin(target.measure)}>从第 {target.measure + 1} 小节开始</button>
          <button className={button} onClick={() => setChoosing(true)}>今天弹别处</button>
          {target.reason === "missed" && <button className={button} onClick={() => onDismiss(target.trouble, target.at)}>先放下这段</button>}
        </> : <>
          <label className="whitespace-nowrap">从第 <input aria-label="起始小节" type="number" min={1} max={count}
            value={choice} placeholder={String(selected + 1)}
            onChange={event => setChoice(event.target.value)} className="w-12 rounded-md border border-slate-300 px-1 py-1 text-center font-medium placeholder:text-slate-600" /> 小节开始</label>
          <button className={primary} disabled={!valid} onClick={() => begin(number - 1)}>开始练习</button>
        </>}
      </>}
      {noPlayableStep && <span role="status">从此处到曲尾没有当前手别的音，请选择更早的小节或切换手别。</span>}
      <button className={button + " inline-flex items-center gap-1"} aria-expanded={settings} onClick={() => setSettings(!settings)}>
        续练设置<StudioIcon name="down" size={13} />
      </button>
    </div>
    {settings && <div className="mt-2 flex flex-wrap items-center gap-2">
      <button className={button} onClick={() => onUpdate(current => ({...current, next: selected, nextFingerprint: undefined}))}>下次从第 {selected + 1} 小节开始</button>
      {state.next !== undefined && <button className={button} onClick={() => onUpdate(current => ({...current, next: undefined, nextFingerprint: undefined}))}>清除指定起点（{state.nextFingerprint ? "原谱" : ""}第 {state.next + 1} 小节）</button>}
      <label><input type="checkbox" checked={state.suggest ?? false}
        onChange={event => { const suggest = event.target.checked; onUpdate(current => ({...current, suggest})); }} /> 推荐反复漏音的小节</label>
    </div>}
  </section>;
}
