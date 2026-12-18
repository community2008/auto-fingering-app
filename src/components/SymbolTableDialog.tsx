import { useEffect, useRef, useState } from "react";
import {
  SYMBOL_CARDS,
  SYMBOL_CATEGORIES,
  getSymbolCard,
} from "../content/symbolCards";
import { HELP_SECTIONS } from "../content/helpSections";
import { SymbolCardView } from "./SymbolCardView";
import { StudioIcon } from "./StudioIcon";

export interface SymbolTableDialogProps {
  onClose: () => void;
  onPlayExample?: (key: string, music: string) => void;
  playingExample?: string | null;
}

type SymbolTab = "symbols" | "help";

/**
 * 离线乐理库：全部乐谱符号卡片（符号表）与本应用使用帮助。
 * 点击符号会打开完整卡片，相关符号标签可以在卡片之间切换。
 */
export function SymbolTableDialog({ onClose, onPlayExample, playingExample }: SymbolTableDialogProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [tab, setTab] = useState<SymbolTab>("symbols");
  const [cardId, setCardId] = useState<string | null>(null);

  useEffect(() => {
    const el = dialog.current!;
    if (el.showModal) el.showModal();
    else el.open = true;
  }, []);

  const card = cardId ? getSymbolCard(cardId) : null;
  const cardCategory = card ? SYMBOL_CATEGORIES.find((c) => c.id === card.category) : null;

  return (
    <dialog
      ref={dialog}
      className="symtable-dialog"
      data-testid="symbol-table-dialog"
      aria-labelledby="symtable-heading"
      onCancel={onClose}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <header className="symtable-head">
        <div>
          <span className="symtable-eyebrow">乐谱符号介绍 · 离线内置</span>
          <h2 id="symtable-heading">{tab === "symbols" ? "符号表" : "使用帮助"}</h2>
        </div>
        <button type="button" className="explain-close" onClick={onClose} aria-label="关闭">
          <StudioIcon name="close" size={16} />
        </button>
      </header>

      <nav className="symtable-tabs" aria-label="内容分类">
        <button
          type="button"
          aria-pressed={tab === "symbols"}
          onClick={() => {
            setTab("symbols");
            setCardId(null);
          }}
        >
          符号表 <small>{SYMBOL_CARDS.length}</small>
        </button>
        <button type="button" aria-pressed={tab === "help"} onClick={() => setTab("help")}>
          使用帮助 <small>{HELP_SECTIONS.length}</small>
        </button>
      </nav>

      {tab === "symbols" && card ? (
        <div className="symtable-scroll symtable-detail">
          <div className="symtable-detail-bar">
            <button type="button" className="symtable-back" onClick={() => setCardId(null)}>
              <StudioIcon name="left" size={14} /> 返回符号表
            </button>
            {cardCategory && <span className="symtable-detail-cat">{cardCategory.name}</span>}
          </div>
          <SymbolCardView
            card={card}
            onSelectCard={setCardId}
            playingExample={playingExample}
            onPlayExample={onPlayExample}
          />
          <p className="symcard-source">本内容随应用离线内置</p>
        </div>
      ) : tab === "symbols" ? (
        <div className="symtable-scroll">
          {SYMBOL_CATEGORIES.map((category) => {
            const cards = SYMBOL_CARDS.filter((c) => c.category === category.id);
            if (cards.length === 0) return null;
            return (
              <section key={category.id} className="symtable-section">
                <h3 className="symtable-cat">{category.name}</h3>
                <div className="symtable-grid">
                  {cards.map((c) => (
                    <button
                      key={c.id}
                      type="button"
                      className="symtable-item"
                      data-symbol-id={c.id}
                      onClick={() => setCardId(c.id)}
                    >
                      <div className="symtable-name">
                        {c.glyph && <span className="symtable-glyph">{c.glyph}</span>}
                        <b>{c.name}</b>
                        <small>{c.en}</small>
                      </div>
                      <div className="symtable-sum">{c.summary}</div>
                    </button>
                  ))}
                </div>
              </section>
            );
          })}
          <p className="help-foot-note">
            符号卡片已随应用离线内置，内容与应用内的解释模式、符号表和对比试听一致；点击任意符号查看完整说明。
          </p>
        </div>
      ) : (
        <div className="symtable-scroll help-body" role="region" aria-label="使用帮助正文">
          {HELP_SECTIONS.map((section) => (
            <section key={section.title} className="help-section">
              <h3>{section.title}</h3>
              {section.paragraphs.map((p, i) => (
                <p key={i}>{p}</p>
              ))}
            </section>
          ))}
          <p className="help-foot-note">
            提示：顶部工具栏的「解释」按钮即为「解释模式」入口，打开后点击谱面音符可查看符号介绍与指法推导。
          </p>
        </div>
      )}
    </dialog>
  );
}
