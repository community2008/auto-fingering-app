// AI 参与制作（AI 辅助编写与修订），经维护者审核并负责。
//! egui frontend for the native Rust Android app. The UI is fully local
//! (built-in 48 exercises + custom piano keyboard); the optional backend card
//! talks to the existing HTTP services for health / score-library data.

use std::sync::mpsc::{Receiver, TryRecvError};
use std::time::Duration;

use eframe::egui::{self, Align, Color32, CornerRadius, Layout, Margin, RichText, Sense, Stroke, Ui, Vec2, pos2, vec2};

use crate::audio::AudioEngine;
use crate::backend;
use crate::model::{
    ExampleConfig, Hands, KEY_NAMES, Kind, Score, build_example,
};
use crate::paint::{
    self, BORDER, GOLD, INK, MUTED, PianoLayout, TEAL, TEAL_SOFT, RED,
    KeyboardPaint, note_name,
};

pub const BG: Color32 = Color32::from_rgb(0xF4, 0xEE, 0xE3);
pub const PANEL: Color32 = Color32::from_rgb(0xFB, 0xF7, 0xEF);
pub const CARD: Color32 = Color32::from_rgb(0xFF, 0xFC, 0xF6);
const WHITE: Color32 = Color32::WHITE;

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Screen {
    Home,
    Practice,
}

pub enum BackendStatus {
    Idle,
    Checking,
    Online { health: String, scores: Vec<String>, scores_error: Option<String> },
    Offline(String),
}

impl BackendStatus {
    fn summary(&self) -> String {
        match self {
            BackendStatus::Idle => "未检测".to_string(),
            BackendStatus::Checking => "检测中…".to_string(),
            BackendStatus::Online { scores, .. } => {
                format!("已连接 · 乐谱库 {} 份", scores.len())
            }
            BackendStatus::Offline(err) => format!("离线：{err}"),
        }
    }
}

pub struct HomeState {
    pub key: usize,
    pub kind: Kind,
    pub octaves: u8,
    pub hands: Hands,
    pub backend_url: String,
    pub backend_status: BackendStatus,
    pub backend_rx: Option<Receiver<BackendStatus>>,
}

impl Default for HomeState {
    fn default() -> Self {
        Self {
            key: 0,
            kind: Kind::Scale,
            octaves: 1,
            hands: Hands::Right,
            backend_url: "http://10.0.2.2:8765".to_string(),
            backend_status: BackendStatus::Idle,
            backend_rx: None,
        }
    }
}

pub struct PracticeState {
    pub config: ExampleConfig,
    pub score: Score,
    pub step_idx: usize,
    pub bpm: f32,
    pub playing: bool,
    pub play_index: usize,
    pub next_step_at: f64,
    pub waiting: bool,
    pub finished: bool,
    pub hit_notes: Vec<u8>,
    pub pressed: [bool; 128],
    pub touch_keys: Vec<(u64, Option<u8>)>,
    pub mouse_key: Option<u8>,
    pub kb_start: u8,
    pub wrong_midi: Option<(u8, f64)>,
    pub feedback: Option<(String, f64)>,
}

impl PracticeState {
    pub fn new(config: ExampleConfig, score: Score) -> Self {
        let mut s = Self {
            config,
            score,
            step_idx: 0,
            bpm: 80.0,
            playing: false,
            play_index: 0,
            next_step_at: 0.0,
            waiting: false,
            finished: false,
            hit_notes: Vec::new(),
            pressed: [false; 128],
            touch_keys: Vec::new(),
            mouse_key: None,
            kb_start: 48,
            wrong_midi: None,
            feedback: None,
        };
        s.kb_start = paint::window_for_step(&s.score, 0, 48);
        s
    }

    pub fn ensure_visible_for_step(&mut self) {
        self.kb_start = paint::window_for_step(&self.score, self.step_idx, self.kb_start);
    }

    pub fn expected_label(&self, step: usize) -> String {
        match self.score.steps.get(step) {
            Some(s) => s
                .notes
                .iter()
                .map(|n| format!("{} · {}指", note_name(n.midi), n.finger))
                .collect::<Vec<_>>()
                .join(" + "),
            None => "—".to_string(),
        }
    }

