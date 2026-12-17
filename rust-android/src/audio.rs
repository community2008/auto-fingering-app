// AI 参与制作（AI 辅助编写与修订），经维护者审核并负责。
//! Polyphonic synthesized piano using cpal (AAudio on Android, WASAPI on Windows).
//! No external samples are needed, so the APK stays self-contained.

use std::sync::{Arc, Mutex};

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{FromSample, SampleFormat, SizedSample};

const MAX_VOICES: usize = 24;
const PARTIALS: [f32; 6] = [1.0, 0.55, 0.32, 0.18, 0.1, 0.06];
const PARTIAL_RATIOS: [f32; 6] = [1.0, 2.003, 3.009, 4.02, 5.04, 6.07];
const PARTIAL_DECAY: [f32; 6] = [1.15, 1.9, 2.6, 3.2, 4.0, 5.0];

#[derive(Clone, Copy)]
struct Voice {
    active: bool,
    midi: u8,
    freq: f32,
    phases: [f32; 6],
    age: f32,
    velocity: f32,
    releasing: bool,
    release_gain: f32,
    auto_release_at: f32,
}

impl Voice {
    fn inactive() -> Self {
        Self {
            active: false,
            midi: 0,
            freq: 0.0,
            phases: [0.0; 6],
            age: 0.0,
            velocity: 0.0,
            releasing: false,
            release_gain: 1.0,
            auto_release_at: f32::INFINITY,
        }
    }
}

/// Deterministic synthesizer shared with the audio callback. Can be unit tested
/// without opening any audio device.
pub struct Synth {
    sample_rate: f32,
    voices: [Voice; MAX_VOICES],
    next_voice: usize,
    master: f32,
}

impl Synth {
    pub fn new(sample_rate: f32) -> Self {
        Self {
            sample_rate: sample_rate.max(8000.0),
            voices: [Voice::inactive(); MAX_VOICES],
            next_voice: 0,
            master: 0.32,
        }
    }

    pub fn note_on(&mut self, midi: u8, velocity: f32) {
        self.note_on_inner(midi, velocity, f32::INFINITY);
    }

    /// Play a note and automatically release it after `seconds` (used for
    /// "listen this step" and auto-play).
    pub fn play_timed(&mut self, midi: u8, velocity: f32, seconds: f32) {
        self.note_on_inner(midi, velocity, seconds.max(0.05));
    }

    fn note_on_inner(&mut self, midi: u8, velocity: f32, auto_release_at: f32) {
        // Re-trigger an already sounding pitch instead of stacking duplicates.
        if let Some(v) = self.voices.iter_mut().find(|v| v.active && v.midi == midi && !v.releasing) {
            v.age = 0.0;
            v.velocity = velocity.clamp(0.0, 1.0);
            v.auto_release_at = auto_release_at;
            return;
        }
        let idx = self.next_voice % MAX_VOICES;
        self.next_voice = self.next_voice.wrapping_add(1);
        let v = &mut self.voices[idx];
        *v = Voice {
            active: true,
            midi,
            freq: super::model::midi_to_freq(midi),
            phases: [0.0; 6],
            age: 0.0,
            velocity: velocity.clamp(0.0, 1.0),
            releasing: false,
            release_gain: 1.0,
            auto_release_at,
        };
        // Deterministic per-pitch phase offset avoids identical phase alignment
        // for repeated notes without needing a RNG.
        for (k, p) in v.phases.iter_mut().enumerate() {
            *p = (midi as f32 * 0.137 * (k as f32 + 1.0)) % std::f32::consts::TAU;
        }
    }

    pub fn note_off(&mut self, midi: u8) {
        for v in self.voices.iter_mut() {
            if v.active && v.midi == midi && !v.releasing {
                v.releasing = true;
            }
        }
    }

    pub fn stop_all(&mut self) {
        for v in self.voices.iter_mut() {
            if v.active && !v.releasing {
                v.releasing = true;
            }
        }
    }

    pub fn active_voice_count(&self) -> usize {
        self.voices.iter().filter(|v| v.active).count()
    }

