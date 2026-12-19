---
status: accepted
---

# Share key contact timing across fingering, warnings and hand posture

The solver can choose an early release while the warning pass still assumes a held finger and the keyboard shows pedal sustain. For each solved passage we will derive one set of **Key Contacts** from the chosen fingerings, tie chains and actual release decisions, shared by diagnostics and **Hand Posture** in full and local solves. This preserves the read-only preview in [ADR 0001](0001-dual-hand-88key-timeline-studio.md) and keeps score time independent of practice speed as in [ADR 0002](0002-interactive-practice-midi-waiting-loop.md).

## Consequences

- Prefer preserving written durations within feasible, anchor-compatible paths. Explain any necessary **Early Release** at its actual time. Leave the score and exported durations intact.
- Only show **Pedal Sustain** in the score preview when the score supplies matching pedal evidence. Live MIDI pedal input remains separate.
- For wide rolled chords, illustrate ordered contacts when the order is known. Otherwise show the target keys alone. A minimum animation duration must never extend a contact.
- Independent inference inside the renderer would keep the solver interface smaller, but could reintroduce contradictory advice after a manual edit. Changes to the selected path must also invalidate the affected contacts and warnings.
