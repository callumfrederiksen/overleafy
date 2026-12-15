//! The few machine controls a whole-screen session needs, since there is no
//! desktop around Overleafy: battery, Wi-Fi (NetworkManager), brightness
//! (brightnessctl), volume (WirePlumber) and suspend / reboot / shutdown
//! (systemd-logind). Each is optional: missing tools are reported in
//! `can` and the UI hides or explains the command.

use crate::error::{Error, Result};
use serde::Serialize;
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;
use tokio::process::Command;

#[derive(Serialize, Debug, PartialEq)]
pub struct Battery {
    pub percent: u8,
    pub charging: bool,
}

#[derive(Serialize)]
pub struct Can {
    pub wifi: bool,
    pub brightness: bool,
    pub volume: bool,
    pub power: bool,
}

#[derive(Serialize)]
pub struct SystemStatus {
    pub battery: Option<Battery>,
    pub wifi: Option<String>,
    pub can: Can,
}

#[derive(Serialize, Debug, PartialEq)]
pub struct WifiNetwork {
    pub ssid: String,
    pub signal: u8,
    pub secure: bool,
    pub connected: bool,
}

fn has(program: &str) -> bool {
    std::env::var_os("PATH")
        .map(|paths| std::env::split_paths(&paths).any(|dir| dir.join(program).is_file()))
        .unwrap_or(false)
}

/// Runs a short command with a time limit, returning stdout, or the last
/// line of stderr as the error.
async fn run(program: &str, args: &[&str], secs: u64) -> Result<String> {
    let child = Command::new(program)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| Error::msg(format!("Could not run {program}: {e}")))?;
    let output = tokio::time::timeout(Duration::from_secs(secs), child.wait_with_output())
        .await
        .map_err(|_| Error::msg(format!("{program} took too long")))??;
    if output.status.success() {
        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    } else {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let message = stderr.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("failed").trim();
        Err(Error::msg(message.strip_prefix("Error: ").unwrap_or(message).to_string()))
    }
}

pub fn battery_in(dir: &Path) -> Option<Battery> {
    let mut total = 0u32;
    let mut count = 0u32;
    let mut charging = false;
    for entry in std::fs::read_dir(dir).ok()?.flatten() {
        let path = entry.path();
        let read = |name: &str| std::fs::read_to_string(path.join(name)).map(|s| s.trim().to_string()).unwrap_or_default();
        if read("type") != "Battery" || read("present") == "0" {
            continue;
        }
        let Ok(capacity) = read("capacity").parse::<u32>() else { continue };
        total += capacity.min(100);
        count += 1;
        let status = read("status");
        charging |= status == "Charging" || status == "Full";
    }
    (count > 0).then(|| Battery { percent: (total / count) as u8, charging })
}

async fn wifi_ssid() -> Option<String> {
    let out = run("nmcli", &["-t", "-f", "TYPE,STATE,CONNECTION", "device"], 3).await.ok()?;
    out.lines().find_map(|line| {
        let fields = split_terse(line);
        (fields.len() == 3 && fields[0] == "wifi" && fields[1] == "connected").then(|| fields[2].clone())
    })
}

pub async fn status() -> SystemStatus {
    let wifi_tool = has("nmcli");
    SystemStatus {
        battery: battery_in(Path::new("/sys/class/power_supply")),
        wifi: if wifi_tool { wifi_ssid().await } else { None },
        can: Can {
            wifi: wifi_tool,
            brightness: has("brightnessctl")
                && std::fs::read_dir("/sys/class/backlight").map(|mut d| d.next().is_some()).unwrap_or(false),
            volume: has("wpctl"),
            power: Path::new("/run/systemd/system").is_dir(),
        },
    }
}

/// Splits one line of `nmcli -t` output, where ':' separates fields and
/// '\:' is a literal colon.
fn split_terse(line: &str) -> Vec<String> {
    let mut fields = vec![String::new()];
    let mut chars = line.chars();
    while let Some(c) = chars.next() {
        match c {
            '\\' => {
                if let Some(next) = chars.next() {
                    fields.last_mut().unwrap().push(next);
                }
            }
            ':' => fields.push(String::new()),
            c => fields.last_mut().unwrap().push(c),
        }
    }
    fields
}

pub fn parse_wifi_list(out: &str) -> Vec<WifiNetwork> {
    let mut networks: Vec<WifiNetwork> = Vec::new();
    for line in out.lines() {
        let f = split_terse(line);
        if f.len() < 4 || f[1].is_empty() {
            continue; // hidden networks have no name to show
        }
        let network = WifiNetwork {
            connected: f[0] == "*",
            ssid: f[1].clone(),
            signal: f[2].parse().unwrap_or(0),
            secure: !f[3].is_empty() && f[3] != "--",
        };
        // One entry per name: the strongest access point, or the connected one.
        match networks.iter_mut().find(|n| n.ssid == network.ssid) {
            Some(existing) => {
                existing.connected |= network.connected;
                existing.signal = existing.signal.max(network.signal);
            }
            None => networks.push(network),
        }
    }
    networks.sort_by(|a, b| b.connected.cmp(&a.connected).then(b.signal.cmp(&a.signal)));
    networks
}