    /// Render one mono sample with all active voices mixed.
    pub fn next_sample(&mut self) -> f32 {
        let dt = 1.0 / self.sample_rate;
        let mut mix = 0.0_f32;
        for v in self.voices.iter_mut() {
            if !v.active {
                continue;
            }
            v.age += dt;
            if !v.releasing && v.age >= v.auto_release_at {
                v.releasing = true;
            }

            let attack = (v.age / 0.006).min(1.0);
            let mut tone = 0.0_f32;
            for k in 0..6 {
                let ratio = PARTIAL_RATIOS[k];
                let phase = &mut v.phases[k];
                *phase += std::f32::consts::TAU * v.freq * ratio * dt;
                if *phase > std::f32::consts::TAU {
                    *phase -= std::f32::consts::TAU;
                }
                let partial_decay = (-v.age * PARTIAL_DECAY[k] * 0.9).exp();
                tone += partial_amp(k) * partial_decay * phase.sin();
            }
            // Higher notes decay faster, lower notes sing longer.
            let base_decay = (-v.age * (0.55 + v.velocity * 0.35)).exp();
            let mut env = attack * base_decay;
            if v.releasing {
                v.release_gain *= (-dt / 0.06).exp();
                env *= v.release_gain;
            }
            if v.release_gain < 0.002 || (v.releasing && v.age > 8.0) {
                v.active = false;
                continue;
            }
            let brightness = 0.55 + 0.45 * (v.midi as f32 / 108.0);
            mix += tone * env * v.velocity * brightness;
        }
        let out = (mix * self.master).tanh();
        out
    }

    /// Render interleaved output for `channels` channels.
    pub fn render_interleaved(&mut self, out: &mut [f32], channels: usize) {
        let channels = channels.max(1);
        for frame in out.chunks_mut(channels) {
            let s = self.next_sample();
            for sample in frame {
                *sample = s;
            }
        }
    }

    pub fn render_samples(&mut self, count: usize) -> Vec<f32> {
        (0..count).map(|_| self.next_sample()).collect()
    }
}

fn partial_amp(k: usize) -> f32 {
    PARTIALS[k]
}

pub struct AudioEngine {
    synth: Arc<Mutex<Synth>>,
    _stream: Option<cpal::Stream>,
    status: String,
}

impl AudioEngine {
    pub fn new() -> Self {
        let synth = Arc::new(Mutex::new(Synth::new(44_100.0)));
        match start_stream(synth.clone()) {
            Ok((stream, rate)) => {
                if let Ok(mut s) = synth.lock() {
                    // Re-create with the device's actual sample rate.
                    *s = Synth::new(rate);
                }
                Self {
                    synth,
                    _stream: Some(stream),
                    status: format!("音频已就绪（{rate:.0} Hz）"),
                }
            }
            Err(err) => Self {
                synth,
                _stream: None,
                status: format!("音频设备不可用：{err}（界面仍可练习）"),
            },
        }
    }

    pub fn status(&self) -> &str {
        &self.status
    }

    pub fn note_on(&self, midi: u8, velocity: f32) {
        if let Ok(mut s) = self.synth.lock() {
            s.note_on(midi, velocity);
        }
    }

    pub fn note_off(&self, midi: u8) {
        if let Ok(mut s) = self.synth.lock() {
            s.note_off(midi);
        }
    }

    pub fn play_timed(&self, midi: u8, velocity: f32, seconds: f32) {
        if let Ok(mut s) = self.synth.lock() {
            s.play_timed(midi, velocity, seconds);
        }
    }

    pub fn stop_all(&self) {
        if let Ok(mut s) = self.synth.lock() {
            s.stop_all();
        }
    }
}

impl Default for AudioEngine {
    fn default() -> Self {
        Self::new()
    }
}

