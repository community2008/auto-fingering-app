import type { ReactNode } from "react";
import { exampleScores, type ExampleScore } from "../musicxml/exampleScores";
import type { LibraryOption } from "../../shared/scoreLibrary";
import type { LocalScoreMeta } from "../library/localScoreStore";
import { StudioIcon } from "./StudioIcon";
import type { Hand, PracticeMode } from "../domain/types";
import type { MidiConnectionState } from "../midi/webMidi";
import type { ExportFormat } from "../musicxml/scoreSession";
import type { SuspendedGuidedSessionSnapshot } from "../store/useGuidedSessionStore";
import { GuidedResumePill } from "./GuidedSessionHeader";
import { PracticeModeSelector, StudioSettingsButton } from "./StudioHeaderControls";

export interface FreeStudioHeaderProps {
  hasScore: boolean;
  sessionPhase: string;
  suspendedSnapshot: SuspendedGuidedSessionSnapshot | null;
  remainingMinutes: number;
  hasPersistenceStorage: boolean;
  library: LibraryOption[];
  localScores?: LocalScoreMeta[];
  effectivePracticeMode: PracticeMode;
  isSingleStaff: boolean;
  singleStaffHand: Hand;
  ignoreExistingFingerings: boolean;
  canUndo: boolean;
  canRedo: boolean;
  exportFormat: ExportFormat;
  renderedXml: string | null;
  midiState: MidiConnectionState;
  onResumeSuspendedSession: () => void;
  onEndSession: () => void;
  onEnterGuidedLaunch: () => void;
  onBrowse: () => void;
  onExample: (score: ExampleScore) => void;
  onOpenStudy: () => void;
  optionsId: string;
  children?: ReactNode;
  onOpenBackup: () => void;
  onLibrarySelect: (id: string, fileName?: string) => void;
  onLocalScoreSelect?: (id: string) => void;
  onOpenOnlineLibrary?: () => void;
  onChangePracticeMode: (mode: PracticeMode) => void;
  onSingleStaffHandToggle: (hand: Hand) => void;
  onIgnoreExistingToggle: (checked: boolean) => void;
  onUndo: () => void;
  onRedo: () => void;
  onChangeExportFormat: (format: ExportFormat) => void;
  onDownload: () => void;
  onOpenSettings: () => void;
  explainMode: boolean;
  onToggleExplain: () => void;
  onOpenSymbolTable?: () => void;
}