    fn stop_playback(&mut self) {
        self.playing = false;
        self.play_index = 0;
    }

    fn reset_step(&mut self) {
        self.stop_playback();
        self.step_idx = 0;
        self.hit_notes.clear();
        self.finished = false;
        self.wrong_midi = None;
        self.feedback = None;
        self.play_index = 0;
        self.ensure_visible_for_step();
    }
}

pub struct AutoFingeringApp {
    screen: Screen,
    home: HomeState,
    practice: Option<PracticeState>,
    audio: AudioEngine,
    font_note: String,
    logged_once: bool,
}

impl AutoFingeringApp {
    pub fn new(cc: &eframe::CreationContext<'_>) -> Self {
        let font_note = crate::configure_context(&cc.egui_ctx);
        let audio = AudioEngine::new();
        Self {
            screen: Screen::Home,
            home: HomeState::default(),
            practice: None,
            audio,
            font_note,
            logged_once: false,
        }
    }

    fn start_practice(&mut self, ctx: &egui::Context) {
        self.audio.stop_all();
        let config = ExampleConfig {
            key: self.home.key,
            kind: self.home.kind,
            octaves: self.home.octaves,
            hands: self.home.hands,
        };
        let score = build_example(config);
        self.practice = Some(PracticeState::new(config, score));
        self.screen = Screen::Practice;
        ctx.request_repaint();
    }

    fn tick(&mut self, now: f64, ctx: &egui::Context) {
        let Some(p) = self.practice.as_mut() else {
            return;
        };
        if p.playing {
            let mut triggered = false;
            loop {
                if now + 1e-6 < p.next_step_at {
                    break;
                }
                if p.play_index >= p.score.steps.len() {
                    p.playing = false;
                    break;
                }
                let beat_secs = 60.0_f64 / p.bpm.max(20.0) as f64;
                let idx = p.play_index;
                let dur = (beat_secs * 0.92).clamp(0.12, 2.0) as f32;
                p.step_idx = idx;
                let midis = p.score.expected_midis(idx);
                for m in midis {
                    self.audio.play_timed(m, 0.82, dur);
                }
                p.play_index += 1;
                p.next_step_at += beat_secs;
                triggered = true;
                if p.play_index >= p.score.steps.len() {
                    p.playing = false;
                    p.play_index = 0;
                    break;
                }
                if p.next_step_at > now {
                    break;
                }
            }
            if triggered {
                p.ensure_visible_for_step();
            }
            ctx.request_repaint_after(Duration::from_millis(16));
        }
        if p.wrong_midi.map(|(_, t)| now < t).unwrap_or(false) {
            ctx.request_repaint_after(Duration::from_millis(60));
        }
    }

    fn key_down(&mut self, midi: u8, now: f64) {
        if midi > 127 {
            return;
        }
        let Some(p) = self.practice.as_mut() else {
            return;
        };
        if p.pressed[midi as usize] {
            return;
        }
        p.pressed[midi as usize] = true;
        log::info!("key_down midi={midi}");
        self.audio.note_on(midi, 0.85);

        if p.playing || !p.waiting || p.finished {
            return;
        }
        let expected = p.score.expected_midis(p.step_idx);
        if expected.contains(&midi) {
            if !p.hit_notes.contains(&midi) {
                p.hit_notes.push(midi);
            }
            let all_hit = expected.iter().all(|m| p.hit_notes.contains(m));
            if all_hit {
                p.hit_notes.clear();
                if p.step_idx + 1 < p.score.steps.len() {
                    p.step_idx += 1;
                    let label = p.expected_label(p.step_idx);
                    p.feedback = Some((format!("正确 · 下一步：{label}"), now + 1.8));
                    p.ensure_visible_for_step();
                } else {
                    p.finished = true;
                    p.feedback = Some((
                        format!("完成全部 {} 步！点“重置”再练一遍", p.score.steps.len()),
                        now + 4.0,
                    ));
                }
            } else {
                p.feedback = Some((format!("已按对 {}，继续弹其他音", note_name(midi)), now + 1.2));
            }
        } else {
            p.wrong_midi = Some((midi, now + 0.32));
            let label = p.expected_label(p.step_idx);
            p.feedback = Some((format!("按错键：{}，应弹 {label}", note_name(midi)), now + 1.6));
        }
    }

