import { useState } from "react";
import type { PopoverAnchorRect } from "./NoteAnchorPopover";
import type { NoteExplain } from "../explain/noteExplain";
import { getSymbolCard, SYMBOL_SOURCE } from "../content/cishoonSymbols";
import { SymbolCardView } from "./SymbolCardView";
import { StudioIcon } from "./StudioIcon";

export interface NoteExplainPopoverProps {
  explain: NoteExplain | null;
  /** Kept for API compatibility; the panel is docked to the left like cishoon. */
  anchorRect?: PopoverAnchorRect | null;
  onClose: () => void;
  onPlayExample?: (key: string, music: string) => void;
  playingExample?: string | null;
  onOpenSymbolTable?: () => void;
}

const FINGER_CN: Record<number, string> = {
  1: "拇指",
  2: "食指",
  3: "中指",
  4: "无名指",
  5: "小指",
};

/**
 * Explain-mode side panel (warm card style, mirroring cishoon):
 * the embedded symbol introduction card for the tapped note, followed by
 * this app's fingering reasoning layer.
 */
export function NoteExplainPopover({
  explain,
  onClose,
  onPlayExample,
  playingExample,
  onOpenSymbolTable,
}: NoteExplainPopoverProps) {
  const [picked, setPicked] = useState<{ noteKey: string; cardId: string } | null>(null);
  if (!explain) return null;

  const noteKey = `${explain.measureLabel}|${explain.title}|${explain.durationLabel}`;
  const nearRefs = explain.symbolCards;
  const defaultCardId = nearRefs[0]?.cardId ?? null;
  const activeCardId = picked && picked.noteKey === noteKey ? picked.cardId : defaultCardId;
  const card = activeCardId ? getSymbolCard(activeCardId) : null;
  const context = activeCardId ? explain.symbolContexts[activeCardId] ?? [] : [];

  const isRH = explain.hand === "RH";
  const sevColor =
    explain.cueSeverity === "danger"
      ? "#c0392b"
      : explain.cueSeverity === "warn"
        ? "#b8860b"
        : "#4f46e5";

  const selectCard = (cardId: string) => setPicked({ noteKey, cardId });

  return (
    <aside
      role="dialog"
      aria-label="解释模式"
      data-testid="note-explain-popover"
      className="explain-popover explain-drawer"
    >
      <header className="explain-head">
        <div className="explain-head-main">
          <span className="explain-eyebrow">解释模式 · {explain.measureLabel}</span>
          <div className="explain-title-row">
            <span className="explain-pitch">
              {card ? (
                <>
                  {card.name}
                  <span className="explain-pitch-en">（{card.en}）</span>
                </>
              ) : (
                explain.title
              )}
            </span>
          </div>
          <div className="explain-subline">
            <span className={`explain-hand-chip ${isRH ? "rh" : "lh"}`}>{explain.handLabel}</span>
            <span className="explain-pitch-text">{explain.pitch}</span>
            <span className="explain-duration">{explain.durationLabel}</span>
          </div>
        </div>
        <button className="explain-close" onClick={onClose} aria-label="关闭解释">
          <StudioIcon name="close" size={16} />
        </button>
      </header>

      <div className="explain-scroll">
        {card ? (
          <SymbolCardView
            card={card}
            showTitle={false}
            context={context}
            near={nearRefs}
            activeCardId={activeCardId ?? undefined}
            onSelectCard={selectCard}
            playingExample={playingExample}
            onPlayExample={onPlayExample}
          />
        ) : (
          <div className="symcard-body">
            {explain.symbolCards.length === 0 && <p>当前音符没有对应的符号卡。</p>}
          </div>
        )}

        {/* ---- Fingering reasoning layer (auto-fingering) ---- */}
        <section className="explain-finger-block" aria-label="指法推导">
          <h4 className="explain-finger-heading">指法推导</h4>
          <div className="explain-finger-row">
            <span className={`explain-hand-chip ${isRH ? "rh" : "lh"}`}>
              {isRH ? "右手" : "左手"}
            </span>
            {explain.finger !== null ? (
              <span className="explain-finger-badge">
                <b>{explain.finger}</b>
                <span>{FINGER_CN[explain.finger]}</span>
              </span>
            ) : (
              <span className="explain-finger-badge muted">延音延续 · 不标指法</span>
            )}
          </div>

          {explain.cueTitle && (
            <div className="explain-section" style={{ borderLeftColor: sevColor }}>
              <h4 style={{ color: sevColor }}>{explain.cueTitle}</h4>
              <p>{explain.cueDetail}</p>
            </div>
          )}

          {explain.symbolFacts.length > 0 && (
            <div className="explain-section">
              <h4>原谱标记</h4>
              <ul>
                {explain.symbolFacts.map((fact, i) => (
                  <li key={i}>{fact}</li>
                ))}
              </ul>
            </div>
          )}

          {(explain.reasoning.length > 0 || explain.handPosition) && (
            <div className="explain-section">
              {explain.reasoning.length > 0 && (
                <>
                  <h4>为什么用这个指法</h4>
                  <ul data-testid="explain-reasoning">
                    {explain.reasoning.map((line, i) => (
                      <li key={i}>{line}</li>
                    ))}
                  </ul>
                </>
              )}
              {explain.handPosition && (
                <>
                  {explain.reasoning.length === 0 && <h4>手位范围</h4>}
                  <p className="explain-position">{explain.handPosition}</p>
                </>
              )}
            </div>
          )}
        </section>

        <p className="symcard-source">符号介绍整理自 {SYMBOL_SOURCE}</p>
      </div>

      <div className="explain-foot">
        <span>再点「解释」退出 · 点击其他音符继续查看</span>
        {onOpenSymbolTable && (
          <button type="button" className="explain-foot-link" onClick={onOpenSymbolTable}>
            <StudioIcon name="info" size={13} />符号表
          </button>
        )}
      </div>
    </aside>
  );
}