fn need_nmcli() -> Result<()> {
    if has("nmcli") {
        Ok(())
    } else {
        Err(Error::msg("Wi-Fi needs NetworkManager: sudo pacman -S networkmanager && sudo systemctl enable --now NetworkManager"))
    }
}

pub async fn wifi_scan() -> Result<Vec<WifiNetwork>> {
    need_nmcli()?;
    let out = run("nmcli", &["-t", "-f", "IN-USE,SSID,SIGNAL,SECURITY", "device", "wifi", "list", "--rescan", "yes"], 20).await?;
    Ok(parse_wifi_list(&out))
}

pub async fn wifi_connect(ssid: &str, password: Option<&str>) -> Result<()> {
    need_nmcli()?;
    // A saved network connects without asking again.
    if password.is_none() && run("nmcli", &["connection", "up", "id", ssid], 30).await.is_ok() {
        return Ok(());
    }
    let mut args = vec!["device", "wifi", "connect", ssid];
    if let Some(password) = password {
        args.extend(["password", password]);
    }
    run("nmcli", &args, 45).await.map(|_| ()).map_err(|e| {
        if e.0.contains("Secrets were required") || e.0.contains("property is invalid") {
            Error::msg(format!("Wrong password for {ssid}"))
        } else {
            e
        }
    })
}

pub async fn wifi_set_enabled(enabled: bool) -> Result<()> {
    need_nmcli()?;
    run("nmcli", &["radio", "wifi", if enabled { "on" } else { "off" }], 10).await.map(|_| ())
}

/// Changes brightness by `step` percent and returns the new percentage.
/// brightnessctl writes through systemd-logind, so no root or udev rule is
/// needed in a local session.
pub async fn adjust_brightness(step: i32) -> Result<u8> {
    if !has("brightnessctl") {
        return Err(Error::msg("Brightness needs brightnessctl: sudo pacman -S brightnessctl"));
    }
    let value = if step >= 0 { format!("{step}%+") } else { format!("{}%-", -step) };
    // Never all the way to black: a dark screen with no desktop is a trap.
    let out = run("brightnessctl", &["-m", "-n", "5%", "set", &value], 5).await?;
    // device,class,current,percent%,max
    out.lines()
        .next()
        .and_then(|l| l.split(',').nth(3))
        .and_then(|p| p.trim_end_matches('%').parse().ok())
        .ok_or_else(|| Error::msg("Could not read the brightness"))
}

/// Changes volume by `step` percent, or toggles mute for 0. Returns e.g.
/// "40%" or "Muted".
pub async fn adjust_volume(step: i32) -> Result<String> {
    if !has("wpctl") {
        return Err(Error::msg("Volume needs PipeWire: sudo pacman -S pipewire wireplumber"));
    }
    const SINK: &str = "@DEFAULT_AUDIO_SINK@";
    if step == 0 {
        run("wpctl", &["set-mute", SINK, "toggle"], 5).await?;
    } else {
        let value = if step > 0 { format!("{step}%+") } else { format!("{}%-", -step) };
        run("wpctl", &["set-volume", "-l", "1.0", SINK, &value], 5).await?;
    }
    // "Volume: 0.40" or "Volume: 0.40 [MUTED]"
    let out = run("wpctl", &["get-volume", SINK], 5).await?;
    if out.contains("MUTED") {
        return Ok("Muted".into());
    }
    let level: f64 = out.split_whitespace().nth(1).and_then(|v| v.parse().ok()).unwrap_or(0.0);
    Ok(format!("{}%", (level * 100.0).round() as i64))
}

pub async fn power(action: &str) -> Result<()> {
    if !["suspend", "reboot", "poweroff"].contains(&action) {
        return Err(Error::msg(format!("Unknown power action {action}")));
    }
    run("systemctl", &[action], 15).await.map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_batteries_from_sysfs() {
        let dir = std::env::temp_dir().join(format!("overleafy-power-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        for (name, kind, capacity, status) in
            [("AC", "Mains", "", ""), ("BAT0", "Battery", "80", "Discharging"), ("BAT1", "Battery", "60", "Charging")]
        {
            let d = dir.join(name);
            std::fs::create_dir_all(&d).unwrap();
            std::fs::write(d.join("type"), format!("{kind}\n")).unwrap();
            if !capacity.is_empty() {
                std::fs::write(d.join("capacity"), capacity).unwrap();
                std::fs::write(d.join("status"), status).unwrap();
            }
        }
        assert_eq!(battery_in(&dir), Some(Battery { percent: 70, charging: true }));
        std::fs::remove_dir_all(dir.join("BAT0")).unwrap();
        std::fs::remove_dir_all(dir.join("BAT1")).unwrap();
        assert_eq!(battery_in(&dir), None, "a desktop has no battery");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn parses_nmcli_wifi_lists() {
        let out = "*:Home\\:5G:72:WPA2\n:Home\\:5G:40:WPA2\n:CafeFree:55:\n::30:WPA2\n:eduroam:64:WPA2 802.1X\n";
        let networks = parse_wifi_list(out);
        assert_eq!(
            networks,
            vec![
                WifiNetwork { ssid: "Home:5G".into(), signal: 72, secure: true, connected: true },
                WifiNetwork { ssid: "eduroam".into(), signal: 64, secure: true, connected: false },
                WifiNetwork { ssid: "CafeFree".into(), signal: 55, secure: false, connected: false },
            ]
        );
    }
}
