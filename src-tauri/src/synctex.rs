//! SyncTeX through the synctex CLI from TeX Live.

use serde::Serialize;
use std::collections::HashMap;
use std::path::Path;
use tokio::process::Command;

#[derive(Serialize, Debug, PartialEq)]
pub struct SyncBox {
    pub page: u32,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Serialize, Debug, PartialEq)]
pub struct SourceLocation {
    pub file: String,
    pub line: u32,
}

/// Splits synctex output into records; each starts at an "Output:" line.
fn records(stdout: &str) -> Vec<HashMap<String, String>> {
    let mut out: Vec<HashMap<String, String>> = Vec::new();
    for line in stdout.lines() {
        let Some((key, value)) = line.split_once(':') else { continue };
        if !key.chars().all(|c| c.is_ascii_alphabetic()) {
            continue;
        }
        if key == "Output" || out.is_empty() {
            out.push(HashMap::new());
        }
        out.last_mut().unwrap().insert(key.to_string(), value.to_string());
    }
    out
}

pub fn parse_view(stdout: &str) -> Vec<SyncBox> {
    records(stdout)
        .into_iter()
        .filter_map(|r| {
            let num = |k: &str| r.get(k).and_then(|v| v.trim().parse::<f64>().ok());
            let height = num("H")?;
            let width = num("W")?;
            let sync = SyncBox { page: num("Page")? as u32, x: num("h")?, y: num("v")? - height, width, height };
            (width > 0.0 || height > 0.0).then_some(sync)
        })
        .collect()
}

pub fn parse_edit(stdout: &str, root: &Path) -> Option<SourceLocation> {
    let record = records(stdout).into_iter().find(|r| r.contains_key("Input"))?;
    let input = record.get("Input")?;
    let line = record.get("Line")?.trim().parse().ok()?;
    let path = Path::new(input);
    // Paths look like /abs/project/./chapters/intro.tex.
    let relative = path.strip_prefix(root).unwrap_or(path);
    let file = relative
        .components()
        .filter(|c| !matches!(c, std::path::Component::CurDir))
        .map(|c| c.as_os_str().to_string_lossy().into_owned())
        .collect::<Vec<_>>()
        .join("/");
    Some(SourceLocation { file, line })
}

pub async fn forward(root: &Path, pdf: &Path, file: &str, line: u32, column: u32) -> Vec<SyncBox> {
    if !pdf.exists() {
        return Vec::new();
    }
    let input = format!("{line}:{column}:{file}");
    let output = Command::new("synctex")
        .args(["view", "-i", &input, "-o"])
        .arg(pdf)
        .current_dir(root)
        .output()
        .await;
    match output {
        Ok(out) if out.status.success() => parse_view(&String::from_utf8_lossy(&out.stdout)),
        _ => Vec::new(),
    }
}

pub async fn inverse(root: &Path, pdf: &Path, page: u32, x: f64, y: f64) -> Option<SourceLocation> {
    if !pdf.exists() {
        return None;
    }
    let target = format!("{page}:{x}:{y}:{}", pdf.display());
    let out = Command::new("synctex").args(["edit", "-o", &target]).current_dir(root).output().await.ok()?;
    if !out.status.success() {
        return None;
    }
    parse_edit(&String::from_utf8_lossy(&out.stdout), root)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_view_output() {
        let out = "This is SyncTeX command line utility, version 1.5\nSyncTeX result begin\nOutput:/p/.overleafy/view/main.pdf\nPage:1\nx:125.79\ny:323.47\nh:125.798241\nv:323.476593\nW:358.655029\nH:0.000000\nbefore:\noffset:0\nmiddle:\nafter:\nOutput:/p/.overleafy/view/main.pdf\nPage:1\nx:280.87\ny:337.02\nh:280.878937\nv:337.025787\nW:0.000000\nH:13.549196\nSyncTeX result end\n";
        let boxes = parse_view(out);
        assert_eq!(boxes.len(), 2);
        assert_eq!(boxes[0].page, 1);
        assert!((boxes[1].y - 323.476591).abs() < 1e-3);
    }

    #[test]
    fn parses_edit_output_relative_to_the_project() {
        let out = "SyncTeX result begin\nOutput:/p/.overleafy/view/main.pdf\nInput:/home/u/thesis/./chapters/intro.tex\nLine:20\nColumn:-1\nOffset:0\nContext:\nSyncTeX result end\n";
        let location = parse_edit(out, Path::new("/home/u/thesis")).unwrap();
        assert_eq!(location, SourceLocation { file: "chapters/intro.tex".into(), line: 20 });
    }
}
