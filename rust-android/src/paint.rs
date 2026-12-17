// AI 参与制作（AI 辅助编写与修订），经维护者审核并负责。
//! Custom painters for the sheet-music panel and the on-screen piano keyboard.

use eframe::egui::{self, Align2, Color32, FontId, Painter, Pos2, Rect, Stroke, StrokeKind, pos2, vec2};
use std::collections::HashMap;

use crate::model::{Hand, Score, Step};

pub const INK: Color32 = Color32::from_rgb(0x3B, 0x32, 0x28);
pub const MUTED: Color32 = Color32::from_rgb(0x8A, 0x7B, 0x69);
pub const BORDER: Color32 = Color32::from_rgb(0xE0, 0xD4, 0xC0);
pub const STAFF_LINE: Color32 = Color32::from_rgb(0xB6, 0xA7, 0x92);
pub const TEAL: Color32 = Color32::from_rgb(0x0E, 0x8C, 0x86);
pub const TEAL_SOFT: Color32 = Color32::from_rgb(0xD6, 0xEE, 0xEA);
pub const PURPLE: Color32 = Color32::from_rgb(0x6C, 0x5C, 0xE7);
pub const PURPLE_SOFT: Color32 = Color32::from_rgb(0xE6, 0xE2, 0xFB);
pub const GOLD: Color32 = Color32::from_rgb(0xC8, 0x96, 0x3C);
pub const GOLD_SOFT: Color32 = Color32::from_rgb(0xF6, 0xE6, 0xC4);
pub const RED: Color32 = Color32::from_rgb(0xC0, 0x39, 0x2B);
pub const RED_SOFT: Color32 = Color32::from_rgb(0xF8, 0xDD, 0xD8);
pub const WHITE_KEY: Color32 = Color32::from_rgb(0xFF, 0xFD, 0xF8);
pub const BLACK_KEY: Color32 = Color32::from_rgb(0x35, 0x30, 0x2A);

pub fn hand_color(hand: Hand) -> Color32 {
    match hand {
        Hand::Right => TEAL,
        Hand::Left => PURPLE,
    }
}

pub fn hand_soft(hand: Hand) -> Color32 {
    match hand {
        Hand::Right => TEAL_SOFT,
        Hand::Left => PURPLE_SOFT,
    }
}

pub fn note_name(midi: u8) -> String {
    const NAMES: [&str; 12] = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
    format!("{}{}", NAMES[(midi % 12) as usize], midi as i32 / 12 - 1)
}

pub fn is_black_key(midi: u8) -> bool {
    matches!(midi % 12, 1 | 3 | 6 | 8 | 10)
}

/// Rainbow-free warm palette for a 88-key (A0=21 .. C8=108) window.
pub const KEYBOARD_WHITE_COUNT: usize = 52;

pub struct PianoLayout {
    pub rect: Rect,
    pub start_midi: u8,
    pub end_midi: u8,
    pub white_w: f32,
    pub whites: Vec<(u8, Rect)>,
    pub blacks: Vec<(u8, Rect)>,
}

impl PianoLayout {
    /// Build a layout from `start_midi` (should be a C) through `end_midi` inclusive.
    pub fn new(rect: Rect, start_midi: u8, end_midi: u8) -> Self {
        let mut white_midis: Vec<u8> = Vec::new();
        for midi in start_midi..=end_midi {
            if !is_black_key(midi) {
                white_midis.push(midi);
            }
        }
        let n = white_midis.len().max(1) as f32;
        let white_w = rect.width() / n;
        let mut whites = Vec::with_capacity(white_midis.len());
        for (i, &midi) in white_midis.iter().enumerate() {
            let left = rect.left() + i as f32 * white_w;
            whites.push((midi, Rect::from_min_max(pos2(left, rect.top()), pos2(left + white_w, rect.bottom()))));
        }
        let mut blacks = Vec::new();
        let black_h = rect.height() * 0.62;
        let black_w = white_w * 0.62;
        for pair in white_midis.windows(2) {
            let (m1, m2) = (pair[0], pair[1]);
            // A black key sits between two adjacent white keys a whole tone apart.
            if m2 == m1 + 2 && is_black_key(m1 + 1) {
                let i = whites.iter().position(|(m, _)| *m == m1).unwrap_or(0);
                let boundary_x = rect.left() + (i + 1) as f32 * white_w;
                let left = boundary_x - black_w / 2.0;
                blacks.push((
                    m1 + 1,
                    Rect::from_min_max(pos2(left, rect.top()), pos2(left + black_w, rect.top() + black_h)),
                ));
            }
        }
        Self {
            rect,
            start_midi,
            end_midi,
            white_w,
            whites,
            blacks,
        }
    }