    fn key_up(&mut self, midi: u8) {
        if midi > 127 {
            return;
        }
        let Some(p) = self.practice.as_mut() else {
            return;
        };
        p.pressed[midi as usize] = false;
        self.audio.note_off(midi);
    }

    fn stop_and_reset(&mut self) {
        self.audio.stop_all();
        if let Some(p) = self.practice.as_mut() {
            p.reset_step();
        }
    }

    // ------------------------------------------------------------------ home

    fn show_home(&mut self, ui: &mut Ui, ctx: &egui::Context) {
        // Drain background probe result before rendering.
        let polled = self.home.backend_rx.as_ref().map(|rx| rx.try_recv());
        match polled {
            Some(Ok(status)) => {
                self.home.backend_status = status;
                self.home.backend_rx = None;
            }
            Some(Err(TryRecvError::Empty)) => {
                ctx.request_repaint_after(Duration::from_millis(150));
            }
            Some(Err(TryRecvError::Disconnected)) => {
                self.home.backend_status = BackendStatus::Offline("探测线程异常退出".to_string());
                self.home.backend_rx = None;
            }
            None => {}
        }

        let mut start = false;
        egui::ScrollArea::vertical().auto_shrink([false, false]).show(ui, |ui| {
            ui.add_space(12.0);
            ui.horizontal(|ui| {
                ui.label(RichText::new("钢琴自动指法").size(27.0).strong().color(INK));
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    badge(ui, "Rust 原生", TEAL, TEAL_SOFT);
                });
            });
            ui.label(RichText::new("MusicXML 指法练习 · Rust 重构前端").size(12.5).color(MUTED));
            ui.add_space(14.0);

            card(ui, |ui| {
                section_title(ui, "调性");
                egui::Grid::new("key_grid")
                    .num_columns(4)
                    .spacing(vec2(6.0, 6.0))
                    .show(ui, |ui| {
                        for k in 0..12 {
                            let selected = self.home.key == k;
                            if pill(ui, KEY_NAMES[k], selected, vec2(62.0, 36.0)).clicked() {
                                self.home.key = k;
                            }
                            if (k + 1) % 4 == 0 {
                                ui.end_row();
                            }
                        }
                    });
            });
            ui.add_space(8.0);

            card(ui, |ui| {
                section_title(ui, "类型");
                ui.horizontal(|ui| {
                    for kind in [Kind::Scale, Kind::Arpeggio] {
                        let selected = self.home.kind == kind;
                        let text = match kind {
                            Kind::Scale => "音阶",
                            Kind::Arpeggio => "琶音",
                        };
                        if pill(ui, text, selected, vec2(96.0, 36.0)).clicked() {
                            self.home.kind = kind;
                        }
                    }
                });
            });
            ui.add_space(8.0);

            card(ui, |ui| {
                section_title(ui, "八度");
                ui.horizontal(|ui| {
                    for oct in [1u8, 2u8] {
                        let selected = self.home.octaves == oct;
                        if pill(ui, &format!("{oct} 个八度"), selected, vec2(96.0, 36.0)).clicked() {
                            self.home.octaves = oct;
                        }
                    }
                });
            });
            ui.add_space(8.0);

            card(ui, |ui| {
                section_title(ui, "手");
                ui.horizontal(|ui| {
                    for hands in [Hands::Right, Hands::Left, Hands::Both] {
                        let selected = self.home.hands == hands;
                        if pill(ui, hands.label(), selected, vec2(82.0, 36.0)).clicked() {
                            self.home.hands = hands;
                        }
                    }
                });
            });
            ui.add_space(12.0);

            let start_btn = egui::Button::new(
                RichText::new("开始练习  →").size(18.0).strong().color(WHITE),
            )
            .fill(TEAL)
            .corner_radius(CornerRadius::same(14))
            .min_size(vec2(ui.available_width(), 52.0));
            if ui.add(start_btn).clicked() {
                start = true;
            }
            ui.add_space(14.0);

            card(ui, |ui| {
                ui.horizontal(|ui| {
                    section_title(ui, "后台连接（可选）");
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        let color = match &self.home.backend_status {
                            BackendStatus::Online { .. } => TEAL,
                            BackendStatus::Offline(_) => RED,
                            _ => MUTED,
                        };
                        ui.label(RichText::new(self.home.backend_status.summary()).size(11.0).color(color));
                    });
                });
                ui.label(
                    RichText::new("界面与交互均在 Rust 本地完成；指法/乐谱库通过 HTTP 接入现有后台，可填局域网地址。")
                        .size(11.5)
                        .color(MUTED),
                );
                ui.add_space(6.0);
                ui.add(
                    egui::TextEdit::singleline(&mut self.home.backend_url)
                        .font(egui::TextStyle::Monospace)
                        .desired_width(ui.available_width())
                        .hint_text("http://10.0.2.2:8765"),
                );
                ui.add_space(6.0);
                let checking = matches!(self.home.backend_status, BackendStatus::Checking);
                if pill(ui, if checking { "检测中…" } else { "检测后台" }, false, vec2(96.0, 32.0)).clicked()
                    && !checking
                {
                    let url = self.home.backend_url.trim().to_string();
                    let (tx, rx) = std::sync::mpsc::channel();
                    self.home.backend_rx = Some(rx);
                    self.home.backend_status = BackendStatus::Checking;
                    std::thread::spawn(move || {
                        let status = match backend::probe_health(&url) {
                            Ok(health) => {
                                let (scores, scores_error) = match backend::fetch_score_library(&url) {
                                    Ok(list) => (list, None),
                                    Err(err) => (Vec::new(), Some(err)),
                                };
                                BackendStatus::Online { health, scores, scores_error }
                            }
                            Err(err) => BackendStatus::Offline(err),
                        };
                        let _ = tx.send(status);
                    });
                }
                match &self.home.backend_status {
                    BackendStatus::Online { health, scores, scores_error } => {
                        ui.add_space(4.0);
                        let preview = if let Some(err) = scores_error {
                            format!("乐谱库读取失败：{err}")
                        } else if scores.is_empty() {
                            "乐谱库为空（后台 /api/scores）".to_string()
                        } else {
                            format!("乐谱库：{}", scores.iter().take(4).cloned().collect::<Vec<_>>().join("、"))
                        };
                        ui.label(RichText::new(preview).size(11.0).color(MUTED));
                        let health_preview: String = health.chars().take(80).collect();
                        ui.label(RichText::new(format!("健康检查：{health_preview}")).size(10.5).color(MUTED));
                    }
                    BackendStatus::Offline(err) => {
                        ui.add_space(4.0);
                        ui.label(RichText::new(format!("未连接（离线可用）：{err}")).size(11.0).color(MUTED));
                    }
                    _ => {}
                }
            });
            ui.add_space(8.0);
            ui.label(
                RichText::new(format!("本地音频：{} · {}", self.audio.status(), self.font_note))
                    .size(10.0)
                    .color(MUTED),
            );
            ui.add_space(18.0);
        });

        if start {
            self.start_practice(ctx);
        }
    }

    // -------------------------------------------------------------- practice

    fn show_practice(&mut self, ui: &mut Ui, ctx: &egui::Context, now: f64) {
        let avail = ui.available_size();
        let kb_h = (avail.y * 0.27).clamp(156.0, 226.0);
        let top_h = (avail.y - kb_h - 10.0).max(120.0);

        ui.allocate_ui_with_layout(
            vec2(avail.x, top_h),
            Layout::top_down(Align::Center),
            |ui| {
                egui::ScrollArea::vertical()
                    .auto_shrink([false, false])
                    .show(ui, |ui| {
                        self.practice_header(ui, ctx);
                        if self.practice.is_none() {
                            return;
                        }
                        self.practice_score_card(ui, now);
                        self.practice_transport(ui, ctx, now);
                    });
            },
        );
        if self.practice.is_some() {
            ui.add_space(4.0);
            self.practice_keyboard(ui, kb_h, now);
        }
    }

    fn practice_header(&mut self, ui: &mut Ui, ctx: &egui::Context) {
        let Some(p) = self.practice.as_ref() else {
            return;
        };
        let title = p.score.title();
        let sub = format!(
            "第 {} / {} 步 · 第 {} 小节",
            p.step_idx + 1,
            p.score.steps.len(),
            p.score.steps.get(p.step_idx).map(|s| s.measure).unwrap_or(1)
        );
        let mut back = false;
        ui.horizontal(|ui| {
            if small_pill(ui, "‹ 返回", false).clicked() {
                back = true;
            }
            ui.add_space(2.0);
            ui.vertical(|ui| {
                ui.add_space(2.0);
                ui.label(RichText::new(title).size(15.5).strong().color(INK));
                ui.label(RichText::new(sub).size(11.5).color(MUTED));
            });
        });
        ui.add_space(8.0);
        if back {
            self.audio.stop_all();
            self.practice = None;
            self.screen = Screen::Home;
            ctx.request_repaint();
        }
    }

    fn practice_score_card(&mut self, ui: &mut Ui, now: f64) {
        let Some(p) = self.practice.as_ref() else {
            return;
        };
        let score = p.score.clone();
        let step_idx = p.step_idx;
        let hits = p.hit_notes.clone();
        let wrong_until = p.wrong_midi.map(|(_, t)| t);
        let measure_now = score.steps.get(step_idx).map(|s| s.measure).unwrap_or(1);
        let measures = (score.total_beats / score.beats_per_measure).ceil().max(1.0) as usize;
        let two = score.hands == Hands::Both;
        let staff_h = if two { 168.0 } else { 118.0 };

        card(ui, |ui| {
            ui.horizontal_wrapped(|ui| {
                for m in 1..=measures {
                    let active = m == measure_now;
                    let fill = if active { TEAL } else { CARD };
                    let fg = if active { WHITE } else { MUTED };
                    ui.add(
                        egui::Button::new(
                            RichText::new(format!("第 {m} 小节")).size(10.5).color(fg),
                        )
                        .fill(fill)
                        .stroke(Stroke::new(1.0, if active { TEAL } else { BORDER }))
                        .corner_radius(CornerRadius::same(8))
                        .min_size(vec2(0.0, 23.0)),
                    );
                }
            });
            ui.add_space(4.0);
            let (rect, _resp) =
                ui.allocate_exact_size(vec2(ui.available_width(), staff_h), Sense::hover());
            paint::paint_score(ui.painter(), rect, &score, step_idx, &hits, now, wrong_until);
        });
        ui.add_space(8.0);
    }

    fn practice_transport(&mut self, ui: &mut Ui, ctx: &egui::Context, now: f64) {
        let Some(p) = self.practice.as_ref() else {
            return;
        };
        let len = p.score.steps.len();
        let step = p.step_idx;
        let bpm = p.bpm;
        let waiting = p.waiting;
        let playing = p.playing;
        let expected_text = p.expected_label(step);
        let feedback = p
            .feedback
            .as_ref()
            .filter(|(_, until)| now < *until)
            .map(|(m, _)| m.clone());
        let audio_status = self.audio.status().to_string();
        let progress = if len > 0 {
            (step as f32 + 1.0) / len as f32
        } else {
            0.0
        };

        let mut act_prev = false;
        let mut act_next = false;
        let mut act_listen = false;
        let mut act_play = false;
        let mut act_reset = false;
        let mut act_toggle_wait = false;
        let mut new_bpm: Option<f32> = None;

        card(ui, |ui| {
            ui.horizontal_wrapped(|ui| {
                ui.label(RichText::new("当前步骤").size(11.0).color(MUTED));
                ui.label(RichText::new(expected_text).size(13.5).strong().color(INK));
                ui.label(RichText::new(format!("({} / {len})", step + 1)).size(11.0).color(MUTED));
            });
            if let Some(msg) = &feedback {
                let color = if msg.starts_with("按错") {
                    RED
                } else if msg.starts_with("完成") {
                    GOLD
                } else {
                    TEAL
                };
                ui.label(RichText::new(msg).size(12.0).color(color));
            }
            ui.add_space(6.0);
            let (bar, _) = ui.allocate_exact_size(vec2(ui.available_width(), 5.0), Sense::hover());
            ui.painter().rect_filled(bar, CornerRadius::same(3), TEAL_SOFT);
            let mut fill = bar;
            fill.set_width(bar.width() * progress.clamp(0.0, 1.0));
            ui.painter().rect_filled(fill, CornerRadius::same(3), TEAL);
            ui.add_space(8.0);

            ui.horizontal_wrapped(|ui| {
                if ui
                    .add_enabled(step > 0, transport_button("‹ 上一步", false))
                    .clicked()
                {
                    act_prev = true;
                }
                if ui.add(transport_button("听本步", false)).clicked() {
                    act_listen = true;
                }
                if ui.add(transport_button(if playing { "■ 停止" } else { "▶ 播放" }, true)).clicked() {
                    act_play = true;
                }
                if ui
                    .add_enabled(step + 1 < len, transport_button("下一步 ›", false))
                    .clicked()
                {
                    act_next = true;
                }
                if ui.add(transport_button("重置", false)).clicked() {
                    act_reset = true;
                }
            });
            ui.add_space(6.0);
            ui.horizontal_wrapped(|ui| {
                let wait_text = if waiting { "跟弹模式：开" } else { "跟弹模式：关" };
                if small_pill(ui, wait_text, waiting).clicked() {
                    act_toggle_wait = true;
                }
                ui.add_space(4.0);
                if small_pill(ui, "速度 −", false).clicked() {
                    new_bpm = Some((bpm - 4.0).max(40.0));
                }
                ui.label(RichText::new(format!("{bpm:.0} BPM")).size(12.0).strong().color(INK));
                if small_pill(ui, "速度 +", false).clicked() {
                    new_bpm = Some((bpm + 4.0).min(160.0));
                }
            });
            ui.add_space(4.0);
            ui.label(RichText::new(audio_status).size(10.0).color(MUTED));
        });
        ui.add_space(8.0);

        // Apply actions after painting to keep the borrow of `self.practice` short.
        if act_prev || act_next {
            self.audio.stop_all();
            if let Some(p) = self.practice.as_mut() {
                let len = p.score.steps.len();
                let target = if act_prev {
                    p.step_idx.saturating_sub(1)
                } else {
                    (p.step_idx + 1).min(len.saturating_sub(1))
                };
                p.stop_playback();
                p.step_idx = target;
                p.hit_notes.clear();
                p.finished = false;
                p.wrong_midi = None;
                p.feedback = None;
                p.ensure_visible_for_step();
            }
        }
        if act_listen {
            if let Some(p) = self.practice.as_ref() {
                for m in p.score.expected_midis(p.step_idx) {
                    self.audio.play_timed(m, 0.85, 0.8);
                }
            }
        }
        if act_play {
            let Some(p) = self.practice.as_mut() else {
                return;
            };
            if p.playing {
                p.stop_playback();
                self.audio.stop_all();
            } else {
                self.audio.stop_all();
                p.reset_step();
                p.playing = true;
                p.play_index = 0;
                p.step_idx = 0;
                p.next_step_at = now;
                ctx.request_repaint();
            }
        }
        if act_reset {
            self.stop_and_reset();
        }
        if act_toggle_wait {
            let Some(p) = self.practice.as_mut() else {
                return;
            };
            self.audio.stop_all();
            p.stop_playback();
            p.waiting = !p.waiting;
            p.step_idx = 0;
            p.hit_notes.clear();
            p.finished = false;
            p.wrong_midi = None;
            p.ensure_visible_for_step();
            p.feedback = Some((
                if p.waiting {
                    "跟弹模式已开启：按亮起的琴键逐步前进".to_string()
                } else {
                    "跟弹模式已关闭".to_string()
                },
                now + 2.2,
            ));
        }
        if let Some(bpm) = new_bpm {
            if let Some(p) = self.practice.as_mut() {
                p.bpm = bpm;
            }
        }
    }

    fn practice_keyboard(&mut self, ui: &mut Ui, height: f32, now: f64) {
        egui::Frame::new()
            .fill(PANEL)
            .stroke(Stroke::new(1.0, BORDER))
            .corner_radius(CornerRadius::same(14))
            .inner_margin(Margin::same(8))
            .show(ui, |ui| {
                ui.set_width(ui.available_width());
                let mut shift: i32 = 0;
                if let Some(p) = self.practice.as_ref() {
                    let start = p.kb_start;
                    ui.horizontal(|ui| {
                        ui.label(RichText::new("钢琴键盘").size(12.0).color(MUTED));
                        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                            if small_pill(ui, "八度 +", false).clicked() {
                                shift = 1;
                            }
                            if small_pill(ui, "八度 −", false).clicked() {
                                shift = -1;
                            }
                            ui.label(
                                RichText::new(format!(
                                    "{} – {}",
                                    note_name(start),
                                    note_name(start + 36)
                                ))
                                .size(10.5)
                                .color(MUTED),
                            );
                        });
                    });
                }
                if shift != 0 {
                    if let Some(p) = self.practice.as_mut() {
                        p.kb_start = (p.kb_start as i32 + shift * 12).clamp(24, 84) as u8;
                    }
                }
                ui.add_space(2.0);
                let inner_h = (height - 50.0).max(84.0);
                let (rect, response) =
                    ui.allocate_exact_size(vec2(ui.available_width(), inner_h), Sense::click_and_drag());
                self.keyboard_interaction(ui, rect, &response, now);
            });
    }

    fn keyboard_interaction(&mut self, ui: &Ui, rect: egui::Rect, response: &egui::Response, now: f64) {
        let Some(p) = self.practice.as_ref() else {
            return;
        };
        let kb_start = p.kb_start;
        let kb_end = (kb_start + 36).min(108);
        let layout = PianoLayout::new(rect, kb_start, kb_end);

        let mut touch_map: Vec<(u64, Option<u8>)> = p.touch_keys.clone();
        let mut releases: Vec<u8> = Vec::new();
        let mut presses: Vec<u8> = Vec::new();

        let events: Vec<egui::Event> = ui.input(|i| i.events.clone());
        for ev in events {
            if let egui::Event::Touch { id, phase, pos, .. } = ev {
                let tid = id.0;
                match phase {
                    egui::TouchPhase::Start => {
                        let key = if rect.contains(pos) { layout.hit(pos) } else { None };
                        log::info!("touch start tid={tid} pos={pos:?} in_rect={} key={key:?}", rect.contains(pos));
                        touch_map.retain(|(t, _)| *t != tid);
                        touch_map.push((tid, key));
                        if let Some(k) = key {
                            presses.push(k);
                        }
                    }
                    egui::TouchPhase::Move => {
                        if let Some(entry) = touch_map.iter_mut().find(|(t, _)| *t == tid) {
                            let new_key = if rect.contains(pos) { layout.hit(pos) } else { None };
                            if entry.1 != new_key {
                                if let Some(old) = entry.1 {
                                    releases.push(old);
                                }
                                if let Some(k) = new_key {
                                    presses.push(k);
                                }
                                entry.1 = new_key;
                            }
                        }
                    }
                    egui::TouchPhase::End | egui::TouchPhase::Cancel => {
                        if let Some(idx) = touch_map.iter().position(|(t, _)| *t == tid) {
                            let (_, old) = touch_map.remove(idx);
                            if let Some(k) = old {
                                releases.push(k);
                            }
                        }
                    }
                }
            }
        }

        // Desktop mouse input (on Android, raw touch events above are used).
        let old_mouse = p.mouse_key;
        let new_mouse: Option<u8> = if cfg!(target_os = "android") {
            None
        } else if response.is_pointer_button_down_on() || response.dragged() {
            response.interact_pointer_pos().and_then(|pos| layout.hit(pos))
        } else {
            None
        };
        if old_mouse != new_mouse {
            if let Some(old) = old_mouse {
                releases.push(old);
            }
            if let Some(k) = new_mouse {
                presses.push(k);
            }
        }

        if let Some(p) = self.practice.as_mut() {
            p.touch_keys = touch_map;
            p.mouse_key = new_mouse;
        }
        for k in releases {
            self.key_up(k);
        }
        for k in presses {
            self.key_down(k, now);
        }

        // Paint with the post-input state.
        let Some(p) = self.practice.as_ref() else {
            return;
        };
        let expected = paint::expected_highlights(p.score.steps.get(p.step_idx));
        let hits = p.hit_notes.clone();
        let wrong = p.wrong_midi.filter(|(_, t)| now < *t).map(|(m, _)| m);
        let paint_state = KeyboardPaint {
            pressed: &p.pressed,
            expected: &expected,
            hits: &hits,
            wrong,
        };
        paint::paint_keyboard(ui.painter(), &layout, &paint_state);
    }
}


