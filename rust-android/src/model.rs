// AI 参与制作（AI 辅助编写与修订），经维护者审核并负责。
//! Pure data model and built-in example generator for the Rust frontend.
//! The 48 basic exercises mirror the web app: 12 major keys × (scale | arpeggio)
//! × octaves (1 | 2) × hands (right | left | both).

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Hand {
    Left,
    Right,
}

impl Hand {
    pub fn label(self) -> &'static str {
        match self {
            Hand::Left => "左手",
            Hand::Right => "右手",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Scale,
    Arpeggio,
}

impl Kind {
    pub fn label(self) -> &'static str {
        match self {
            Kind::Scale => "音阶",
            Kind::Arpeggio => "琶音",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Hands {
    Right,
    Left,
    Both,
}

impl Hands {
    pub fn label(self) -> &'static str {
        match self {
            Hands::Right => "右手",
            Hands::Left => "左手",
            Hands::Both => "双手",
        }
    }

    pub fn includes(self, hand: Hand) -> bool {
        match self {
            Hands::Right => hand == Hand::Right,
            Hands::Left => hand == Hand::Left,
            Hands::Both => true,
        }
    }
}

/// One selectable exercise configuration.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ExampleConfig {
    pub key: usize,
    pub kind: Kind,
    pub octaves: u8,
    pub hands: Hands,
}

pub const KEY_NAMES: [&str; 12] = [
    "C", "降D", "D", "降E", "E", "F", "升F", "G", "降A", "A", "降B", "B",
];

/// Tonic letter index (C=0 … B=6) and accidental of each major key.
const KEY_TONICS: [(u8, i8); 12] = [
    (0, 0),  // C
    (1, -1), // Db
    (1, 0),  // D
    (2, -1), // Eb
    (2, 0),  // E
    (3, 0),  // F
    (3, 1),  // F#
    (4, 0),  // G
    (5, -1), // Ab
    (5, 0),  // A
    (6, -1), // Bb
    (6, 0),  // B
];

const MAJOR_STEPS: [i32; 7] = [0, 2, 4, 5, 7, 9, 11];
const NATURAL_PC: [i32; 7] = [0, 2, 4, 5, 7, 9, 11];

/// Right-hand fingering patterns for degrees 0..=6 of each major scale plus the
/// top tonic finger. Standard one-octave patterns; two octaves repeat the
/// 7-note pattern and finish on the top finger.
const RH_SCALE: [[u8; 8]; 12] = [
    [1, 2, 3, 1, 2, 3, 4, 5], // C
    [2, 3, 1, 2, 3, 4, 1, 2], // Db
    [1, 2, 3, 1, 2, 3, 4, 5], // D
    [3, 1, 2, 3, 4, 1, 2, 3], // Eb
    [1, 2, 3, 1, 2, 3, 4, 5], // E
    [1, 2, 3, 4, 1, 2, 3, 4], // F
    [2, 3, 4, 1, 2, 3, 4, 5], // F#
    [1, 2, 3, 1, 2, 3, 4, 5], // G
    [3, 4, 1, 2, 3, 1, 2, 3], // Ab
    [1, 2, 3, 1, 2, 3, 4, 5], // A
    [4, 1, 2, 3, 1, 2, 3, 4], // Bb
    [1, 2, 3, 1, 2, 3, 4, 5], // B
];

const LH_SCALE: [[u8; 8]; 12] = [
    [5, 4, 3, 2, 1, 3, 2, 1], // C
    [3, 2, 1, 4, 3, 2, 1, 3], // Db
    [5, 4, 3, 2, 1, 3, 2, 1], // D
    [3, 2, 1, 4, 3, 2, 1, 3], // Eb
    [5, 4, 3, 2, 1, 3, 2, 1], // E
    [5, 4, 3, 2, 1, 3, 2, 1], // F
    [4, 3, 2, 1, 3, 2, 1, 4], // F#
    [5, 4, 3, 2, 1, 3, 2, 1], // G
    [5, 4, 3, 2, 1, 4, 3, 2], // Ab
    [5, 4, 3, 2, 1, 3, 2, 1], // A
    [3, 2, 1, 4, 3, 2, 1, 3], // Bb
    [5, 4, 3, 2, 1, 3, 2, 1], // B
];

const RH_ARP: [u8; 7] = [1, 2, 3, 1, 2, 3, 5];
const LH_ARP: [u8; 7] = [5, 3, 2, 1, 3, 2, 1];

#[derive(Clone, Debug, PartialEq)]
pub struct StepNote {
    pub midi: u8,
    pub finger: u8,
    pub hand: Hand,
    /// Diatonic staff position: octave * 7 + letter (C4 = 28, E4 = 30).
    pub diatonic: i32,
    /// -1 flat, 0 natural, +1 sharp.
    pub accidental: i8,
}

#[derive(Clone, Debug)]
pub struct Step {
    pub beat: f32,
    pub measure: usize,
    pub notes: Vec<StepNote>,
}

#[derive(Clone, Debug)]
pub struct Score {
    pub key: usize,
    pub kind: Kind,
    pub octaves: u8,
    pub hands: Hands,
    pub steps: Vec<Step>,
    pub total_beats: f32,
    pub beats_per_measure: f32,
}

impl Score {
    pub fn title(&self) -> String {
        format!(
            "{} 大调 · {} · {} · {} 个八度",
            KEY_NAMES[self.key],
            self.kind.label(),
            self.hands.label(),
            self.octaves
        )
    }