    pub fn hit(&self, pos: Pos2) -> Option<u8> {
        if !self.rect.contains(pos) {
            return None;
        }
        for (midi, rect) in &self.blacks {
            if rect.contains(pos) {
                return Some(*midi);
            }
        }
        for (midi, rect) in &self.whites {
            if rect.contains(pos) {
                return Some(*midi);
            }
        }
        None
    }

    pub fn white_rect(&self, midi: u8) -> Option<Rect> {
        self.whites.iter().find(|(m, _)| *m == midi).map(|(_, r)| *r)
    }

    pub fn black_rect(&self, midi: u8) -> Option<Rect> {
        self.blacks.iter().find(|(m, _)| *m == midi).map(|(_, r)| *r)
    }
}

/// What is currently highlighted on the keyboard.
pub struct KeyboardPaint<'a> {
    pub pressed: &'a [bool; 128],
    /// midi -> (finger, hand) expected at the current step (waiting / hint mode).
    pub expected: &'a [(u8, u8, Hand)],
    pub hits: &'a [u8],
    pub wrong: Option<u8>,
}

pub fn paint_keyboard(painter: &Painter, layout: &PianoLayout, paint: &KeyboardPaint<'_>) {
    // White keys first.
    for (midi, rect) in &layout.whites {
        let midi = *midi;
        let pressed = paint.pressed[midi as usize];
        let wrong = paint.wrong == Some(midi);
        let expected = paint.expected.iter().find(|(m, _, _)| *m == midi);
        let fill = if wrong {
            RED_SOFT
        } else if pressed {
            TEAL_SOFT
        } else if expected.is_some() {
            GOLD_SOFT
        } else {
            WHITE_KEY
        };
        painter.rect_filled(*rect, 4, fill);
        painter.rect_stroke(
            *rect,
            4,
            Stroke::new(1.0, if pressed { TEAL } else { BORDER }),
            StrokeKind::Inside,
        );
        if midi % 12 == 0 {
            let octave = midi as i32 / 12 - 1;
            painter.text(
                pos2(rect.center().x, rect.bottom() - 9.0),
                Align2::CENTER_BOTTOM,
                format!("C{octave}"),
                FontId::proportional(9.0),
                MUTED,
            );
        }
    }
    // Black keys on top.
    for (midi, rect) in &layout.blacks {
        let midi = *midi;
        let pressed = paint.pressed[midi as usize];
        let wrong = paint.wrong == Some(midi);
        let expected = paint.expected.iter().find(|(m, _, _)| *m == midi);
        let fill = if wrong {
            RED
        } else if pressed {
            TEAL
        } else if expected.is_some() {
            Color32::from_rgb(0x5A, 0x4A, 0x2E)
        } else {
            BLACK_KEY
        };
        painter.rect_filled(*rect, 3, fill);
        if expected.is_some() {
            painter.rect_stroke(*rect, 3, Stroke::new(1.6, GOLD), StrokeKind::Inside);
        }
    }
    // Expected finger badges.
    for (midi, finger, hand) in paint.expected {
        let color = hand_color(*hand);
        let hit = paint.hits.contains(midi);
        let (center, text_color) = if let Some(r) = layout.black_rect(*midi) {
            (pos2(r.center().x, r.bottom() - 11.0), Color32::WHITE)
        } else if let Some(r) = layout.white_rect(*midi) {
            (pos2(r.center().x, r.bottom() - 24.0), color)
        } else {
            continue;
        };
        let badge = if hit { GOLD } else { hand_soft(*hand) };
        painter.circle_filled(center, 8.0, badge);
        painter.circle_stroke(center, 8.0, Stroke::new(1.2, if hit { GOLD } else { color }));
        painter.text(
            center,
            Align2::CENTER_CENTER,
            finger.to_string(),
            FontId::proportional(10.5),
            if hit { Color32::WHITE } else { text_color },
        );
    }
}

