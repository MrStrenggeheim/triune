// Modified for Triune.
//! Manage the user's git-based triune installation via `uv tool install`.
//!
//! None of this needs a local checkout: it drives `uv` and reads the installed
//! tool's metadata, and any git call targets the remote.

use std::path::PathBuf;
use std::process::Command;

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};

use crate::paths;

pub const DEFAULT_REPO: &str = "https://github.com/MrStrenggeheim/triune.git";
pub const DEFAULT_REF: &str = "main";
pub const PYTHON_VERSION: &str = "3.12";

/// Durable record of how the user wants triune installed. Persisted so
/// `update` reinstalls the same repo/ref/extras without re-specifying them.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InstallConfig {
    pub repo: String,
    #[serde(rename = "ref")]
    pub git_ref: String,
    pub extras: Vec<String>,
}

impl Default for InstallConfig {
    fn default() -> Self {
        InstallConfig {
            repo: DEFAULT_REPO.to_string(),
            git_ref: DEFAULT_REF.to_string(),
            extras: Vec::new(),
        }
    }
}

impl InstallConfig {
    pub fn load() -> Result<Option<InstallConfig>> {
        let path = paths::install_config_path()?;
        match std::fs::read_to_string(&path) {
            Ok(text) => Ok(Some(
                toml::from_str(&text).with_context(|| format!("parsing {}", path.display()))?,
            )),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e).with_context(|| format!("reading {}", path.display())),
        }
    }

    pub fn save(&self) -> Result<()> {
        let path = paths::install_config_path()?;
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)
                .with_context(|| format!("creating {}", parent.display()))?;
        }
        let text = toml::to_string(self).context("serializing install config")?;
        std::fs::write(&path, text).with_context(|| format!("writing {}", path.display()))?;
        Ok(())
    }

    /// The PEP 508 install spec, e.g.
    /// `triune[postgres] @ git+https://github.com/MrStrenggeheim/triune.git@main`.
    /// With no extras it collapses to the bare `git+<repo>@<ref>` URL.
    pub fn spec(&self) -> String {
        let source = self.source();
        if self.extras.is_empty() {
            source
        } else {
            format!("triune[{}] @ {}", self.extras.join(","), source)
        }
    }

    fn source(&self) -> String {
        format!("git+{}@{}", self.repo, self.git_ref)
    }

    /// Build the same three-package installation as the shell installer.
    pub fn install_command(&self, reinstall: bool) -> Result<Command> {
        if self
            .extras
            .iter()
            .flat_map(|group| group.split(','))
            .any(|extra| extra.trim().eq_ignore_ascii_case("databricks"))
        {
            bail!("A saved extra has been retired. Run `triunedev install` with supported extras.");
        }
        let source = self.source();
        let mut cmd = Command::new("uv");
        cmd.args(["tool", "install", "--force", "--python", PYTHON_VERSION]);
        if reinstall {
            cmd.arg("--reinstall");
        }
        cmd.args(["--no-binary-package", "claude-agent-sdk"]);
        for (package, path) in [("triune-client", "python-client"), ("triune-ui-sdk", "ui")] {
            cmd.arg("--with")
                .arg(format!("{package} @ {source}#subdirectory=sdks/{path}"));
        }
        cmd.arg(self.spec());
        Ok(cmd)
    }
}

/// Fail early with a clear message if the toolchain a git install needs is
/// missing. Installing from git builds the web UI from source (Node/pnpm),
/// unlike the PyPI wheel which ships it prebuilt.
fn preflight() -> Result<()> {
    if which("uv").is_none() {
        bail!("`uv` is not on PATH. Install it first: https://docs.astral.sh/uv/");
    }
    if which("pnpm").is_none() {
        bail!(
            "`pnpm` is not on PATH. Installing triune from git builds the web UI \
             from source and needs Node 22+/pnpm. Install Node (pnpm is \
             available via `corepack enable` or `npm install -g pnpm`), then retry."
        );
    }
    Ok(())
}

/// Install triune from git per `config`. `reinstall` forces uv past its cache
/// so a moving ref (e.g. `main`) actually re-resolves.
pub fn run_uv_install(config: &InstallConfig, reinstall: bool) -> Result<()> {
    let mut cmd = config.install_command(reinstall)?;
    preflight()?;
    eprintln!("triunedev: installing Triune and its SDKs");
    let status = cmd
        .status()
        .context("running `uv tool install` (is uv installed?)")?;
    if !status.success() {
        bail!("`uv tool install` failed ({status})");
    }
    Ok(())
}

/// Save the selected ref and extras only after a successful install.
pub fn install(config: &InstallConfig) -> Result<()> {
    run_uv_install(config, false)?;
    config.save()?;
    record_installed_sha(config);
    println!("triunedev: installed Triune");
    Ok(())
}

/// `update` subcommand: reinstall the latest of the persisted ref/extras. Falls
/// back to defaults when no config has been written yet.
pub fn update() -> Result<()> {
    let config = InstallConfig::load()?.unwrap_or_default();
    run_uv_install(&config, true)?;
    config.save()?;
    record_installed_sha(&config);
    println!("triunedev: updated Triune");
    Ok(())
}

/// After a successful install, capture the remote sha of the tracked ref and
/// stash it in the cache so `check` has a baseline even before the dist-info
/// reader runs. Best-effort — failures here never fail the install.
fn record_installed_sha(config: &InstallConfig) {
    if let Some(sha) = crate::update_check::remote_sha(&config.repo, &config.git_ref) {
        let _ = crate::update_check::set_installed_sha(&sha);
    }
}

/// Read the commit the installed triune tool was built from, via its PEP 610
/// `direct_url.json`. Returns `None` for a non-VCS install or when uv/metadata
/// can't be read. Never touches the working directory.
pub fn installed_commit() -> Option<String> {
    let dir = uv_tool_dir()?;
    // …/triune/**/triune-*.dist-info/direct_url.json
    let triune_root = dir.join("triune");
    let dist_info = find_dist_info(&triune_root)?;
    let text = std::fs::read_to_string(dist_info.join("direct_url.json")).ok()?;
    let value: serde_json::Value = serde_json::from_str(&text).ok()?;
    value
        .get("vcs_info")?
        .get("commit_id")?
        .as_str()
        .map(str::to_string)
}

fn uv_tool_dir() -> Option<PathBuf> {
    let output = Command::new("uv").args(["tool", "dir"]).output().ok()?;
    if !output.status.success() {
        return None;
    }
    let path = String::from_utf8(output.stdout).ok()?;
    let trimmed = path.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(PathBuf::from(trimmed))
    }
}

/// Find the `triune-*.dist-info` dir under a uv tool's environment. uv lays
/// tools out as `<tool>/lib/pythonX.Y/site-packages/<pkg>-<ver>.dist-info`, so
/// we walk rather than hardcode the python version.
fn find_dist_info(root: &std::path::Path) -> Option<PathBuf> {
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if name.starts_with("triune-") && name.ends_with(".dist-info") {
                return Some(path);
            }
            stack.push(path);
        }
    }
    None
}

/// Locate an executable on PATH (portable `which`, no external dep).
fn which(program: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path) {
        let candidate = dir.join(program);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}
