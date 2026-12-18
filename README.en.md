# MusicXML Piano Auto-Fingering

> Open MusicXML or MXL, work through a score one step at a time, and export the fingering you choose. Built-in scales and arpeggios cover all 12 major keys.

[中文](README.md) · **English**

[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)](https://react.dev/)
[![Vite](https://img.shields.io/badge/Vite-8-646CFF?logo=vite&logoColor=white)](https://vite.dev/)
[![Vitest](https://img.shields.io/badge/tested%20with-Vitest-6E9F18?logo=vitest&logoColor=white)](https://vitest.dev/)
[![CI](https://github.com/sunstrikes/auto-fingering/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/sunstrikes/auto-fingering/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

![Both hands playing a C major scale, with the upcoming thumb crossing shown in the practice strip](docs/screenshots/practice.png)

*Left-hand notes appear in purple and right-hand notes in teal. As you play E, the strip shows the right thumb passing under to F. See the [iPad view](docs/screenshots/practice-ipad.png) and [training and evaluation notes](docs/practice-and-fingering.md).*

## Features

- **Fingering and score repair**. The default sequence model runs locally in the browser with about 164 KiB of weights. It uses notes on both sides of a passage and known fingers. The solver accounts for reach, held keys and movement time. Pinning a note can inform the suggestions around it.
- **Technique studies and step practice**. Choose a scale or major triad arpeggio, one or two octaves, in any major key. Practice hands separately, audition one step, loop the current measure and retry a difficult measure after the pass.
- **Dual-hand 88-key & risk visualization** — inline fingering bubbles on the score, `Hand Position` bands, `Transition Cue`s (thumb-under, cross-over, position shift, wide stretch), a per-measure risk gutter on the left margin, horizontal-scroll / paginated layouts, zoom and `<` `>` warning navigation. A shared 88-key keyboard distinguishes the hands by colour and renders continuous SVG `Hand Posture` skeletons.
- **Symbolic chunking & retrieval cues** — a dedicated `chunking.worker` runs symbolic phrase chunking, `Passage Cluster` repetition detection and motor-overlay analysis; supports manual barline Split/Merge overrides and `Performance Cue` editing.
- **Interactive overrides** — while stopped, click any note to pin an anchor and locally re-solve only the affected phrase in the worker. Supports `phrase` / `pinOnly` anchor semantics, undo/redo and a `Before → After` diff.
- **Free Studio practice**:
  - continuous `0.25x–1.5x` speed scaling with proportional BPM remapping, an independent metronome and a one-measure `Count-In`;
  - Web MIDI digital-piano input with hot-plug, port selection, selectable piano timbres and local-sound toggle, plus virtual 88-key / QWERTY input when no piano is connected;
  - `Waiting Mode` advances one practice step at a time and accepts rolled chords (accumulated `NoteOn` hits), guards against repeated same-pitch notes, flags wrong notes in red, can skip grace notes, and supports strictness toggles;
  - `Practice Mode`: both hands / right hand only (left-hand accompaniment) / left hand only (right-hand accompaniment);
  - whole-measure `A-B Loop`, optionally with a one-measure gap between repetitions.
- **Guided Session (science-based practice)**:
  - single-piece time-boxed scheduling (`15 / 25 / 40 min`), `MacroSection` filtering, blind probe, cold-start drill and full-piece quick triage;
  - interleaved `Motor-FSRS` & `MotorScheduler` queueing, Stage 0 step-by-step waiting (graduates after 1 pass at ≥90% or a 2-minute cap), speed ladders and `Bridge Window` transitions;
  - zero-reflow OSMD SVG Fading Scaffolding (`L0–L3`, L3 silent beat and `B0` 1.5s fingering peek), configurable Eye-Hand Span (`EHS`) overlay, `Micro-Rest` / `Early Macro-Rest` veils and `Audiation Priming`;
  - hands-on-keys command routing via `A0` / `A0+A#0` / `B0` / `C8` (plus optional `CC64` sustain pedal).
- **5-dimension Acoustic Profile & External-Focus Coach** — `Bounded Window Attribution` computes 5 hardware-invariant acoustic capsules (timing evenness, voicing, articulation, pedal clarity, hand sync) and trouble-measure hotspots after continuous bouts; `External-Focus Coach` provides offline templates plus optional BYOK / PKCE LLM coaching (sending structured summaries only, never raw MIDI timestamps).
- **Lossless import/export & local persistence** — `.musicxml`, `.xml` and `.mxl` export preserving original layout, `<direction>`, `<lyric>` and existing `<fingering>` tags; IndexedDB caching for scores, anchor drafts and practice events with cross-device JSON union backup/merge.
- **MuseScore import CLI** — `npm run musescore:import` (`bin/musescore-import.mjs`) converts MuseScore 4 SVG pages + MIDI into `.musicxml` / `.mxl`.
- **Data handling**. Fingering inference runs in a local Web Worker. When you upload or drop a score, the app also tries to send the original file to the same site's `/api/scores` library. The included dev and preview servers save it in `uploaded-scores/` where other users of the server can open it. Built-in exercises and examples skip that upload.

![Guided Session Stage 0 interface](docs/screenshots/guided.png)

*Guided Session Stage 0 view: active chunk focus framing, dimmed non-active measures, `A0+` command-key badge, and 88-key hand posture guidance.*

## Quick start

Requirements: **Node.js `>=22.12.0`** (required by Vite 8 and Vitest 5) and npm.

```bash
git clone git@github.com:sunstrikes/auto-fingering.git
cd auto-fingering
npm install
npm run dev
```

Open the [local studio](https://localhost:5173) with its self-signed HTTPS certificate for Web MIDI. Start with a built-in study or try a [sample score](test-corpus/).

Production build and preview:

```bash
npm run build
npm run preview
```

## Workflow

1. **Choose a score**. Open Technique Studies from the welcome screen or score library. Try a two-octave C major scale with just the right hand. You can also upload `.musicxml`, `.xml` or `.mxl`.
2. **Choose a hand profile and solver**. Settings offers S, M and L. Start with the sequence model. Drag the strength slider and release it to recompute, or switch to the lightweight TCN, Lumikey or Classic.
3. **Inspect, chunk & refine** in paginated or horizontal-scroll layout; jump between warnings with `<` `>`; open the Chunk/Cue editor to adjust barline splits or performance cues; click a note while stopped to pin a finger and re-solve locally.
4. **Practice**. Step through with `←` and `→`, audition the current step or loop the current measure. Select Waiting Mode and press Play to advance as you play. Key monitoring in Waiting Mode is optional. Enter Focus view to expand the score. Hide the finger numbers to test your recall. Press `Esc` to exit.
   - On desktop, toggle the computer-key labels. The white keys use `Z–M` and `Q–I`. Use `[` and `]` to transpose by octaves. Click the zoom percentage to restore automatic sizing.
   - On iPad, enlarge the keys, pan horizontally and play chords with several fingers. Try one hand at a time for wide passages.
5. **Back up & export** via **Practice Backup** (JSON export/merge) or download as `.musicxml` / `.mxl` with standard `<fingering>` tags written back losslessly.

## Architecture

```mermaid
flowchart LR
  A[".musicxml / .mxl"] --> B["Main thread<br/>Score Document"]
  B --> C["fingering.worker<br/>Local BiLSTM + CRF + constrained search"]
  B --> I["chunking.worker<br/>Symbolic chunks + clusters"]
  C --> D["Hand Position / Transition Cue<br/>risks & change hints"]
  D --> E["OSMD rendering<br/>+ 88-key visualization"]
  I --> E
  E --> F["Anchor / chunk editing<br/>local re-solve"]
  F --> C
  E --> J["Free Studio / Guided Session<br/>MIDI attribution + Acoustic Profile"]
  J --> K["IndexedDB persistence<br/>+ JSON union backup"]
  E --> G["Lossless fingering write-back"]
  G --> H[".musicxml / .mxl"]
```

| Layer | Choice |
| --- | --- |
| UI | React 19 + TypeScript (strict) + Tailwind CSS 4 |
| Build | Vite 8 (Rolldown) + Web Workers (`fingering.worker` / `chunking.worker`) |
| Score rendering | [OpenSheetMusicDisplay](https://opensheetmusicdisplay.org/) + zero-reflow SVG scaffolding / EHS overlays |
| State & history | Zustand (`useStudioStore` / `useGuidedSessionStore`, undo/redo) |
| Persistence | IndexedDB (`indexedDbStorage`) + cross-device JSON union replay merge (`backupMerge`) |
| Container I/O | JSZip (with the `STORE` mimetype rule for `.mxl`) |
| Audio | Web Audio API + [smplr](https://github.com/danigb/smplr) samples, with a built-in harmonic synth fallback |
| Input | Web MIDI API (hot-plug, port selection) + virtual 88-key / QWERTY fallback + piano command-key router |
| Tests | Vitest, jsdom, Chromium and WebKit practice checks |

## Project structure

```text
bin/
└── musescore-import.mjs # MuseScore 4 import CLI entrypoint
src/
├── domain/              # Domain model and pure data contracts (NoteEvent / OnsetSlice / PracticeStep ...)
├── musicxml/            # Parsing, lossless write-back, repair write-back, .mxl container I/O
├── solver/              # Dynamic programming, A*, beam search, repeated patterns, movement costs, local edits and repair
├── prior/               # Local sequence model, TCN, Lumikey, weight loading and validation
├── chunking/            # Symbolic chunk static analyzer, motor overlay, manual split/merge overrides
├── guided/              # Guided Session engine (Motor-FSRS, scheduler, acoustic profile, EHS, fading scaffolding, command keys)
├── coach/               # Closed-world External-Focus Coach (local templates, structured payload, verifier & BYOK adapters)
├── workers/             # fingering.worker & chunking.worker entrypoints and typed RPC
├── audio/               # Piano engine, metronome, playback / clock-anchor / waiting / A-B loop scheduler
├── midi/                # Web MIDI hot-plug, port selection, virtual input, ring buffer & session capture
├── persistence/         # IndexedDB storage, draft remapping, multi-device JSON union backup merge
├── store/               # Zustand stores (Studio / Guided Session), undo/redo, diffing
├── hooks/               # Persistence, score lifecycle, chunking, Guided Session & coach hooks
├── components/          # ScoreViewer / UnifiedPiano88 / GuidedSessionLaunchCard / PracticeSettingsModal ...
├── practice/            # Waiting-mode state machine, practice-step projection and analytics
└── musescore/           # MuseScore 4 SVG/MIDI parsing, alignment and MusicXML 4.0 builder
scripts/                 # Browser regression checks and fingering/ training and evaluation scripts
tests/                   # Vitest suites and test-corpus regression gates
docs/                    # ADRs, design plans, screenshots and deployment notes
test-corpus/             # Regression samples 01–05 (including “Wuchang”) and ms4-fixtures
```

## Scripts

| Command | Description |
| --- | --- |
| `npm run dev` | Start the Vite dev server (default <https://localhost:5173>) |
| `npm run build` | Production build into `dist/` |
| `npm run preview` | Preview the production build (default <https://localhost:4173>) |
| `npm run typecheck` | `tsc --noEmit` type check |
| `npm run dataset:fingering` | [Rebuild the dataset](docs/fingering/training-data.md#重建训练集) with Python 3.11+ and [python-ly](scripts/fingering/requirements-data.txt). Append `-- --offline` for cached sources or `-- --verify` to check the exports |
| `npm run benchmark:fingering` | Time local prediction, repeated solves and edits on the included Wuchang score |
| `npm test` | Run all Vitest suites |
| `npm run musescore:import` | Run the MuseScore 4 to MusicXML CLI (`bin/musescore-import.mjs`) |
| `npx vitest run --coverage` | Generate the coverage report (`coverage/`) |

## Tests and regression gates

The regression corpus lives in [`test-corpus/`](test-corpus/) and enforces the acceptance rules from [SPEC.md](SPEC.md) §7:

- hard constraints: existing anchors honored (when physically possible), no fingering on tie continuations, no illegal same-hand duplicate fingers;
- The 73-measure “Wuchang” score has 1,290 note events, including 1,224 attacks that need fingering. The classic solver has a 200 ms full-score budget. Classic, the loaded sequence model and the loaded TCN have a 20 ms local edit budget.
- export compatibility: written-back `.musicxml` / `.mxl` files load in OSMD and other standard MusicXML readers, preserving `<lyric>`, `<direction>`, `<slur>` and original fingering nodes;
- practice & guided behavior: metronome/count-in, proportional tempo scaling, Web MIDI parsing, waiting-mode state machine, A-B looping, symbolic chunking, Motor-FSRS, acoustic profiling, EHS overlay and fading scaffolding all have dedicated suites.
- Run `npm test` locally to measure the original timing budgets. V8 coverage collection affects timings. Run `PERF_BUDGET_SCALE=3 npm test -- --coverage` separately to reproduce the default CI multiplier.

Run browser checks against the dev or preview server. Set `CHROME_PATH` for a custom Chrome binary and `STUDIO_URL` for a custom server URL.

- `node scripts/check-practice-browser.mjs` checks chord input, technique studies, zoom, repeated pitches and model switching. With Playwright WebKit installed, also run `BROWSER=webkit node scripts/check-practice-browser.mjs`.

- **M1 check** (against `npm run dev`, default `https://localhost:5173/`): `node scripts/check-m1-browser.mjs` — verifies Waiting Mode with simulated MIDI, cached `.mxl` reload, repair undo/redo, and both backup modes.
- **M2–M5 Guided Session check** (recommended against `npm run build && npm run preview`, default `https://localhost:4173/`): `node scripts/check-m2-m5-browser.mjs` — verifies symbolic chunking, split/merge persistence, launch card, `A0+A#0` pause/resume, L2/L3 zero-reflow scaffolding, `B0` peek, Micro-Rest, 5-dim Acoustic Profile, BYOK Coach (zero secret/timestamp leak) and EHS overlay.
- **Multi-viewport layout check** (against `npm run dev`, default `https://localhost:5173/`): `node scripts/check-score-layout-browser.mjs` — verifies horizontal-scroll and paginated layouts, chunk editor modal and non-overlap invariants across desktop (`2560×1320`, `1920×950`, `1440×900`) and iPad viewports.

## Deployment

Serve `dist/` from a static host. Built-in weights load on demand. Use `VITE_BUNDLE_PRIOR=0 npm run build` to omit them from the build. Plain static hosting does not provide the score library endpoint, though the app still attempts the same-origin request when uploading.

- `ci.yml` runs typecheck, tests and the production build on Node 22/24.
- `deploy-edgeone.yml` publishes `dist/` to EdgeOne Pages on tags or manual dispatch; configure the `EDGEONE_PAGES_API_TOKEN` secret and, optionally, the `EDGEONE_PROJECT_NAME` repository variable.
- Step-by-step EdgeOne Pages instructions, anonymous previews and project claiming are in [docs/deployment-edgeone.md](docs/deployment-edgeone.md).

## Documentation

| Document | Content |
| --- | --- |
| [SPEC.md](SPEC.md) | Product scope, data contracts, algorithms and acceptance gates |
| [GLOSSARY.md](GLOSSARY.md) | Domain glossary (Chinese/English) |
| [ADR-0001](docs/adr/0001-dual-hand-88key-timeline-studio.md) | Dual-hand 88-key timeline studio |
| [ADR-0002](docs/adr/0002-interactive-practice-midi-waiting-loop.md) | Interactive practice (metronome / MIDI / waiting mode / A-B loop) |
| [Fingering and practice](docs/practice-and-fingering.md) | Local model, data provenance, benchmarks and reproduction steps |
| [Historical proposal](docs/chord-and-scale-fingering-plan.md) | Early chord and scale work |
| [docs/octave-span-and-score-repair-plan.md](docs/octave-span-and-score-repair-plan.md) | Octave span and score repair plan |
| [docs/musescore-import-phase0.md](docs/musescore-import-phase0.md) | MuseScore 4 import notes |
| [test-corpus/README.md](test-corpus/README.md) | Regression samples and expected results |

## Browser support and limitations

- Layouts target desktop and roughly 10.1-inch iPads in both orientations. Web MIDI requires support and permission from the browser. The on-screen piano and computer keyboard remain available without it.
- Targets two-hand piano scores over A0–C8 (88 keys). Three-or-more-staff scores, four-hand piano and non-piano instruments are out of scope.
- Piano samples are lazily loaded on first playback; if the network is unavailable the engine falls back to Web Audio synthesis. Fingering is unaffected.
- Fingering suggestions come from a cost model and are meant as practice references; use `S`/`M`/`L` in Settings and note anchors to match your own hands.

## License and Third-Party Notices

Licensed under the [Apache License 2.0](LICENSE). Copyright 2026 sunstrikes — see [NOTICE](NOTICE).

The [default sequence model](docs/practice-and-fingering.md) uses 34,911 printed finger labels from selected Mutopia, RANOTE and PDMX scores after overlap removal. See [training data and comparisons](docs/fingering/training-data.md). The optional [Lumikey model](https://github.com/lumikey/piano-fingering-model) uses separate training data. See [NOTICE](NOTICE) for credits, the PIG dataset and the build flag.