/// Paint the score (one staff for single-hand exercises, grand staff for both).
pub fn paint_score(
    painter: &Painter,
    rect: Rect,
    score: &Score,
    current_step: usize,
    hit_notes: &[u8],
    now: f64,
    wrong_until: Option<f64>,
) {
    let n = score.steps.len().max(1);
    let clef_w = 34.0_f32;
    let left = rect.left() + 6.0;
    let right = rect.right() - 6.0;
    let usable = (right - left - clef_w).max(40.0);
    let dx = usable / n as f32;
    let first_x = left + clef_w + dx * 0.5;
    let step_x = |i: usize| first_x + dx * i as f32;

    let two_staves = score.hands == crate::model::Hands::Both;
    let gap = if two_staves { 6.5_f32 } else { 7.5_f32 };
    let (treble_center, bass_center) = if two_staves {
        (rect.top() + rect.height() * 0.30, rect.top() + rect.height() * 0.72)
    } else {
        let c = rect.center().y + 2.0;
        (c, c)
    };
    let single_hand_is_left = score.hands == crate::model::Hands::Left;
    let single_center = if single_hand_is_left { bass_center } else { treble_center };

    // Current step highlight column.
    let col_left = (step_x(current_step) - dx * 0.48).max(left);
    let col_right = (step_x(current_step) + dx * 0.48).min(right);
    let flash_wrong = wrong_until.map(|t| now < t).unwrap_or(false);
    let hl = if flash_wrong {
        RED_SOFT
    } else {
        Color32::from_rgba_unmultiplied(14, 140, 134, 28)
    };
    painter.rect_filled(
        Rect::from_min_max(pos2(col_left, rect.top() + 2.0), pos2(col_right, rect.bottom() - 2.0)),
        6,
        hl,
    );

    // Draw clef + staff lines for each visible staff.
    let draw_staff = |center_y: f32, is_left: bool| {
        for k in 0..5 {
            let y = center_y + (k as f32 - 2.0) * gap;
            painter.line_segment(
                [pos2(left + 4.0, y), pos2(right, y)],
                Stroke::new(1.0, STAFF_LINE),
            );
        }
        let clef_x = left + 16.0;
        if is_left {
            // Simplified bass clef: curl around F3 line + two dots.
            let fy = center_y - gap;
            painter.circle_stroke(pos2(clef_x, fy), gap * 0.95, Stroke::new(2.0, INK));
            let mut pts = Vec::new();
            for step in 0..=16 {
                let t = step as f32 / 16.0;
                let x = clef_x - 5.0 + t * 11.0;
                let y = fy + 4.0 + (t * std::f32::consts::PI * 1.4).sin() * gap * 1.8;
                pts.push(pos2(x, y));
            }
            painter.add(egui::Shape::line(pts, Stroke::new(2.0, INK)));
            painter.circle_filled(pos2(clef_x + gap * 2.1, center_y - gap * 1.5), 1.8, INK);
            painter.circle_filled(pos2(clef_x + gap * 2.1, center_y - gap * 0.5), 1.8, INK);
        } else {
            // Simplified treble clef: spiral around G4 line + tall curved stem.
            let gy = center_y + gap;
            painter.circle_stroke(pos2(clef_x, gy), gap * 0.85, Stroke::new(2.0, INK));
            painter.circle_filled(pos2(clef_x + 1.0, gy), 2.0, INK);
            let mut pts = Vec::new();
            for step in 0..=24 {
                let t = step as f32 / 24.0;
                let angle = -std::f32::consts::PI * 0.5 + t * std::f32::consts::TAU * 0.85;
                let radius = gap * (0.5 + 0.9 * (1.0 - (t - 0.35).abs() * 1.3).max(0.0));
                pts.push(pos2(clef_x + angle.cos() * radius, gy + angle.sin() * radius));
            }
            painter.add(egui::Shape::line(pts, Stroke::new(2.0, INK)));
            let mut stem = Vec::new();
            for step in 0..=20 {
                let t = step as f32 / 20.0;
                let x = clef_x + 4.0 - (t * std::f32::consts::PI).sin() * gap * 0.9;
                let y = center_y - gap * 3.1 + t * gap * 6.2;
                stem.push(pos2(x, y));
            }
            painter.add(egui::Shape::line(stem, Stroke::new(1.8, INK)));
        }
    };
    if two_staves {
        draw_staff(treble_center, false);
        draw_staff(bass_center, true);
    } else {
        draw_staff(single_center, single_hand_is_left);
    }

    // Barlines at measure boundaries plus the final barline.
    let mut boundaries: Vec<usize> = Vec::new();
    for i in 1..score.steps.len() {
        if score.steps[i].measure != score.steps[i - 1].measure {
            boundaries.push(i);
        }
    }
    let staff_top = |c: f32| c - 2.0 * gap;
    let staff_bottom = |c: f32| c + 2.0 * gap;
    for &i in &boundaries {
        let x = step_x(i) - dx * 0.5;
        if two_staves {
            painter.line_segment([pos2(x, staff_top(treble_center)), pos2(x, staff_bottom(treble_center))], Stroke::new(1.0, STAFF_LINE));
            painter.line_segment([pos2(x, staff_top(bass_center)), pos2(x, staff_bottom(bass_center))], Stroke::new(1.0, STAFF_LINE));
        } else {
            painter.line_segment([pos2(x, staff_top(single_center)), pos2(x, staff_bottom(single_center))], Stroke::new(1.0, STAFF_LINE));
        }
    }
    let final_x = (step_x(score.steps.len().saturating_sub(1)) + dx * 0.5).min(right);
    if two_staves {
        for c in [treble_center, bass_center] {
            painter.line_segment([pos2(final_x, staff_top(c)), pos2(final_x, staff_bottom(c))], Stroke::new(1.6, STAFF_LINE));
            painter.line_segment([pos2(final_x - 3.0, staff_top(c)), pos2(final_x - 3.0, staff_bottom(c))], Stroke::new(1.0, STAFF_LINE));
        }
    } else {
        let c = if single_hand_is_left { bass_center } else { treble_center };
        painter.line_segment([pos2(final_x, staff_top(c)), pos2(final_x, staff_bottom(c))], Stroke::new(1.6, STAFF_LINE));
    }

    // Notes.
    for (i, step) in score.steps.iter().enumerate() {
        let is_current = i == current_step;
        let x = step_x(i);
        let measure_playing = step.measure;
        let _ = measure_playing;
        for note in &step.notes {
            let hand = note.hand;
            let center_y = if two_staves {
                match hand {
                    Hand::Right => treble_center,
                    Hand::Left => bass_center,
                }
            } else {
                single_center
            };
            let is_bass_clef = if two_staves { hand == Hand::Left } else { single_hand_is_left };
            let bottom_ref: i32 = if is_bass_clef { 18 /* G2 */ } else { 30 /* E4 */ };
            let top_ref = bottom_ref + 8;
            let y_of = |dia: i32| center_y + 2.0 * gap - (dia - bottom_ref) as f32 * (gap / 2.0);
            let y = y_of(note.diatonic);

            // Ledger lines.
            if note.diatonic > top_ref {
                let mut d = top_ref + 2;
                while d <= note.diatonic {
                    let ly = y_of(d);
                    painter.line_segment([pos2(x - dx * 0.42, ly), pos2(x + dx * 0.42, ly)], Stroke::new(1.0, STAFF_LINE));
                    d += 2;
                }
            } else if note.diatonic < bottom_ref {
                let mut d = bottom_ref - 2;
                while d >= note.diatonic {
                    let ly = y_of(d);
                    painter.line_segment([pos2(x - dx * 0.42, ly), pos2(x + dx * 0.42, ly)], Stroke::new(1.0, STAFF_LINE));
                    d -= 2;
                }
            }

            let rx = (dx * 0.34).clamp(3.2, 5.4);
            let ry = rx * 0.72;
            let color = hand_color(hand);
            let center = pos2(x, y);
            // Stem: down when the note is on/above the middle line.
            let middle_ref = bottom_ref + 4;
            let stem_up = note.diatonic < middle_ref;
            let stem_x = if stem_up { x + rx } else { x - rx };
            let stem_end_y = if stem_up { y - gap * 3.1 } else { y + gap * 3.1 };
            painter.line_segment([pos2(stem_x, y), pos2(stem_x, stem_end_y)], Stroke::new(1.3, color));
            painter.add(egui::Shape::ellipse_filled(center, vec2(rx, ry), color));
            if is_current {
                painter.add(egui::Shape::ellipse_stroke(center, vec2(rx + 1.6, ry + 1.6), Stroke::new(1.4, GOLD)));
            }
            if hit_notes.contains(&note.midi) {
                painter.circle_filled(pos2(x + rx + 4.5, y - ry - 4.0), 2.6, GOLD);
            }

            // Accidental.
            if note.accidental != 0 {
                let sign = if note.accidental > 0 { "#" } else { "b" };
                painter.text(
                    pos2(x - rx - 5.2, y),
                    Align2::CENTER_CENTER,
                    sign,
                    FontId::proportional(11.0),
                    INK,
                );
            }

            // Fingering number: right hand above, left hand below.
            let (finger_y, finger_bg) = match hand {
                Hand::Right => (y - gap * 3.0, TEAL_SOFT),
                Hand::Left => (y + gap * 3.0, PURPLE_SOFT),
            };
            let finger_y = finger_y.clamp(rect.top() + 9.0, rect.bottom() - 9.0);
            if is_current || hit_notes.contains(&note.midi) {
                painter.circle_filled(pos2(x, finger_y), 8.5, if hit_notes.contains(&note.midi) { GOLD_SOFT } else { finger_bg });
                painter.circle_stroke(pos2(x, finger_y), 8.5, Stroke::new(1.0, color));
            }
            painter.text(
                pos2(x, finger_y),
                Align2::CENTER_CENTER,
                note.finger.to_string(),
                FontId::proportional(if is_current { 13.5 } else { 11.5 }),
                color,
            );
        }
    }
}