fn start_stream(synth: Arc<Mutex<Synth>>) -> Result<(cpal::Stream, f32), String> {
    let host = cpal::default_host();
    let device = host
        .default_output_device()
        .ok_or_else(|| "未找到默认输出设备".to_string())?;
    let supported = device
        .default_output_config()
        .map_err(|e| format!("读取输出配置失败：{e}"))?;
    let sample_format = supported.sample_format();
    let config: cpal::StreamConfig = supported.into();
    let sample_rate = config.sample_rate as f32;
    let channels = config.channels as usize;

    let err_fn = |err: cpal::Error| {
        eprintln!("audio stream error: {err}");
    };

    let stream = match sample_format {
        SampleFormat::F32 => build_typed::<f32>(&device, config, channels, synth, err_fn),
        SampleFormat::I16 => build_typed::<i16>(&device, config, channels, synth, err_fn),
        SampleFormat::U16 => build_typed::<u16>(&device, config, channels, synth, err_fn),
        other => Err(format!("不支持的采样格式：{other:?}")),
    }?;
    stream.play().map_err(|e| format!("启动音频失败：{e}"))?;
    Ok((stream, sample_rate))
}

fn build_typed<T>(
    device: &cpal::Device,
    config: cpal::StreamConfig,
    channels: usize,
    synth: Arc<Mutex<Synth>>,
    err_fn: impl FnMut(cpal::Error) + Send + 'static,
) -> Result<cpal::Stream, String>
where
    T: SizedSample + FromSample<f32>,
{
    let mut scratch: Vec<f32> = Vec::with_capacity(2048);
    let callback = move |data: &mut [T], _: &cpal::OutputCallbackInfo| {
        let frames = data.len() / channels.max(1);
        scratch.resize(frames * channels.max(1), 0.0);
        if let Ok(mut s) = synth.try_lock() {
            s.render_interleaved(&mut scratch, channels);
        } else {
            scratch.fill(0.0);
        }
        for (out, sample) in data.iter_mut().zip(scratch.iter()) {
            *out = T::from_sample(*sample);
        }
    };
    device
        .build_output_stream::<T, _, _>(config, callback, err_fn, None)
        .map_err(|e| format!("创建音频流失败：{e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn synth_produces_audio_and_releases() {
        let mut synth = Synth::new(44_100.0);
        synth.note_on(69, 0.9);
        let buf = synth.render_samples(4410);
        let peak = buf.iter().fold(0.0_f32, |a, b| a.max(b.abs()));
        assert!(peak > 0.02, "expected audible signal, peak={peak}");
        assert!(buf.iter().all(|s| s.abs() <= 1.0));
        assert_eq!(synth.active_voice_count(), 1);
        synth.note_off(69);
        let _ = synth.render_samples(44_100 / 2);
        assert_eq!(synth.active_voice_count(), 0, "released voice should fade out");
    }

    #[test]
    fn timed_note_releases_itself() {
        let mut synth = Synth::new(22_050.0);
        synth.play_timed(60, 0.8, 0.1);
        let _ = synth.render_samples(22_050 / 2);
        assert_eq!(synth.active_voice_count(), 0);
    }

    #[test]
    fn polyphony_and_pitch_order() {
        let mut low = Synth::new(44_100.0);
        low.note_on(60, 0.8);
        let low_buf = low.render_samples(2048);
        let mut high = Synth::new(44_100.0);
        high.note_on(72, 0.8);
        let high_buf = high.render_samples(2048);
        let zero_crossings = |buf: &[f32]| {
            buf.windows(2)
                .filter(|w| (w[0] <= 0.0) != (w[1] <= 0.0))
                .count()
        };
        assert!(zero_crossings(&high_buf) > zero_crossings(&low_buf));
        let mut chord = Synth::new(44_100.0);
        chord.note_on(60, 0.7);
        chord.note_on(64, 0.7);
        chord.note_on(67, 0.7);
        assert_eq!(chord.active_voice_count(), 3);
        let buf = chord.render_samples(1024);
        assert!(buf.iter().any(|s| s.abs() > 0.05));
    }

    #[test]
    fn render_interleaved_fills_all_channels() {
        let mut synth = Synth::new(44_100.0);
        synth.note_on(64, 0.7);
        let mut out = vec![0.0_f32; 512 * 2];
        synth.render_interleaved(&mut out, 2);
        for frame in out.chunks(2) {
            assert_eq!(frame[0], frame[1]);
            assert!(frame[0].abs() > 0.0);
        }
    }
}