    pub fn step_beats(&self, index: usize) -> f32 {
        self.steps
            .get(index)
            .map(|s| s.beat)
            .unwrap_or(self.total_beats)
    }

    /// All MIDI notes expected at the current step.
    pub fn expected_midis(&self, step: usize) -> Vec<u8> {
        self.steps
            .get(step)
            .map(|s| s.notes.iter().map(|n| n.midi).collect())
            .unwrap_or_default()
    }
}

struct RawNote {
    midi: u8,
    finger: u8,
    diatonic: i32,
    accidental: i8,
}

fn tonic_pc(key: usize) -> i32 {
    let (letter, acc) = KEY_TONICS[key];
    (NATURAL_PC[letter as usize] + acc as i32).rem_euclid(12)
}

/// Accidental (relative to the natural letter) of scale degree `deg` in a major key.
fn degree_accidental(key: usize, deg: usize) -> i8 {
    let (tonic_letter, _) = KEY_TONICS[key];
    let letter = (tonic_letter as usize + deg) % 7;
    let pc = (tonic_pc(key) + MAJOR_STEPS[deg % 7]).rem_euclid(12);
    let mut diff = pc - NATURAL_PC[letter];
    while diff > 6 {
        diff -= 12;
    }
    while diff < -6 {
        diff += 12;
    }
    diff as i8
}

/// MIDI pitch, diatonic position and accidental of scale degree `deg` starting
/// at `start_midi`.
fn degree_note(key: usize, deg: usize, start_midi: i32) -> (u8, i32, i8) {
    let (tonic_letter, _) = KEY_TONICS[key];
    let midi = start_midi + tonic_pc(key) + MAJOR_STEPS[deg % 7] + 12 * (deg / 7) as i32;
    // Keep the letter sequence strictly diatonic: (letter, octave) advances with deg.
    let abs_letter = tonic_letter as usize + deg;
    let letter = abs_letter % 7;
    let base_octave = start_midi / 12 - 1; // C4 = 60 -> octave 4
    // The starting letter may sit above the tonic letter within its octave.
    let octave = base_octave + ((tonic_letter as usize + deg) / 7) as i32;
    let diatonic = octave * 7 + letter as i32;
    (midi as u8, diatonic, degree_accidental(key, deg))
}

/// Build a left- or right-hand line for a scale or arpeggio.
fn build_hand_line(config: ExampleConfig, hand: Hand) -> Vec<RawNote> {
    let start = match hand {
        Hand::Right => 60 + if config.kind == Kind::Scale { 0 } else { 0 },
        Hand::Left => 48,
    };
    let octaves = config.octaves as usize;
    let mut notes = Vec::new();

    match config.kind {
        Kind::Scale => {
            let pattern = match hand {
                Hand::Right => RH_SCALE[config.key],
                Hand::Left => LH_SCALE[config.key],
            };
            let total = octaves * 7; // number of notes before the final tonic
            for deg in 0..=total {
                let (midi, diatonic, accidental) = degree_note(config.key, deg, start);
                let finger = if deg == total {
                    pattern[7]
                } else {
                    pattern[deg % 7]
                };
                notes.push(RawNote {
                    midi,
                    finger,
                    diatonic,
                    accidental,
                });
            }
        }
        Kind::Arpeggio => {
            let offsets = [0usize, 2, 4, 7];
            let pattern = match hand {
                Hand::Right => RH_ARP,
                Hand::Left => LH_ARP,
            };
            // 1 octave: root, third, fifth, octave (4 notes)
            // 2 octaves: root, third, fifth, octave, tenth, twelfth, second octave (7 notes)
            let degrees: Vec<usize> = if octaves == 1 {
                offsets.to_vec()
            } else {
                vec![0, 2, 4, 7, 9, 11, 14]
            };
            let mut last_midi = 0u8;
            for (i, deg) in degrees.iter().enumerate() {
                let (midi, diatonic, accidental) = degree_note(config.key, *deg, start);
                last_midi = midi;
                let finger = if i == degrees.len() - 1 {
                    if hand == Hand::Right { 5 } else { 1 }
                } else {
                    pattern[i.min(6)]
                };
                notes.push(RawNote {
                    midi,
                    finger,
                    diatonic,
                    accidental,
                });
            }
            let _ = last_midi;
        }
    }
    notes
}

/// Generate the score for one of the 48 built-in exercises.
pub fn build_example(config: ExampleConfig) -> Score {
    let beat_len = 1.0_f32; // quarter notes, 4 beats per measure
    let mut per_hand: Vec<(Hand, Vec<RawNote>)> = Vec::new();
    if config.hands.includes(Hand::Right) {
        per_hand.push((Hand::Right, build_hand_line(config, Hand::Right)));
    }
    if config.hands.includes(Hand::Left) {
        per_hand.push((Hand::Left, build_hand_line(config, Hand::Left)));
    }

    let step_count = per_hand
        .iter()
        .map(|(_, notes)| notes.len())
        .max()
        .unwrap_or(0);

    let mut steps = Vec::with_capacity(step_count);
    for i in 0..step_count {
        let beat = i as f32 * beat_len;
        let mut notes = Vec::new();
        for (hand, line) in &per_hand {
            if let Some(raw) = line.get(i) {
                notes.push(StepNote {
                    midi: raw.midi,
                    finger: raw.finger,
                    hand: *hand,
                    diatonic: raw.diatonic,
                    accidental: raw.accidental,
                });
            }
        }
        steps.push(Step {
            beat,
            measure: (beat / 4.0).floor() as usize + 1,
            notes,
        });
    }

    let total_beats = step_count as f32 * beat_len;
    Score {
        key: config.key,
        kind: config.kind,
        octaves: config.octaves,
        hands: config.hands,
        steps,
        total_beats,
        beats_per_measure: 4.0,
    }
}

/// Heuristic fingering for an arbitrary single-hand line (used when importing
/// simple MusicXML melodies). Returns one finger per note, 1..=5.
pub fn heuristic_fingering(midis: &[u8], hand: Hand) -> Vec<u8> {
    if midis.is_empty() {
        return Vec::new();
    }
    // Fingers ordered low → high for the hand: RH thumb=1 is lowest, LH pinky=5 lowest.
    let ascending: [u8; 5] = match hand {
        Hand::Right => [1, 2, 3, 4, 5],
        Hand::Left => [5, 4, 3, 2, 1],
    };
    let mut fingers = Vec::with_capacity(midis.len());
    let mut idx: usize = match hand {
        Hand::Right => 0,
        Hand::Left => 4,
    };
    let mut prev = midis[0];
    for (i, &m) in midis.iter().enumerate() {
        if i == 0 {
            fingers.push(ascending[idx]);
            continue;
        }
        let diff = m as i32 - prev as i32;
        let steps: i32 = if diff >= 4 {
            2
        } else if diff > 0 {
            1
        } else if diff <= -4 {
            -2
        } else if diff < 0 {
            -1
        } else {
            0
        };
        let mut next = idx as i32 + steps;
        if next > 4 {
            // Wrap to the first finger for an ascending run.
            next = 0;
        }
        if next < 0 {
            next = 4;
        }
        idx = next as usize;
        fingers.push(ascending[idx]);
        prev = m;
    }
    fingers
}

pub fn midi_to_freq(midi: u8) -> f32 {
    440.0 * 2.0_f32.powf((midi as f32 - 69.0) / 12.0)
}

/// Simple key-signature-aware note name for debug / tests.
pub fn key_signature_sharps(key: usize) -> i8 {
    // Positive = sharps, negative = flats.
    match key {
        0 => 0,
        7 => 1,
        2 => 2,
        9 => 3,
        4 => 4,
        11 => 5,
        6 => 6,
        1 => -5,
        8 => -4,
        3 => -3,
        10 => -2,
        5 => -1,
        _ => 0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg(key: usize, kind: Kind, octaves: u8, hands: Hands) -> ExampleConfig {
        ExampleConfig {
            key,
            kind,
            octaves,
            hands,
        }
    }

    #[test]
    fn c_major_scale_right_hand_one_octave() {
        let score = build_example(cfg(0, Kind::Scale, 1, Hands::Right));
        assert_eq!(score.steps.len(), 8);
        let midis: Vec<u8> = score
            .steps
            .iter()
            .map(|s| s.notes[0].midi)
            .collect();
        assert_eq!(midis, vec![60, 62, 64, 65, 67, 69, 71, 72]);
        let fingers: Vec<u8> = score
            .steps
            .iter()
            .map(|s| s.notes[0].finger)
            .collect();
        assert_eq!(fingers, vec![1, 2, 3, 1, 2, 3, 4, 5]);
        assert!(score.steps.iter().all(|s| s.notes[0].accidental == 0));
    }

    #[test]
    fn c_major_two_octave_left_hand_has_fifteen_notes() {
        let score = build_example(cfg(0, Kind::Scale, 2, Hands::Left));
        assert_eq!(score.steps.len(), 15);
        let fingers: Vec<u8> = score.steps.iter().map(|s| s.notes[0].finger).collect();
        assert_eq!(fingers, vec![5, 4, 3, 2, 1, 3, 2, 5, 4, 3, 2, 1, 3, 2, 1]);
        let last = &score.steps[14].notes[0];
        assert_eq!(last.midi, 72); // C5, two octaves above C3
        assert_eq!(last.hand, Hand::Left);
    }

    #[test]
    fn d_major_scale_uses_f_sharp_and_c_sharp() {
        let score = build_example(cfg(2, Kind::Scale, 1, Hands::Right));
        let midis: Vec<u8> = score.steps.iter().map(|s| s.notes[0].midi).collect();
        assert_eq!(midis, vec![62, 64, 66, 67, 69, 71, 73, 74]);
        let acc: Vec<i8> = score.steps.iter().map(|s| s.notes[0].accidental).collect();
        assert_eq!(acc, vec![0, 0, 1, 0, 0, 0, 1, 0]);
        // Diatonic positions: D4=29, E4=30, F#4=31, G4=32, A4=33, B4=34, C#5=35, D5=36
        let dia: Vec<i32> = score.steps.iter().map(|s| s.notes[0].diatonic).collect();
        assert_eq!(dia, vec![29, 30, 31, 32, 33, 34, 35, 36]);
    }

    #[test]
    fn flat_key_uses_flats_and_correct_spelling() {
        // Ab major: Ab Bb C Db Eb F G Ab
        let score = build_example(cfg(8, Kind::Scale, 1, Hands::Right));
        let midis: Vec<u8> = score.steps.iter().map(|s| s.notes[0].midi).collect();
        assert_eq!(midis, vec![68, 70, 72, 73, 75, 77, 79, 80]);
        let acc: Vec<i8> = score.steps.iter().map(|s| s.notes[0].accidental).collect();
        assert_eq!(acc, vec![-1, -1, 0, -1, -1, 0, 0, -1]);
        // Ab4 letter A (5), Bb4 letter B (6), C5 letter C (0) -> diatonic 35, not 32.
        let dia: Vec<i32> = score.steps.iter().map(|s| s.notes[0].diatonic).collect();
        assert_eq!(dia, vec![33, 34, 35, 36, 37, 38, 39, 40]);
    }

    #[test]
    fn both_hands_share_steps_and_merge_notes() {
        let score = build_example(cfg(0, Kind::Scale, 1, Hands::Both));
        assert_eq!(score.steps.len(), 8);
        for step in &score.steps {
            assert_eq!(step.notes.len(), 2);
            let right = step.notes.iter().find(|n| n.hand == Hand::Right).unwrap();
            let left = step.notes.iter().find(|n| n.hand == Hand::Left).unwrap();
            assert_eq!(right.midi as i32 - left.midi as i32, 12);
        }
        // Measures are 4 beats each: step 4 starts measure 2.
        assert_eq!(score.steps[4].measure, 2);
    }

    #[test]
    fn arpeggio_shapes() {
        let one = build_example(cfg(0, Kind::Arpeggio, 1, Hands::Right));
        assert_eq!(one.steps.len(), 4);
        let midis: Vec<u8> = one.steps.iter().map(|s| s.notes[0].midi).collect();
        assert_eq!(midis, vec![60, 64, 67, 72]);
        let two = build_example(cfg(0, Kind::Arpeggio, 2, Hands::Right));
        assert_eq!(two.steps.len(), 7);
        let midis2: Vec<u8> = two.steps.iter().map(|s| s.notes[0].midi).collect();
        assert_eq!(midis2, vec![60, 64, 67, 72, 76, 79, 84]);
    }

    #[test]
    fn all_example_variants_are_valid() {
        let mut count = 0;
        for key in 0..12 {
            for kind in [Kind::Scale, Kind::Arpeggio] {
                for octaves in [1u8, 2] {
                    for hands in [Hands::Right, Hands::Left, Hands::Both] {
                        let score = build_example(cfg(key, kind, octaves, hands));
                        count += 1;
                        assert!(!score.steps.is_empty());
                        for step in &score.steps {
                            assert!(!step.notes.is_empty());
                            for n in &step.notes {
                                assert!((1..=5).contains(&n.finger), "finger out of range");
                                assert!((21..=108).contains(&n.midi), "midi out of piano range: {}", n.midi);
                                assert!((-1..=1).contains(&n.accidental));
                                assert!(n.diatonic >= 0);
                            }
                        }
                    }
                }
            }
        }
        // 12 keys × 2 kinds × 2 octave ranges × 3 hand modes = 144 variants.
        assert_eq!(count, 144);
    }

    #[test]
    fn heuristic_fingering_stays_in_range() {
        let f = heuristic_fingering(&[60, 62, 64, 65, 67, 69, 71, 72], Hand::Right);
        assert_eq!(f.len(), 8);
        assert!(f.iter().all(|&x| (1..=5).contains(&x)));
        assert_eq!(f[0], 1);
    }

    #[test]
    fn frequency_reference() {
        assert!((midi_to_freq(69) - 440.0).abs() < 0.01);
        assert!((midi_to_freq(60) - 261.6256).abs() < 0.01);
    }
}
