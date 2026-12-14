//! Implementation of the standalone `writer` shell launcher.
//!
//! The CLI itself is kept dependency-free: argv parsing is hand-rolled and
//! launch behavior is abstracted behind [`Launcher`] so tests can inject a
//! fake without spawning the real desktop app.

use crate::open_target::{self, PendingOpenPayload};
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

/// Exit code constants. Keep in sync with the spec.
const EXIT_SUCCESS: u8 = 0;
const EXIT_USAGE: u8 = 2;
const EXIT_RUNTIME: u8 = 3;

pub const USAGE: &str = "\
Usage: writer [--add] [--name NAME] [PATH...]

Open folders, markdown files or workspace files in the Writer desktop app.

Markdown files given together open as one virtual workspace: a new window
whose sidebar lists exactly those files. A folder on its own opens as a
folder workspace; given with files, --add or --name it joins the virtual
workspace instead, and everything inside it can be searched and linked.
Running the same command again brings that window forward.

Arguments:
  PATH              Directory, .md/.markdown/.mdx file, or .writerspace
                    workspace file to open. If omitted, Writer launches with
                    no target.

Options:
  -a, --add         Add the files and folders to an existing virtual
                    workspace instead of opening a new one: the one named
                    NAME with --name, else the one used last.
  -n, --name NAME   Name the virtual workspace; the name shows in its
                    sidebar. With --add, add to the workspace with this name,
                    starting it if none has it yet.
  -h, --help        Print this help and exit.
  -V, --version     Print version and exit.

Workspace files:
  A .writerspace file is JSON describing a virtual workspace, with paths and
  globs relative to the file's folder:

    {
      \"name\": \"Release review\",
      \"files\": [\"plan.md\", \"notes/risks.md\"],
      \"folders\": [\"specs\"],
      \"globs\": [\"meetings/2026-*.md\"]
    }

  Every field is optional. Globs match markdown files only, inside the file's
  folder (* stays in one folder, ** crosses folders). The window stays in
  sync with the file: edit it and the window follows; add or remove notes in
  the window and the file is updated. Writer remembers virtual workspaces
  opened from files the same way, so they come back at launch and in recent
  workspaces.

Examples:
  writer .                                      Open the current folder
  writer plan.md notes.md                       Open two notes in a new window
  writer plan.md specs/                         A note and a whole folder
  writer --name \"Release review\" a.md b.md      The same, with a name
  writer --add --name \"Release review\" c.md     Add a note to that window
  writer --add c.md docs/                       Add to the window used last
  writer review.writerspace                     Open a workspace file

Environment:
  WRITER_APP_PATH   Override the path to the Writer bundle (macOS) or
                    binary (Linux/Windows). Useful for development builds.
";
/// Version embedded at compile time from the Cargo package.
pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// What the parser pulled out of argv.
#[derive(Debug, PartialEq, Eq)]
enum ParsedArgs {
    Help,
    Version,
    Open {
        add: bool,
        name: Option<String>,
        paths: Vec<PathBuf>,
    },
}

#[derive(Debug, PartialEq, Eq)]
enum ParseError {
    UnknownFlag(String),
    MissingValue(&'static str),
}

impl std::fmt::Display for ParseError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::UnknownFlag(flag) => write!(f, "unknown option: {flag}"),
            Self::MissingValue(flag) => write!(f, "{flag} needs a value"),
        }
    }
}

