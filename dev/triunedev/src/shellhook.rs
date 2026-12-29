// Modified for Triune.
//! Emit the shell snippet that runs the daily update check.

/// The snippet to append to `.zshrc`/`.bashrc`
/// (`triunedev shell-hook >> ~/.zshrc`). All throttling and prompting live inside
/// `triunedev check`, so this stays trivial and shell-agnostic: run once per
/// interactive shell, quietly, and never fail the shell if it errors.
///
/// It self-guards on `command -v triunedev`, so it's meant to be appended to the
/// rc (a static no-op when triunedev is absent) rather than run via
/// `eval "$(triunedev shell-hook)"`, which would invoke triunedev on every shell
/// startup and error when it isn't on PATH.
const HOOK: &str = r#"# triunedev: daily triune update check
if [ -n "${PS1:-}" ] && command -v triunedev >/dev/null 2>&1; then
  triunedev check --quiet || true
fi"#;

pub fn print() {
    println!("{HOOK}");
}
