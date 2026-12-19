import type { PracticeMode } from "../domain/types";
import type { MidiConnectionState } from "../midi/webMidi";
import { formatMidiStatusLabel } from "./PracticeSettingsModal";
import { StudioIcon } from "./StudioIcon";

export function PracticeModeSelector({ mode, singleStaff, onChange }: {
  mode: PracticeMode;
  singleStaff: boolean;
  onChange: (mode: PracticeMode) => void;
}) {
  return (
    <div data-testid="practice-mode-selector" className="hand-selector" role="group" aria-label="练习模式">
      {([
        ["both", "双手"],
        ["rh-only", "仅右手"],
        ["lh-only", "仅左手"],
      ] as const).map(([value, label]) => (
        <button
          key={value}
          type="button"
          data-testid={`practice-mode-${value}`}
          aria-pressed={mode === value}
          disabled={singleStaff && mode !== value}
          onClick={() => onChange(value)}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

export function StudioSettingsButton({ midiState, onClick }: {
  midiState: MidiConnectionState;
  onClick: () => void;
}) {
  const midiLabel = formatMidiStatusLabel(midiState);
  const label = `${midiLabel} · 设置`;
  return (
    <button
      type="button"
      data-testid="header-midi-status-btn"
      title={label}
      aria-label={label}
      onClick={onClick}
      className="nav-action studio-settings"
    >
      <span className="midi-status" data-status={midiState.status}>
        <span aria-hidden="true" className="midi-dot" />
        <span className="midi-label">{midiLabel}</span>
      </span>
      <StudioIcon name="settings" size={19} />
      <span className="settings-label">设置</span>
    </button>
  );
}
