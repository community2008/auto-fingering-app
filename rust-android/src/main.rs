// AI 参与制作（AI 辅助编写与修订），经维护者审核并负责。
//! Desktop preview entry: `cargo run --manifest-path rust-android/Cargo.toml`
//! (Android builds enter through `android_main` in lib.rs).

use auto_fingering_android::AutoFingeringApp;

fn main() -> eframe::Result {
    let options = eframe::NativeOptions {
        viewport: eframe::egui::ViewportBuilder::default()
            .with_inner_size([420.0, 860.0])
            .with_min_inner_size([320.0, 560.0])
            .with_title("自动指法 · Rust"),
        ..Default::default()
    };
    eframe::run_native(
        "自动指法",
        options,
        Box::new(|cc| Ok(Box::new(AutoFingeringApp::new(cc)))),
    )
}
