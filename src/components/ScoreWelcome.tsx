import { useState } from "react";
import { exampleScores, type ExampleScore } from "../musicxml/exampleScores";
import { StudioIcon } from "./StudioIcon";
import { isNativeApp } from "../platform";
import type { LibraryPreset } from "./ScoreLibraryDialog";
import type { LocalScoreMeta } from "../library/localScoreStore";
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
  onExample: (score: ExampleScore) => void;
  onOpenStudy: () => void;
  onOpenLibrary?: (preset?: LibraryPreset) => void;
  localScores?: LocalScoreMeta[];
  onOpenLocalScore?: (id: string) => void;
  onExportLocalScore?: (id: string) => void;
  onDeleteLocalScore?: (id: string) => void;
}

// Miniature staff excerpts, kept as vectors so the notes stay crisp on small screens.
function ScoreCover({ index }: { index: number }) {
  const notes = [[12, 41], [25, 36], [38, 31], [51, 26]];
  return (
    <svg className="score-cover" width="68" height="64" viewBox="0 0 68 64" aria-hidden="true">
      <g transform="rotate(-10 34 32)">
        {[21, 26, 31, 36, 41].map(y => (
          <path key={y} d={`M-5 ${y}H73`} stroke="currentColor" opacity=".38" strokeWidth=".8" />
        ))}
        {index === 0 ? (
          <>
            {notes.map(([x, y]) => (
              <g key={x}>
                <ellipse cx={x} cy={y} rx="4" ry="2.6" transform={`rotate(-20 ${x} ${y})`} />
                <path d={`M${x + 3.4} ${y}v-18`} stroke="currentColor" strokeWidth="1.3" />
              </g>
            ))}
            <path d="M15 22.5 55 7v4L15 26Z" />
          </>
        ) : index === 1 ? (
          [15, 33, 51].map((x, i) => (
            <g key={x} transform={`translate(${x} ${41 - i * 2.5})`}>
              {[0, -5, -10].map(y => (
                <ellipse key={y} cy={y} rx="4" ry="2.5" transform={`rotate(-18 0 ${y})`} />
              ))}
              <path d="M3.4 0v-26" stroke="currentColor" strokeWidth="1.3" />
            </g>
          ))
        ) : (
          <>
            {[[12, 36], [25, 26], [38, 31], [51, 21]].map(([x, y]) => (
              <g key={x}>
                <ellipse cx={x} cy={y} rx="4" ry="2.6" transform={`rotate(-20 ${x} ${y})`} />
                <path d={`M${x - 3.4} ${y}V${57 - x / 4}`} stroke="currentColor" strokeWidth="1.3" />
              </g>
            ))}
            <path d="M8 50 48 40v4L8 54ZM8 44 48 34v3L8 47Z" />
          </>
        )}
      </g>
    </svg>
  );
}

const QUICK_LIBRARY_CATEGORIES = SCORE_CATEGORIES.filter((category) =>
  ["acg", "etude", "classical", "pop"].includes(category.id),
);

export function ScoreWelcome({
  optionsId,
  status,
  error,
  onBrowse,
  onUpload,
  onExample,
  onOpenStudy,
  onOpenLibrary,
  localScores = [],
  onOpenLocalScore,
  onExportLocalScore,
  onDeleteLocalScore,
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
            <p>在线获取 MusicXML 乐谱，按分区与子分类检索，登录 GitHub 即可上传分享。</p>
          </div>
          <div className="online-library-actions">
            <button type="button" className="online-library-open" onClick={() => onOpenLibrary()}>
              <StudioIcon name="search" size={17} />浏览与检索曲谱
            </button>
            <div className="online-library-chips" aria-label="热门分类">
              {QUICK_LIBRARY_CATEGORIES.map((category) => (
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

      {localScores.length > 0 && (
        <section aria-labelledby="local-scores-heading" className="local-library">
          <div className="local-library-head">
            <h2 id="local-scores-heading" className="welcome-heading">
              <StudioIcon name="folder" size={20} />我的乐谱
            </h2>
            <p>从在线曲谱库下载的乐谱已保存在 App 内部存储区，离线也能打开，并可另存到其他位置。</p>
          </div>
          <ul className="local-score-list">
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
        </section>
      )}

      <section aria-labelledby="examples-heading" className="examples">
        <h2 id="examples-heading" className="welcome-heading"><StudioIcon name="music" size={20} />示例乐谱</h2>
        <div className="example-list">
          {exampleScores.map((example, index) => (
            <button key={example.title} type="button" className="example-score" onClick={() => onExample(example)}>
              <ScoreCover index={index} />
              <span>
                <strong>{example.title}</strong>
                <small>{example.detail}</small>
              </span>
              <StudioIcon name="right" size={18} />
            </button>
          ))}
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