fn parse_args(argv: &[OsString]) -> Result<ParsedArgs, ParseError> {
    // argv[0] is the program name.
    let mut add = false;
    let mut name = None;
    let mut paths = Vec::new();

    let mut args = argv.iter().skip(1);
    while let Some(arg) = args.next() {
        if let Some(flag) = arg.to_str() {
            match flag {
                "--help" | "-h" => return Ok(ParsedArgs::Help),
                "--version" | "-V" => return Ok(ParsedArgs::Version),
                "--add" | "-a" => {
                    add = true;
                    continue;
                }
                "--name" | "-n" => {
                    let value = args.next().ok_or(ParseError::MissingValue("--name"))?;
                    name = Some(value.to_string_lossy().into_owned());
                    continue;
                }
                _ if flag.starts_with("--name=") => {
                    name = Some(flag["--name=".len()..].to_string());
                    continue;
                }
                _ if flag.starts_with('-') => {
                    return Err(ParseError::UnknownFlag(flag.to_string()));
                }
                _ => {}
            }
        }
        paths.push(PathBuf::from(arg));
    }

    let name = name
        .map(|name| name.trim().to_string())
        .filter(|name| !name.is_empty());
    Ok(ParsedArgs::Open { add, name, paths })
}

/// Resolve a user-supplied path against `cwd`. Relative paths and `.` / `..`
/// are normalized so the canonical form handed to the app is stable
/// regardless of where the shell was when invoking the CLI.
fn resolve_input_path(input: &Path, cwd: &Path) -> PathBuf {
    if input.is_absolute() {
        input.to_path_buf()
    } else {
        cwd.join(input)
    }
}

/// What the CLI asks the app to open: canonical folders and markdown files,
/// and whether files join the open virtual workspace (`--add`) or start a
/// new one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LaunchRequest {
    pub add: bool,
    /// `--name`: names the virtual workspace (or picks it, with `--add`).
    pub name: Option<String>,
    pub paths: Vec<PathBuf>,
}

/// Trait boundary between the CLI's decision logic and the actual process
/// spawn. Lets tests observe exactly what would be handed to the app
/// without requiring Writer to be installed.
pub trait Launcher {
    /// Launch the Writer app. `request` is `None` for the no-arg case.
    fn launch(&self, request: Option<&LaunchRequest>) -> Result<(), LaunchError>;
}

#[derive(Debug)]
pub enum LaunchError {
    AppNotFound(String),
    Io(std::io::Error),
}

impl std::fmt::Display for LaunchError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::AppNotFound(msg) => write!(f, "{msg}"),
            Self::Io(err) => write!(f, "could not launch Writer: {err}"),
        }
    }
}

impl From<std::io::Error> for LaunchError {
    fn from(err: std::io::Error) -> Self {
        Self::Io(err)
    }
}

/// Default launcher: hands the request to the OS-specific entrypoint.
pub struct SystemLauncher;

impl Launcher for SystemLauncher {
    fn launch(&self, request: Option<&LaunchRequest>) -> Result<(), LaunchError> {
        launch_system(request)
    }
}

/// The `writer://open` link macOS hands the app. `open -a Writer <file>`
/// would arrive like a Finder open, which joins the open virtual workspace;
/// the link carries the CLI's mode so the app can tell them apart.
pub fn open_link(request: &LaunchRequest) -> String {
    let mut url = tauri::Url::parse("writer://open").expect("static URL parses");
    {
        let mut query = url.query_pairs_mut();
        query.append_pair("mode", if request.add { "add" } else { "new" });
        if let Some(name) = &request.name {
            query.append_pair("name", name);
        }
        for path in &request.paths {
            query.append_pair("path", &path.to_string_lossy());
        }
    }
    url.to_string()
}

#[cfg(target_os = "macos")]
fn launch_system(request: Option<&LaunchRequest>) -> Result<(), LaunchError> {
    use std::process::Command;

    let app = std::env::var_os("WRITER_APP_PATH").unwrap_or_else(|| "Writer".into());
    let mut cmd = Command::new("open");
    // `-a` keeps the link going to this app copy even when another build
    // also handles `writer://`.
    cmd.arg("-a").arg(app);
    if let Some(request) = request {
        cmd.arg(open_link(request));
    }

    let status = cmd.status()?;
    if !status.success() {
        return Err(LaunchError::AppNotFound(
            "Writer is not installed. Install it from the DMG or set WRITER_APP_PATH.".into(),
        ));
    }
    Ok(())
}

