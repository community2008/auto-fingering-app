import { useState } from "react";
import { StudioIcon } from "./StudioIcon";
import { isNativeApp } from "../platform";
import type { LibraryPreset } from "./ScoreLibraryDialog";
import { SCORE_CATEGORIES } from "../../shared/scoreLibrary";

interface Props {
  optionsId: string;
  status: string;
  error: string | null;
  onBrowse: () => void;
  onUpload: (file: File) => void;
  onOpenStudy: () => void;
  onOpenLibrary?: (preset?: LibraryPreset) => void;
  onOpenOfflineLibrary: () => void;
  localScoreCount: number;
}

export function ScoreWelcome({
  optionsId,
  status,
  error,
  onBrowse,
  onUpload,
  onOpenStudy,
  onOpenLibrary,
  onOpenOfflineLibrary,
  localScoreCount,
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
            <span>支持 .musicxml、.xml、.mxl</span>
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

      <section aria-labelledby="local-library-heading" className="local-library local-library-entry">
        <div className="local-library-head">
          <h2 id="local-library-heading" className="welcome-heading">
            <StudioIcon name="folder" size={20} />离线曲谱库
          </h2>
          <p>本机保存的乐谱与内置示例集中在这里，支持检索；打开过的乐谱会自动留存，离线也能练。</p>
        </div>
        <button type="button" className="local-library-open" onClick={onOpenOfflineLibrary}>
          <span className="local-library-open-icon"><StudioIcon name="folder" size={22} /></span>
          <span className="local-library-open-copy">
            <strong>打开离线曲谱库</strong>
            <small>已保存 {localScoreCount} 首本机乐谱 · 含内置示例 · 支持检索</small>
          </span>
          <StudioIcon name="right" size={18} />
        </button>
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