impl eframe::App for AutoFingeringApp {
    fn ui(&mut self, ui: &mut egui::Ui, _frame: &mut eframe::Frame) {
        let ctx = ui.ctx().clone();
        let now = ctx.input(|i| i.time);
        if !self.logged_once {
            self.logged_once = true;
            log::info!("first frame: viewport={:?} pixels_per_point={}", ctx.input(|i| i.viewport_rect()), ctx.pixels_per_point());
        }
        self.tick(now, &ctx);
        // Android draws edge-to-edge under the status bar; keep a safe top gap.
        let margin = if cfg!(target_os = "android") {
            Margin { left: 10, right: 10, top: 30, bottom: 12 }
        } else {
            Margin { left: 8, right: 8, top: 4, bottom: 6 }
        };
        egui::CentralPanel::default()
            .frame(egui::Frame::new().fill(BG).inner_margin(margin))
            .show(ui, |ui| match self.screen {
                Screen::Home => self.show_home(ui, &ctx),
                Screen::Practice => self.show_practice(ui, &ctx, now),
            });
    }
}

// ------------------------------------------------------------------- widgets

fn card<R>(ui: &mut Ui, add: impl FnOnce(&mut Ui) -> R) -> R {
    egui::Frame::new()
        .fill(PANEL)
        .stroke(Stroke::new(1.0, BORDER))
        .corner_radius(CornerRadius::same(14))
        .inner_margin(Margin::same(12))
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            add(ui)
        })
        .inner
}