/// Convert a beat position to an x coordinate inside the score (used by tests).
pub fn score_geometry(rect: Rect, step_count: usize) -> (f32, f32) {
    let left = rect.left() + 6.0;
    let right = rect.right() - 6.0;
    let usable = (right - left - 34.0).max(40.0);
    let dx = usable / step_count.max(1) as f32;
    (left + 34.0 + dx * 0.5, dx)
}

/// Group the expected keyboard highlights for a step.
pub fn expected_highlights(step: Option<&Step>) -> Vec<(u8, u8, Hand)> {
    step.map(|s| s.notes.iter().map(|n| (n.midi, n.finger, n.hand)).collect())
        .unwrap_or_default()
}

/// Utility used by UI to compute which keys to show in the 3-octave window.
pub fn window_for_step(score: &Score, step: usize, current_start: u8) -> u8 {
    let expected = score.expected_midis(step);
    if expected.is_empty() {
        return current_start;
    }
    let min = *expected.iter().min().unwrap_or(&60) as i32;
    let max = *expected.iter().max().unwrap_or(&60) as i32;
    let mut start = current_start as i32;
    // Window: start (C) .. start+36 (C three octaves up).
    if min < start {
        start = (min / 12) * 12;
    }
    if max > start + 36 {
        let needed = ((max - 36 + 11) / 12) * 12;
        start = needed;
    }
    start.clamp(24, 84) as u8
}