#[cfg(not(target_os = "macos"))]
fn launch_system(request: Option<&LaunchRequest>) -> Result<(), LaunchError> {
    use std::process::Command;

    let program = std::env::var_os("WRITER_APP_PATH").unwrap_or_else(|| {
        if cfg!(target_os = "windows") {
            "writer.exe".into()
        } else {
            "writer-desktop".into()
        }
    });

    let mut cmd = Command::new(&program);
    if let Some(request) = request {
        cmd.arg(if request.add { "--add" } else { "--new" });
        if let Some(name) = &request.name {
            cmd.arg("--name").arg(name);
        }
        cmd.args(&request.paths);
    }

    match cmd.spawn() {
        Ok(_) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            Err(LaunchError::AppNotFound(format!(
                "could not find the Writer binary ({}). Install Writer or set WRITER_APP_PATH.",
                program.to_string_lossy()
            )))
        }
        Err(err) => Err(err.into()),
    }
}

/// Entry point for both the binary and integration tests.
pub fn run<L: Launcher>(argv: Vec<OsString>, cwd: &Path, launcher: &L) -> ExitCode {
    match parse_args(&argv) {
        Ok(ParsedArgs::Help) => {
            println!("{USAGE}");
            ExitCode::from(EXIT_SUCCESS)
        }
        Ok(ParsedArgs::Version) => {
            println!("writer {VERSION}");
            ExitCode::from(EXIT_SUCCESS)
        }
        Ok(ParsedArgs::Open { add, name, paths }) => run_open(add, name, paths, cwd, launcher),
        Err(err) => {
            fail_usage(err);
            ExitCode::from(EXIT_USAGE)
        }
    }
}

fn run_open<L: Launcher>(
    add: bool,
    name: Option<String>,
    paths: Vec<PathBuf>,
    cwd: &Path,
    launcher: &L,
) -> ExitCode {
    let mut targets = Vec::new();
    for input in paths {
        let resolved = resolve_input_path(&input, cwd);
        match open_target::validate_and_resolve(&resolved) {
            Ok(payload) => targets.push(canonical_target(&payload)),
            Err(err) => {
                fail_runtime(&err);
                return ExitCode::from(EXIT_RUNTIME);
            }
        }
    }

    let request = (!targets.is_empty()).then_some(LaunchRequest {
        add,
        name,
        paths: targets,
    });
    if let Err(err) = launcher.launch(request.as_ref()) {
        fail_runtime(&err);
        return ExitCode::from(EXIT_RUNTIME);
    }

    ExitCode::from(EXIT_SUCCESS)
}

/// The path the app should receive for one argument: the canonical file for
/// a markdown file, the canonical folder for a directory.
fn canonical_target(payload: &PendingOpenPayload) -> PathBuf {
    payload
        .file
        .as_deref()
        .or(payload.workspace.as_deref())
        .or(payload.manifest.as_deref())
        .map(PathBuf::from)
        .expect("classify always sets one of file, workspace or manifest")
}

fn fail_usage(err: ParseError) {
    eprintln!("writer: {err}");
    eprintln!();
    eprint!("{USAGE}");
}