export function FreeStudioHeader({
  hasScore,
  sessionPhase,
  suspendedSnapshot,
  remainingMinutes,
  hasPersistenceStorage,
  library,
  localScores = [],
  effectivePracticeMode,
  isSingleStaff,
  singleStaffHand,
  ignoreExistingFingerings,
  canUndo,
  canRedo,
  exportFormat,
  renderedXml,
  midiState,
  onResumeSuspendedSession,
  onEndSession,
  onEnterGuidedLaunch,
  onBrowse,
  onExample,
  onOpenStudy,
  optionsId,
  children,
  onOpenBackup,
  onLibrarySelect,
  onLocalScoreSelect,
  onOpenOnlineLibrary,
  onChangePracticeMode,
  onSingleStaffHandToggle,
  onIgnoreExistingToggle,
  onUndo,
  onRedo,
  onChangeExportFormat,
  onDownload,
  onOpenSettings,
  explainMode,
  onToggleExplain,
  onOpenSymbolTable,
}: FreeStudioHeaderProps) {
  return (
    <header className="studio-header">
      <div className="studio-nav">
        <h1 className="studio-brand">
          <img width="36" height="36" src="/piano.svg" alt="" />
          <span>钢琴自动指法</span>
        </h1>

        <div className="file-tools">
          {hasScore && (
            <button className="nav-action" type="button" onClick={onBrowse} title="导入乐谱" aria-label="导入乐谱">
              <StudioIcon name="upload" /><span>导入</span>
            </button>
          )}
          {onOpenOnlineLibrary && (
            <button className="nav-action" type="button" onClick={onOpenOnlineLibrary} title="在线曲谱库" aria-label="在线曲谱库">
              <StudioIcon name="cloud" size={18} /><span>在线曲谱</span>
            </button>
          )}
          <label className="nav-action score-library">
            <StudioIcon name="folder" size={18} />
            <span>乐谱库</span>
            <StudioIcon name="down" size={14} />
            <select
              aria-label={library.length ? "已导入乐谱" : "乐谱库"}
              value=""
              onChange={event => {
                const value = event.target.value;
                const example = exampleScores.find(score => score.title === value);
                if (value.startsWith("local:")) {
                  onLocalScoreSelect?.(value.slice("local:".length));
                } else if (value === "study") {
                  onOpenStudy();
                } else if (example) {
                  onExample(example);
                } else if (value) {
                  const item = library.find(entry => entry.id === value);
                  if (item) onLibrarySelect(item.id, item.fileName);
                }
              }}
            >
              <option value="" disabled>乐谱库</option>
              <option value="study">基本功练习 · 音阶与琶音</option>
              {localScores.length > 0 && (
                <optgroup label="我的乐谱（本机保存）">
                  {localScores.map(item => <option key={item.id} value={`local:${item.id}`}>{item.title}</option>)}
                </optgroup>
              )}
              {library.length > 0 && (
                <optgroup label="已导入乐谱">
                  {library.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
                </optgroup>
              )}
              <optgroup label="示例乐谱">
                {exampleScores.map(score => (
                  <option key={score.title} value={score.title}>{score.title}</option>
                ))}
              </optgroup>
            </select>
          </label>
          {hasPersistenceStorage && (
            <button
              type="button"
              data-testid="practice-backup-open"
              className="nav-action"
              aria-label="练习备份"
              title="练习备份"
              onClick={onOpenBackup}
            >
              <StudioIcon name="backup" /><span>练习备份</span>
            </button>
          )}
        </div>

        <div
          key={hasScore ? "editing" : "import"}
          popover={hasScore ? undefined : "auto"}
          id={hasScore ? undefined : optionsId}
          role={hasScore ? undefined : "dialog"}
          aria-label={hasScore ? undefined : "导入与练习选项"}
          className={hasScore ? "edit-tools" : "import-options"}
          data-single-staff={isSingleStaff || undefined}
        >
          {!hasScore && (
            <div className="mb-4 flex items-center justify-between">
              <h2 className="text-base font-semibold">导入与练习选项</h2>
              <button type="button" popoverTarget={optionsId} popoverTargetAction="hide" aria-label="关闭导入选项" className="nav-action">
                <StudioIcon name="close" />
              </button>
            </div>
          )}
          <PracticeModeSelector
            mode={effectivePracticeMode}
            singleStaff={isSingleStaff}
            onChange={onChangePracticeMode}
          />
          {isSingleStaff && (
            <div className="hand-selector" role="group" aria-label="单谱表声部手别">
              {(["RH", "LH"] as const).map(hand => (
                <button key={hand} type="button" aria-pressed={singleStaffHand === hand} onClick={() => onSingleStaffHandToggle(hand)}>
                  {hand === "RH" ? "右手" : "左手"}
                </button>
              ))}
            </div>
          )}
          <label title="忽略原谱已有指法" className="ignore-fingering">
            <input
              type="checkbox"
              aria-label="忽略原谱已有指法"
              checked={ignoreExistingFingerings}
              onChange={e => onIgnoreExistingToggle(e.target.checked)}
            />
            <span>忽略原<span className={hasScore ? "hidden 2xl:inline" : ""}>谱已有</span>指法</span>
          </label>

          {hasScore && (
            <div className="flex">
              <button
                type="button"
                data-testid="undo-btn"
                disabled={!canUndo}
                onClick={onUndo}
                className="nav-action"
                aria-label="撤销"
                title="撤销"
              >
                <StudioIcon name="undo" />
              </button>
              <button
                type="button"
                data-testid="redo-btn"
                disabled={!canRedo}
                onClick={onRedo}
                className="nav-action"
                aria-label="重做"
                title="重做"
              >
                <StudioIcon name="redo" />
              </button>
            </div>
          )}
          <div className="export-tools" hidden={!hasScore}>
            <select
              aria-label="导出格式"
              value={exportFormat}
              onChange={e => onChangeExportFormat(e.target.value as ExportFormat)}
              disabled={!renderedXml}
            >
              <option value="musicxml">.musicxml</option>
              <option value="mxl">.mxl</option>
            </select>
            <button
              className="nav-action"
              type="button"
              disabled={!renderedXml}
              title={`导出 .${exportFormat}`}
              aria-label="导出"
              onClick={onDownload}
            >
              <StudioIcon name="download" /><span className="hidden xl:inline">导出</span>
            </button>
            <button
              className="nav-action explain-toggle"
              type="button"
              aria-pressed={explainMode}
              data-testid="explain-mode-toggle"
              title={explainMode ? "退出解释模式" : "解释模式：点击谱面符号查看说明"}
              aria-label="解释模式"
              onClick={onToggleExplain}
              style={
                explainMode
                  ? { background: "#eef2ff", color: "#4f46e5", boxShadow: "inset 0 0 0 1px #c7d2fe" }
                  : undefined
              }
            >
              <StudioIcon name="info" /><span className="explain-label">解释</span>
            </button>
            {onOpenSymbolTable && (
              <button
                className="nav-action symtable-toggle"
                type="button"
                data-testid="symbol-table-toggle"
                title="符号表：乐谱符号介绍"
                aria-label="符号表"
                onClick={onOpenSymbolTable}
              >
                <StudioIcon name="music" /><span className="symtable-label">符号表</span>
              </button>
            )}
          </div>
          {children}
        </div>

        {sessionPhase === "suspended" && suspendedSnapshot ? (
          <GuidedResumePill
            remainingMinutes={remainingMinutes}
            queueIndex={suspendedSnapshot.currentQueueIndex}
            queueLength={suspendedSnapshot.chunkQueue.length}
            onResume={onResumeSuspendedSession}
            onEndSession={onEndSession}
          />
        ) : hasScore ? (
          <div data-testid="guided-launch-strip" className="flex shrink-0 items-center">
            <span data-testid="free-studio-mode-label" className="sr-only">Free Studio</span>
            <button
              type="button"
              data-testid="enter-guided-session-btn"
              onClick={onEnterGuidedLaunch}
              className="guided-launch"
            >
              <StudioIcon name="music" size={15} />科学练琴
            </button>
          </div>
        ) : null}

        <StudioSettingsButton midiState={midiState} onClick={onOpenSettings} />
      </div>
    </header>
  );
}
