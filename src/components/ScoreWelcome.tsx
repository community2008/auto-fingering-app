import { useState } from "react";
import { StudioIcon } from "./StudioIcon";
import { isNativeApp } from "../platform";
import type { LibraryPreset } from "./ScoreLibraryDialog";
import type { LocalScoreMeta } from "../library/localScoreStore";
import type { ExampleScore } from "../musicxml/exampleScores";
import {
  SCORE_CATEGORIES,
  categoryLabel,
  formatScoreSize,
  sectionLabel,
} from "../../shared/scoreLibrary";

interface Props {
  optionsId: string;
  status: string;
  error: string | null;
  onBrowse: () => void;
  onUpload: (file: File) => void;
  onOpenStudy: () => void;
  onOpenLibrary?: (preset?: LibraryPreset) => void;
  localScores?: LocalScoreMeta[];
  onOpenLocalScore?: (id: string) => void;
  onExportLocalScore?: (id: string) => void;
  onDeleteLocalScore?: (id: string) => void;
  exampleScores?: ExampleScore[];
  onOpenExample?: (score: ExampleScore) => void;
}

export function ScoreWelcome({
  optionsId,
  status,
  error,
  onBrowse,
  onUpload,
  onOpenStudy,
  onOpenLibrary,
  localScores = [],
  onOpenLocalScore,
  onExportLocalScore,
  onDeleteLocalScore,
  exampleScores = [],
  onOpenExample,
}: Props) {
  const [dragging, setDragging] = useState(false);
  const nativeApp = isNativeApp();
  const busy = status.startsWith("正在");

  return (
    <div className="welcome">
      <section
        aria-labelledby="welcome-heading"
        className="score-import"
        data-dragging={dragging}
        onDragOver={event => {
          if (!event.dataTransfer.types.includes("Files")) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = "copy";
          setDragging(true);
        }}
        onDragLeave={event => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
        }}
        onDrop={event => {
          event.preventDefault();
          setDragging(false);
          const file = event.dataTransfer.files[0];
          if (file) onUpload(file);
        }}
      >
        <img src="/piano-landscape.webp" alt="" className="score-landscape" draggable={false} />
        <div className="import-copy">
          <h2 id="welcome-heading">导入乐谱，开始练习</h2>
          <p>自动标注双手指法，跟随乐谱与琴键逐拍练习。</p>
          <div className="import-actions">
            <button className="upload-score" type="button" onClick={onBrowse}>
              <StudioIcon name="upload" size={19} /> 导入乐谱
            </button>
            {!nativeApp && <span className="drag-hint">或拖放文件到这里</span>}
          </div>
          <div className="import-hints">
            <span>支持 .musicxml、.xml、.mxl、.mid（MIDI 文件可直接跟弹）</span>
            <button type="button" popoverTarget={optionsId}>
              <StudioIcon name="sliders" size={15} />导入选项
            </button>
          </div>
        </div>
        {dragging && !nativeApp && <div className="drop-target"><StudioIcon name="upload" size={28} />松开以导入乐谱</div>}
      </section>
      {error ? (
        <p role="alert" className="import-message bg-red-50 text-red-800">无法加载乐谱。{error}</p>
      ) : status !== "就绪" && (
        <p role="status" className="import-message bg-teal-50 text-teal-900">
          {busy && <span className="size-4 shrink-0 rounded-full border-2 border-teal-700 border-t-transparent motion-safe:animate-spin" />}
          {status}
        </p>
      )}

      {onOpenLibrary && (
        <section aria-labelledby="online-library-heading" className="online-library">
          <div className="online-library-copy">
            <h2 id="online-library-heading" className="welcome-heading"><StudioIcon name="cloud" size={20} />在线曲谱库</h2>
            <p>在线获取 MusicXML 乐谱，按分区与子分类检索；打开即自动留存到本地乐谱库，离线也能练。</p>
          </div>
          <div className="online-library-actions">
            <button type="button" className="online-library-open" onClick={() => onOpenLibrary()}>
              <StudioIcon name="search" size={17} />浏览与检索曲谱
            </button>
            <div className="online-library-chips" aria-label="曲谱子分类">
              {SCORE_CATEGORIES.map((category) => (
                <button
                  key={category.id}
                  type="button"
                  onClick={() => onOpenLibrary({ section: "human", category: category.id })}
                >
                  {category.label}
                </button>
              ))}
              <button type="button" className="ai-chip" onClick={() => onOpenLibrary({ section: "ai", category: "all" })}>
                AI 乐谱
              </button>
            </div>
          </div>
        </section>
      )}

      <section aria-labelledby="local-library-heading" className="local-library">
        <div className="local-library-head">
          <h2 id="local-library-heading" className="welcome-heading">
            <StudioIcon name="folder" size={20} />本地乐谱库
          </h2>
          <p>在线打开的乐谱会自动留存到此处，离线可用；也可导入本地文件后另存到其他位置。</p>
        </div>
        {exampleScores.length > 0 || localScores.length > 0 ? (
          <ul className="local-score-list">
            {exampleScores.map((score) => (
              <li key={`example-${score.title}`} className="local-score-item">
                <button
                  type="button"
                  className="local-score-open"
                  onClick={() => onOpenExample?.(score)}
                  aria-label={`打开内置示例 ${score.title}`}
                >
                  <span className="local-score-icon"><StudioIcon name="music" size={18} /></span>
                  <span className="local-score-copy">
                    <span className="flex items-center gap-1.5">
                      <strong>{score.title}</strong>
                      <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-500">示例</span>
                    </span>
                    <small>{score.detail}</small>
                  </span>
                </button>
              </li>
            ))}
            {localScores.map((score) => {
              const meta = [
                score.composer || "佚名",
                score.section ? sectionLabel(score.section) : "",
                score.category ? categoryLabel(score.category) : "",
                formatScoreSize(score.size),
              ].filter(Boolean);
              return (
                <li key={score.id} className="local-score-item">
                  <button
                    type="button"
                    className="local-score-open"
                    onClick={() => onOpenLocalScore?.(score.id)}
                    aria-label={`打开 ${score.title}`}
                  >
                    <span className="local-score-icon"><StudioIcon name="music" size={18} /></span>
                    <span className="local-score-copy">
                      <strong>{score.title}</strong>
                      <small>{meta.join(" · ")}</small>
                    </span>
                  </button>
                  <div className="local-score-actions">
                    <button
                      type="button"
                      onClick={() => onExportLocalScore?.(score.id)}
                      title="保存到其他位置（导出 / 系统分享）"
                      aria-label={`导出 ${score.title}`}
                    >
                      <StudioIcon name="download" size={15} />另存/导出
                    </button>
                    <button
                      type="button"
                      className="local-score-delete"
                      onClick={() => {
                        if (typeof window.confirm === "function" && !window.confirm(`从本机移除《${score.title}》吗？`)) return;
                        onDeleteLocalScore?.(score.id);
                      }}
                      aria-label={`移除 ${score.title}`}
                    >
                      移除
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="library-state">还没有留存的乐谱。从上方在线曲谱库打开任意乐谱，它会自动保存到这里。</p>
        )}
      </section>

      <section aria-labelledby="study-heading" className="examples">
        <h2 id="study-heading" className="welcome-heading"><StudioIcon name="piano" size={20} />练习工具</h2>
        <div className="example-list">
          <button className="example-score study-picker" type="button" onClick={onOpenStudy} aria-haspopup="dialog">
            <span className="score-cover"><StudioIcon name="piano" size={30} /></span>
            <span><strong>基本功练习</strong><small>12 调 · 音阶与琶音</small></span>
            <StudioIcon name="right" size={18} />
          </button>
        </div>
      </section>
    </div>
  );
}