/// Maps midi note -> average hand-side info for labels; kept for path-independent helpers.
pub fn hit_map(hits: &[u8]) -> HashMap<u8, ()> {
    hits.iter().map(|m| (*m, ())).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rect() -> Rect {
        Rect::from_min_size(pos2(0.0, 0.0), vec2(340.0, 150.0))
    }

    #[test]
    fn keyboard_layout_covers_three_octaves() {
        let r = rect();
        let layout = PianoLayout::new(r, 48, 84); // C3..C6
        // C3..B5 = 21 white keys + C6 = 22
        assert_eq!(layout.whites.len(), 22);
        assert_eq!(layout.whites.first().unwrap().0, 48);
        assert_eq!(layout.whites.last().unwrap().0, 84);
        // Black keys in three octaves = 15 (C# D# F# G# A# × 3)
        assert_eq!(layout.blacks.len(), 15);
        assert_eq!(layout.blacks[0].0, 49);
        assert!(layout.black_rect(49).is_some());
        assert!(layout.white_rect(48).is_some());
    }

    #[test]
    fn keyboard_hit_testing_prefers_black_keys() {
        let r = rect();
        let layout = PianoLayout::new(r, 48, 84);
        let black = layout.black_rect(49).unwrap();
        assert_eq!(layout.hit(black.center()), Some(49));
        let c3 = layout.white_rect(48).unwrap();
        assert_eq!(layout.hit(pos2(c3.left() + 2.0, c3.bottom() - 10.0)), Some(48));
        assert_eq!(layout.hit(pos2(r.right() + 5.0, r.top() - 5.0)), None);
    }

    #[test]
    fn window_follows_expected_notes() {
        use crate::model::{ExampleConfig, Hands, Kind, build_example};
        let score = build_example(ExampleConfig { key: 0, kind: Kind::Scale, octaves: 2, hands: Hands::Right });
        // C4..C6 fits C3..C6 window
        assert_eq!(window_for_step(&score, 0, 48), 48);
        // B major 2 octaves reaches B6 (95) -> needs window starting at C4 (60)
        let b_score = build_example(ExampleConfig { key: 11, kind: Kind::Scale, octaves: 2, hands: Hands::Right });
        assert_eq!(window_for_step(&b_score, 14, 48), 60);
    }

    #[test]
    fn note_names_and_black_keys() {
        assert_eq!(note_name(60), "C4");
        assert_eq!(note_name(61), "C#4");
        assert_eq!(note_name(21), "A0");
        assert_eq!(note_name(108), "C8");
        assert!(is_black_key(61));
        assert!(!is_black_key(60));
    }
}
