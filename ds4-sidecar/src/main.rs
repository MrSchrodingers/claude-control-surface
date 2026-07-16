//! ds4-sidecar: opens a DualShock 4 via evdev and streams normalized input as NDJSON on
//! stdout, and plays rumble (force-feedback) from NDJSON commands on stdin. Reading evdev is
//! focus-independent (unlike the browser Gamepad API), which is the whole point.
//!
//! stdout: {"t":"caps",...} once, then {"t":"btn","code":"cross","down":true}
//!         and {"t":"axis","code":"ry","raw":-1234}
//! stdin:  {"cmd":"rumble","strong":0.8,"weak":0.4,"ms":300}

use std::io::{self, BufRead, Write};
use std::path::{Path, PathBuf};
use std::thread;
use std::time::Duration;

use evdev::{
    AbsoluteAxisType, Device, EventType, FFEffectData, FFEffectKind, FFReplay, FFTrigger, InputId, Key,
};

const SONY_VENDOR: u16 = 0x054c;

fn find_ds4() -> Option<PathBuf> {
    for (path, dev) in evdev::enumerate() {
        let id: InputId = dev.input_id();
        let has_south = dev
            .supported_keys()
            .map_or(false, |keys| keys.contains(Key::BTN_SOUTH));
        if id.vendor() == SONY_VENDOR && has_south {
            return Some(path);
        }
    }
    None
}

fn btn_name(key: Key) -> Option<&'static str> {
    Some(match key {
        Key::BTN_SOUTH => "cross",
        Key::BTN_EAST => "circle",
        Key::BTN_NORTH => "triangle",
        Key::BTN_WEST => "square",
        Key::BTN_TL => "l1",
        Key::BTN_TR => "r1",
        Key::BTN_TL2 => "l2",
        Key::BTN_TR2 => "r2",
        Key::BTN_SELECT => "share",
        Key::BTN_START => "options",
        Key::BTN_MODE => "ps",
        Key::BTN_THUMBL => "l3",
        Key::BTN_THUMBR => "r3",
        _ => return None,
    })
}

fn axis_name(axis: AbsoluteAxisType) -> Option<&'static str> {
    Some(match axis {
        AbsoluteAxisType::ABS_X => "lx",
        AbsoluteAxisType::ABS_Y => "ly",
        AbsoluteAxisType::ABS_RX => "rx",
        AbsoluteAxisType::ABS_RY => "ry",
        AbsoluteAxisType::ABS_Z => "l2a",
        AbsoluteAxisType::ABS_RZ => "r2a",
        AbsoluteAxisType::ABS_HAT0X => "dpad_x",
        AbsoluteAxisType::ABS_HAT0Y => "dpad_y",
        _ => return None,
    })
}

fn emit(v: &serde_json::Value) {
    let mut out = io::stdout().lock();
    let _ = writeln!(out, "{}", v);
    let _ = out.flush();
}

/// Reads rumble commands from stdin and plays them on its own handle to the device.
fn rumble_loop(path: &Path) {
    let mut dev = match Device::open(path) {
        Ok(d) => d,
        Err(e) => {
            emit(&serde_json::json!({"t":"error","msg":format!("rumble open failed: {e}")}));
            return;
        }
    };
    let stdin = io::stdin();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) else { continue };
        if v.get("cmd").and_then(|c| c.as_str()) != Some("rumble") {
            continue;
        }
        let strong = (v["strong"].as_f64().unwrap_or(0.0).clamp(0.0, 1.0) * 65535.0) as u16;
        let weak = (v["weak"].as_f64().unwrap_or(0.0).clamp(0.0, 1.0) * 65535.0) as u16;
        let ms = v["ms"].as_u64().unwrap_or(200).min(5000) as u16;
        let data = FFEffectData {
            direction: 0,
            trigger: FFTrigger::default(),
            replay: FFReplay { length: ms, delay: 0 },
            kind: FFEffectKind::Rumble { strong_magnitude: strong, weak_magnitude: weak },
        };
        match dev.upload_ff_effect(data) {
            Ok(mut eff) => match eff.play(1) {
                Ok(()) => {
                    emit(&serde_json::json!({"t":"rumble","played":true,"strong":strong,"weak":weak,"ms":ms}));
                    thread::sleep(Duration::from_millis(ms as u64));
                    let _ = eff.stop();
                }
                Err(e) => emit(&serde_json::json!({"t":"error","msg":format!("rumble play failed: {e}")})),
            },
            Err(e) => emit(&serde_json::json!({"t":"error","msg":format!("rumble upload failed: {e}")})),
        }
    }
}

fn main() -> io::Result<()> {
    let path = match find_ds4() {
        Some(p) => p,
        None => {
            emit(&serde_json::json!({"t":"error","msg":"DualShock 4 (054c) not found"}));
            std::process::exit(2);
        }
    };

    let mut dev = Device::open(&path)?;
    let id = dev.input_id();
    let has_ff = dev.supported_ff().map_or(false, |s| !s.iter().count().eq(&0));
    emit(&serde_json::json!({
        "t": "caps",
        "path": path.to_string_lossy(),
        "name": dev.name().unwrap_or("?"),
        "vendor": format!("{:04x}", id.vendor()),
        "product": format!("{:04x}", id.product()),
        "ff": has_ff,
    }));

    // rumble runs on its own handle so it does not block the event read
    let ff_path = path.clone();
    thread::spawn(move || rumble_loop(&ff_path));

    loop {
        for ev in dev.fetch_events()? {
            match ev.event_type() {
                EventType::KEY => {
                    let key = Key(ev.code());
                    if let Some(name) = btn_name(key) {
                        emit(&serde_json::json!({"t":"btn","code":name,"down":ev.value()==1}));
                    }
                }
                EventType::ABSOLUTE => {
                    if let Some(name) = axis_name(AbsoluteAxisType(ev.code())) {
                        emit(&serde_json::json!({"t":"axis","code":name,"raw":ev.value()}));
                    }
                }
                _ => {}
            }
        }
    }
}