fn section_title(ui: &mut Ui, text: &str) {
    ui.label(RichText::new(text).size(12.0).color(MUTED));
    ui.add_space(5.0);
}

fn badge(ui: &mut Ui, text: &str, fg: Color32, bg: Color32) {
    let galley = ui.painter().layout_no_wrap(
        text.to_string(),
        egui::FontId::proportional(11.0),
        fg,
    );
    let size = galley.size() + vec2(14.0, 6.0);
    let (rect, _) = ui.allocate_exact_size(size, Sense::hover());
    ui.painter().rect_filled(rect, CornerRadius::same(9), bg);
    ui.painter().galley(
        pos2(rect.center().x - galley.size().x / 2.0, rect.center().y - galley.size().y / 2.0),
        galley,
        fg,
    );
}

fn pill(ui: &mut Ui, text: &str, selected: bool, min_size: Vec2) -> egui::Response {
    let fill = if selected { TEAL } else { CARD };
    let fg = if selected { WHITE } else { INK };
    let stroke = if selected { TEAL } else { BORDER };
    ui.add(
        egui::Button::new(RichText::new(text).size(14.5).color(fg))
            .fill(fill)
            .stroke(Stroke::new(1.0, stroke))
            .corner_radius(CornerRadius::same(10))
            .min_size(min_size),
    )
}

fn small_pill(ui: &mut Ui, text: &str, selected: bool) -> egui::Response {
    let fill = if selected { TEAL } else { CARD };
    let fg = if selected { WHITE } else { INK };
    let stroke = if selected { TEAL } else { BORDER };
    ui.add(
        egui::Button::new(RichText::new(text).size(12.0).color(fg))
            .fill(fill)
            .stroke(Stroke::new(1.0, stroke))
            .corner_radius(CornerRadius::same(9))
            .min_size(vec2(0.0, 30.0)),
    )
}

fn transport_button(text: &str, primary: bool) -> egui::Button<'_> {
    let fill = if primary { TEAL } else { CARD };
    let fg = if primary { WHITE } else { INK };
    egui::Button::new(RichText::new(text).size(12.5).color(fg))
        .fill(fill)
        .stroke(Stroke::new(1.0, if primary { TEAL } else { BORDER }))
        .corner_radius(CornerRadius::same(9))
        .min_size(vec2(0.0, 34.0))
}