fn fail_runtime(err: &dyn std::fmt::Display) {
    eprintln!("writer: {err}");
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::fs;
    use tempfile::tempdir;

    struct FakeLauncher {
        calls: RefCell<Vec<Option<LaunchRequest>>>,
        fail: Option<LaunchError>,
    }

    impl FakeLauncher {
        fn new() -> Self {
            Self {
                calls: RefCell::new(Vec::new()),
                fail: None,
            }
        }

        fn failing(err: LaunchError) -> Self {
            Self {
                calls: RefCell::new(Vec::new()),
                fail: Some(err),
            }
        }
    }

    impl Launcher for FakeLauncher {
        fn launch(&self, request: Option<&LaunchRequest>) -> Result<(), LaunchError> {
            self.calls.borrow_mut().push(request.cloned());
            match &self.fail {
                Some(LaunchError::AppNotFound(msg)) => Err(LaunchError::AppNotFound(msg.clone())),
                Some(LaunchError::Io(err)) => Err(LaunchError::Io(std::io::Error::new(
                    err.kind(),
                    err.to_string(),
                ))),
                None => Ok(()),
            }
        }
    }

    fn argv(parts: &[&str]) -> Vec<OsString> {
        parts.iter().map(OsString::from).collect()
    }

    fn assert_exit(code: ExitCode, expected: u8) {
        assert_eq!(
            format!("{code:?}"),
            format!("{:?}", ExitCode::from(expected))
        );
    }

    #[test]
    fn parse_help_flags() {
        assert_eq!(
            parse_args(&argv(&["writer", "--help"])).unwrap(),
            ParsedArgs::Help
        );
        assert_eq!(
            parse_args(&argv(&["writer", "-h"])).unwrap(),
            ParsedArgs::Help
        );
    }

    #[test]
    fn parse_version_flags() {
        assert_eq!(
            parse_args(&argv(&["writer", "--version"])).unwrap(),
            ParsedArgs::Version
        );
        assert_eq!(
            parse_args(&argv(&["writer", "-V"])).unwrap(),
            ParsedArgs::Version
        );
    }

    #[test]
    fn parse_no_args() {
        assert_eq!(
            parse_args(&argv(&["writer"])).unwrap(),
            ParsedArgs::Open {
                add: false,
                name: None,
                paths: vec![]
            }
        );
    }

    #[test]
    fn parse_several_paths_and_add() {
        assert_eq!(
            parse_args(&argv(&["writer", "a.md", "--add", "b.md"])).unwrap(),
            ParsedArgs::Open {
                add: true,
                name: None,
                paths: vec![PathBuf::from("a.md"), PathBuf::from("b.md")]
            }
        );
        assert_eq!(
            parse_args(&argv(&["writer", "-a", "."])).unwrap(),
            ParsedArgs::Open {
                add: true,
                name: None,
                paths: vec![PathBuf::from(".")]
            }
        );
    }

    #[test]
    fn parse_name_in_both_forms_and_require_a_value() {
        assert_eq!(
            parse_args(&argv(&["writer", "--name", " Release review ", "a.md"])).unwrap(),
            ParsedArgs::Open {
                add: false,
                name: Some("Release review".into()),
                paths: vec![PathBuf::from("a.md")]
            }
        );
        assert_eq!(
            parse_args(&argv(&["writer", "-a", "--name=Plan", "b.md"])).unwrap(),
            ParsedArgs::Open {
                add: true,
                name: Some("Plan".into()),
                paths: vec![PathBuf::from("b.md")]
            }
        );
        assert!(matches!(
            parse_args(&argv(&["writer", "a.md", "--name"])),
            Err(ParseError::MissingValue(_))
        ));
    }

    #[test]
    fn parse_rejects_unknown_flag() {
        assert!(matches!(
            parse_args(&argv(&["writer", "--bogus"])),
            Err(ParseError::UnknownFlag(_))
        ));
    }

    #[test]
    fn run_no_args_launches_with_none() {
        let cwd = tempdir().unwrap();
        let launcher = FakeLauncher::new();
        assert_exit(run(argv(&["writer"]), cwd.path(), &launcher), EXIT_SUCCESS);
        assert_eq!(launcher.calls.borrow().as_slice(), &[None]);
    }

    #[test]
    fn run_passes_canonical_folders_and_files_together() {
        let cwd = tempdir().unwrap();
        let project = cwd.path().join("project");
        fs::create_dir(&project).unwrap();
        let a = cwd.path().join("a.md");
        let b = cwd.path().join("b.md");
        fs::write(&a, "").unwrap();
        fs::write(&b, "").unwrap();

        let launcher = FakeLauncher::new();
        let _ = run(
            argv(&["writer", "a.md", "project", "b.md"]),
            cwd.path(),
            &launcher,
        );

        let calls = launcher.calls.borrow();
        assert_eq!(
            calls.as_slice(),
            &[Some(LaunchRequest {
                add: false,
                name: None,
                paths: vec![
                    a.canonicalize().unwrap(),
                    project.canonicalize().unwrap(),
                    b.canonicalize().unwrap()
                ],
            })]
        );
    }

    #[test]
    fn run_add_marks_the_request() {
        let cwd = tempdir().unwrap();
        fs::write(cwd.path().join("note.md"), "").unwrap();
        let launcher = FakeLauncher::new();
        let _ = run(argv(&["writer", "--add", "note.md"]), cwd.path(), &launcher);
        assert!(launcher.calls.borrow()[0].as_ref().unwrap().add);
    }

    #[test]
    fn run_unsupported_file_is_runtime_error_without_launch() {
        let cwd = tempdir().unwrap();
        fs::write(cwd.path().join("note.md"), "").unwrap();
        fs::write(cwd.path().join("pic.png"), "").unwrap();

        let launcher = FakeLauncher::new();
        let code = run(
            argv(&["writer", "note.md", "pic.png"]),
            cwd.path(),
            &launcher,
        );
        assert_exit(code, EXIT_RUNTIME);
        assert!(
            launcher.calls.borrow().is_empty(),
            "nothing opens when one path is bad"
        );
    }

    #[test]
    fn run_missing_path_is_runtime_error() {
        let cwd = tempdir().unwrap();
        let launcher = FakeLauncher::new();
        assert_exit(
            run(argv(&["writer", "nope.md"]), cwd.path(), &launcher),
            EXIT_RUNTIME,
        );
        assert!(launcher.calls.borrow().is_empty());
    }

    #[test]
    fn run_bad_flag_is_usage_error() {
        let cwd = tempdir().unwrap();
        let launcher = FakeLauncher::new();
        assert_exit(
            run(argv(&["writer", "--nope"]), cwd.path(), &launcher),
            EXIT_USAGE,
        );
        assert!(launcher.calls.borrow().is_empty());
    }

    #[test]
    fn run_propagates_launcher_failure_as_runtime_error() {
        let cwd = tempdir().unwrap();
        let launcher = FakeLauncher::failing(LaunchError::AppNotFound("nope".into()));
        assert_exit(run(argv(&["writer"]), cwd.path(), &launcher), EXIT_RUNTIME);
    }

    #[test]
    fn open_link_carries_mode_and_every_path() {
        let request = LaunchRequest {
            add: false,
            name: None,
            paths: vec![
                PathBuf::from("/notes/a b.md"),
                PathBuf::from("/notes/c&d.md"),
            ],
        };
        let url = tauri::Url::parse(&open_link(&request)).unwrap();
        assert_eq!(url.scheme(), "writer");
        assert_eq!(url.host_str(), Some("open"));
        let pairs: Vec<(String, String)> = url.query_pairs().into_owned().collect();
        assert_eq!(
            pairs,
            vec![
                ("mode".into(), "new".into()),
                ("path".into(), "/notes/a b.md".into()),
                ("path".into(), "/notes/c&d.md".into()),
            ]
        );
        let add = LaunchRequest {
            add: true,
            ..request.clone()
        };
        assert!(open_link(&add).contains("mode=add"));
        let named = LaunchRequest {
            name: Some("Release review".into()),
            ..request
        };
        let url = tauri::Url::parse(&open_link(&named)).unwrap();
        assert!(url
            .query_pairs()
            .any(|(k, v)| k == "name" && v == "Release review"));
    }

    #[test]
    fn resolve_input_path_joins_relative_against_cwd() {
        let cwd = Path::new("/tmp/work");
        assert_eq!(resolve_input_path(Path::new("foo"), cwd), cwd.join("foo"));
        assert_eq!(
            resolve_input_path(Path::new("/abs/path"), cwd),
            PathBuf::from("/abs/path")
        );
    }
}
