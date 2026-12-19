import { useMemo, useState } from "react";
import { StudioIcon } from "./StudioIcon";
import type { LocalScoreMeta } from "../library/localScoreStore";
import type { ExampleScore } from "../musicxml/exampleScores";
import {
  SCORE_CATEGORIES,
  categoryLabel,
  formatScoreSize,
  sectionLabel,
} from "../../shared/scoreLibrary";

interface Props {
  localScores: LocalScoreMeta[];
  exampleScores: ExampleScore[];
  onBack: () => void;
  onBrowse: () => void;
  onOpenOnlineLibrary?: () => void;
  onOpenLocalScore: (id: string) => void;
  onOpenExample: (score: ExampleScore) => void;
  onExportLocalScore: (id: string) => void;
  onDeleteLocalScore: (id: string) => void;
}

type SourceFilter = "all" | "saved" | "example";

/**
 * Standalone offline score library page (not a homepage section).
 *
 * The score list lives inside a scrollable menu with a bounded height, so a
 * large local library never turns into an endlessly long page.
 */
export function OfflineLibraryPage({
  localScores,
  exampleScores,
  onBack,
  onBrowse,
  onOpenOnlineLibrary,
  onOpenLocalScore,
  onOpenExample,
  onExportLocalScore,
  onDeleteLocalScore,
}: Props) {
  const [query, setQuery] = useState("");
  const [source, setSource] = useState<SourceFilter>("all");
  const [category, setCategory] = useState<string>("all");

  const savedRows = useMemo(
    () => [...localScores].sort((a, b) => b.savedAt - a.savedAt),
    [localScores],
  );

  const visibleSaved = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    return savedRows.filter((score) => {
      if (source !== "all" && source !== "saved") return false;
      if (category !== "all" && score.category !== category) return false;
      if (!needle) return true;
      return [
        score.title,
        score.composer,
        score.fileName,
        score.category ? categoryLabel(score.category) : "",
        score.section ? sectionLabel(score.section) : "",
      ]
        .join(" ")
        .toLocaleLowerCase()
        .includes(needle);
    });
  }, [savedRows, query, source, category]);

  const visibleExamples = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    if (source === "saved") return [];
    return exampleScores.filter((score) => {
      if (category !== "all" && score.category !== category) return false;
      if (!needle) return true;
      return `${score.title} ${score.detail} ${categoryLabel(score.category)}`
        .toLocaleLowerCase()
        .includes(needle);
    });
  }, [exampleScores, query, source, category]);

  const total = visibleSaved.length + visibleExamples.length;
  const hasFilter = query.trim() !== "" || source !== "all" || category !== "all";

  return (
    <div className="offline-lib">
      <header className="offline-lib-head">
        <button type="button" className="offline-lib-back" onClick={onBack} aria-label="返回首页">
          <StudioIcon name="left" size={18} />
          <span>返回</span>
        </button>
        <div className="offline-lib-title">
          <h1><StudioIcon name="folder" size={20} />离线曲谱库</h1>
          <p>本机保存的乐谱离线可用；打开任意乐谱后会自动留存在这里。</p>
        </div>
        <div className="offline-lib-head-actions">
          <button type="button" className="offline-lib-import" onClick={onBrowse}>
            <StudioIcon name="upload" size={17} />导入乐谱
          </button>
          {onOpenOnlineLibrary && (
            <button type="button" className="offline-lib-online" onClick={onOpenOnlineLibrary}>
              <StudioIcon name="cloud" size={16} />在线曲谱库
            </button>
          )}
        </div>
      </header>

      <div className="offline-lib-controls">
        <label className="offline-lib-search">
          <StudioIcon name="search" size={17} />
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="检索曲名、作曲家、文件名或分类"
            aria-label="检索离线曲谱"
          />
          {query && (
            <button type="button" onClick={() => setQuery("")} aria-label="清空检索">
              <StudioIcon name="close" size={14} />
            </button>
          )}
        </label>
        <div className="offline-lib-filters" role="group" aria-label="曲谱来源筛选">
          {([
            ["all", "全部"],
            ["saved", "本机保存"],
            ["example", "内置示例"],
          ] as const).map(([id, label]) => (
            <button
              key={id}
              type="button"
              aria-pressed={source === id}
              onClick={() => setSource(id)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      <div className="offline-lib-categories" role="group" aria-label="曲谱分类筛选">
        <button
          type="button"
          aria-pressed={category === "all"}
          onClick={() => setCategory("all")}
        >
          全部分类
        </button>
        {SCORE_CATEGORIES.map((item) => (
          <button
            key={item.id}
            type="button"
            aria-pressed={category === item.id}
            onClick={() => setCategory(item.id)}
          >
            {item.label}
          </button>
        ))}
      </div>

      <div className="offline-lib-scroll">
        {total > 0 ? (
          <ul className="offline-lib-list">
            {visibleSaved.map((score) => {
              const meta = [
                score.composer || "佚名",
                score.section ? sectionLabel(score.section) : "",
                score.category ? categoryLabel(score.category) : "",
                formatScoreSize(score.size),
                score.source === "import" ? "本地导入" : "曲库保存",
              ].filter(Boolean);
              return (
                <li key={score.id} className="offline-lib-item">
                  <button
                    type="button"
                    className="offline-lib-open"
                    onClick={() => onOpenLocalScore(score.id)}
                    aria-label={`打开 ${score.title}`}
                  >
                    <span className="offline-lib-icon"><StudioIcon name="music" size={18} /></span>
                    <span className="offline-lib-copy">
                      <strong>{score.title}</strong>
                      <small>{meta.join(" · ")}</small>
                    </span>
                    <StudioIcon name="right" size={16} />
                  </button>
                  <div className="offline-lib-actions">
                    <button
                      type="button"
                      onClick={() => onExportLocalScore(score.id)}
                      title="保存到其他位置（导出 / 系统分享）"
                      aria-label={`导出 ${score.title}`}
                    >
                      <StudioIcon name="download" size={15} /><span>另存/导出</span>
                    </button>
                    <button
                      type="button"
                      className="offline-lib-delete"
                      onClick={() => {
                        if (typeof window.confirm === "function" && !window.confirm(`从本机移除《${score.title}》吗？`)) return;
                        onDeleteLocalScore(score.id);
                      }}
                      aria-label={`移除 ${score.title}`}
                    >
                      移除
                    </button>
                  </div>
                </li>
              );
            })}
            {visibleExamples.map((score) => (
              <li key={`example-${score.title}`} className="offline-lib-item">
                <button
                  type="button"
                  className="offline-lib-open"
                  onClick={() => onOpenExample(score)}
                  aria-label={`打开内置示例 ${score.title}`}
                >
                  <span className="offline-lib-icon"><StudioIcon name="piano" size={18} /></span>
                  <span className="offline-lib-copy">
                    <span className="offline-lib-example-title">
                      <strong>{score.title}</strong>
                      <span className="offline-lib-badge">示例</span>
                    </span>
                    <small>{score.detail} · {categoryLabel(score.category)}</small>
                  </span>
                  <StudioIcon name="right" size={16} />
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <div className="offline-lib-empty">
            <StudioIcon name="folder" size={28} />
            <p>{hasFilter ? "没有符合条件的曲谱，试试其他关键词或筛选。" : "这里还没有曲谱。"}</p>
            {!hasFilter && (
              <p className="offline-lib-empty-hint">
                从在线曲谱库打开乐谱会自动留存，也可以直接导入本地文件。
              </p>
            )}
          </div>
        )}
      </div>

      <footer className="offline-lib-foot">
        共 {total} 首{hasFilter ? ` · 本机 ${localScores.length} 首` : ""}
      </footer>
    </div>
  );
}
