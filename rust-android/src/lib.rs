// AI 参与制作（AI 辅助编写与修订），经维护者审核并负责。
//! Rust native Android frontend (egui/eframe) for MusicXML auto-fingering.
//! The same crate builds as an Android `.so` (cdylib) through cargo-apk and as
//! a desktop window for quick local preview (`cargo run`).

pub mod app;
pub mod audio;
pub mod backend;
pub mod model;
pub mod paint;

use std::sync::Arc;

pub use app::AutoFingeringApp;

/// Install a CJK font (system fallback) and the warm theme. Returns a short
/// description of which font was found so it can be shown in the footer.
pub fn configure_context(ctx: &eframe::egui::Context) -> String {
    use eframe::egui::{self, FontFamily};

    let mut fonts = egui::FontDefinitions::default();
    let candidates: &[&str] = if cfg!(target_os = "android") {
        &[
            "/system/fonts/NotoSansCJK-Regular.ttc",
            "/system/fonts/NotoSansCJKsc-Regular.otf",
            "/system/fonts/NotoSansSC-Regular.otf",
            "/system/fonts/DroidSansFallbackFull.ttf",
            "/product/fonts/NotoSansCJK-Regular.ttc",
            "/product/fonts/NotoSansSC-Regular.otf",
        ]
    } else if cfg!(target_os = "windows") {
        &[
            "C:/Windows/Fonts/msyh.ttc",
            "C:/Windows/Fonts/msyh.ttf",
            "C:/Windows/Fonts/simhei.ttf",
            "C:/Windows/Fonts/simsun.ttc",
        ]
    } else if cfg!(target_os = "macos") {
        &[
            "/System/Library/Fonts/PingFang.ttc",
            "/System/Library/Fonts/STHeiti Medium.ttc",
        ]
    } else {
        &[
            "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
            "/usr/share/fonts/truetype/droid/DroidSansFallbackFull.ttf",
            "/usr/share/fonts/truetype/wqy/wqy-microhei.ttc",
        ]
    };

    let mut note = "中文字体：内置默认".to_string();
    for path in candidates {
        let Ok(bytes) = std::fs::read(path) else {
            continue;
        };
        if bytes.len() < 1024 {
            continue;
        }
        let family_name = "cjk";
        fonts
            .font_data
            .insert(family_name.to_owned(), Arc::new(egui::FontData::from_owned(bytes)));
        for family in [FontFamily::Proportional, FontFamily::Monospace] {
            fonts
                .families
                .entry(family)
                .or_default()
                .push(family_name.to_owned());
        }
        let name = std::path::Path::new(path)
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| path.to_string());
        note = format!("中文字体：{name}");
        break;
    }
    ctx.set_fonts(fonts);

    let mut visuals = egui::Visuals::light();
    visuals.panel_fill = app::BG;
    visuals.window_fill = app::PANEL;
    visuals.extreme_bg_color = app::CARD;
    visuals.faint_bg_color = egui::Color32::from_rgb(0xF0, 0xE8, 0xDA);
    visuals.selection.bg_fill = paint::TEAL;
    visuals.selection.stroke = egui::Stroke::new(1.0, paint::TEAL);
    visuals.widgets.noninteractive.bg_stroke = egui::Stroke::new(1.0, paint::BORDER);
    visuals.widgets.inactive.bg_fill = app::CARD;
    visuals.widgets.inactive.bg_stroke = egui::Stroke::new(1.0, paint::BORDER);
    visuals.widgets.hovered.bg_fill = paint::TEAL_SOFT;
    visuals.widgets.hovered.bg_stroke = egui::Stroke::new(1.0, paint::TEAL);
    visuals.widgets.active.bg_fill = paint::TEAL_SOFT;
    visuals.widgets.active.bg_stroke = egui::Stroke::new(1.0, paint::TEAL);
    visuals.override_text_color = Some(paint::INK);
    ctx.set_visuals(visuals);

    ctx.all_styles_mut(|style| {
        style.spacing.item_spacing = egui::vec2(8.0, 6.0);
        style.spacing.button_padding = egui::vec2(10.0, 5.0);
        style.spacing.interact_size.y = 34.0;
    });
    note
}

#[cfg(target_os = "android")]
#[unsafe(no_mangle)]
fn android_main(app: winit::platform::android::activity::AndroidApp) {
    android_logger::init_once(
        android_logger::Config::default()
            .with_max_level(log::LevelFilter::Info)
            .with_tag("autofingering"),
    );
    let options = eframe::NativeOptions {
        android_app: Some(app),
        ..Default::default()
    };
    let _ = eframe::run_native(
        "自动指法",
        options,
        Box::new(|cc| Ok(Box::new(AutoFingeringApp::new(cc)))),
    );
}
