import { getSymbolCard, type CishoonSymbolCard } from "../content/cishoonSymbols";
import type { SymbolCardRef } from "../explain/symbolCards";
import { StudioIcon } from "./StudioIcon";

export interface SymbolCardViewProps {
  card: CishoonSymbolCard;
  /** "在这首曲子里" lines for the current score (empty when browsing standalone). */
  context?: string[];
  /** Cards reachable from the tapped spot ("点到的附近还有"). */
  near?: SymbolCardRef[];
  /** Id of the currently displayed card (for chip highlight). */
  activeCardId?: string;
  onSelectCard?: (cardId: string) => void;
  /** Key of the example currently playing, `${card.id}#${index}`. */
  playingExample?: string | null;
  onPlayExample?: (key: string, music: string) => void;
  /** Hide the card title when the host panel already renders one. */
  showTitle?: boolean;
}

/**
 * Warm "symbol card" reproduced from cishoon's explain panel: title,
 * nearby-symbol chips, in-this-piece context, intro paragraphs,
 * listen-and-compare examples and related symbols.
 */
export function SymbolCardView({
  card,
  context,
  near,
  activeCardId,
  onSelectCard,
  playingExample,
  onPlayExample,
  showTitle = true,
}: SymbolCardViewProps) {
  const nearRefs = (near ?? []).filter((ref, index, arr) => arr.findIndex((r) => r.cardId === ref.cardId) === index);
  const related = (card.seeAlso ?? [])
    .map((id) => getSymbolCard(id))
    .filter((c): c is CishoonSymbolCard => c !== null);

  return (
    <div className="symcard" data-testid="symbol-card" data-card-id={card.id}>
      {showTitle && (
        <h3 className="symcard-title">
          {card.name} <span className="symcard-title-en">（{card.en}）</span>
        </h3>
      )}

      {nearRefs.length > 1 && (
        <div className="symcard-near">
          <span className="symcard-near-label">点到的附近还有：</span>
          {nearRefs.map((ref) => {
            const refCard = getSymbolCard(ref.cardId);
            if (!refCard) return null;
            const isActive = ref.cardId === (activeCardId ?? card.id);
            return (
              <button
                key={ref.cardId}
                type="button"
                className={`sym-chip${isActive ? " on" : ""}`}
                aria-pressed={isActive}
                onClick={() => onSelectCard?.(ref.cardId)}
              >
                {refCard.name}
              </button>
            );
          })}
        </div>
      )}

      {context && context.length > 0 && (
        <div className="symcard-context">
          <div className="symcard-context-title">在这首曲子里</div>
          {context.map((line, index) => (
            <p key={index}>{line}</p>
          ))}
        </div>
      )}

      {card.body.length > 0 && (
        <div className="symcard-body">
          {card.body.map((paragraph, index) => (
            <p key={index}>{paragraph}</p>
          ))}
        </div>
      )}

      {card.compare && card.compare.length > 0 && (
        <div className="symcard-compare">
          <div className="symcard-sub">对比听一听</div>
          <div className="symcard-examples">
            {card.compare.map((example, index) => {
              const key = `${card.id}#${index}`;
              const playing = playingExample === key;
              return (
                <div key={index} className={`sym-example${playing ? " playing" : ""}`}>
                  <button
                    type="button"
                    className="sym-play"
                    aria-label={`试听：${example.label}`}
                    aria-pressed={playing}
                    disabled={!onPlayExample}
                    onClick={() => onPlayExample?.(key, example.music)}
                  >
                    <StudioIcon name={playing ? "pause" : "play"} size={14} />
                  </button>
                  <div className="sym-example-main">
                    <div className="sym-example-label">{example.label}</div>
                    <div className="sym-example-caption">{example.caption}</div>
                  </div>
                </div>
              );
            })}
          </div>
          {card.listen && <p className="symcard-listen">{card.listen}</p>}
        </div>
      )}

      {related.length > 0 && onSelectCard && (
        <div className="symcard-see">
          <span className="symcard-near-label">相关：</span>
          {related.map((refCard) => (
            <button
              key={refCard.id}
              type="button"
              className="sym-chip"
              onClick={() => onSelectCard(refCard.id)}
            >
              {refCard.name}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
