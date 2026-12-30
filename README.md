# pi-bwrap-sandbox

A default-deny `bubblewrap` (`bwrap`) security sandbox extension for [Pi](https://github.com/earendil-works/pi). It confines built-in file tools (`read`, `write`, `edit`, `grep`, `find`, `ls`), `bash` execution, and third-party extension/MCP tool calls to the active project directory.

## What It Protects

- **Host files and credentials outside the project**: `$HOME`, dotfiles, environment secrets, and Pi's own provider credentials (`auth.json`) remain inaccessible, including against symlink escapes.
- **Shared build and dependency caches**: prevents cross-project cache poisoning and metadata leaks via per-project cache directories.
- **Unauthorized extension and MCP tools**: blocks every non-built-in tool unless explicitly allowed by declarative rules (including tools registered directly by extensions, which `--no-mcp` does not block).
- **Git worktrees**: exposes only the linked worktree's `.git` metadata (read-only by default), never the main working tree.

## Defense Layers

1. **Startup flags**: run Pi with `--no-approve --no-context-files` so untrusted project configs, extensions, and ancestor context files are not loaded before the sandbox activates.
2. **Default-deny tool policy**: allows only the 7 built-in tools by default; all other tools are blocked unless matched by `extraTools`.
3. **Built-in file tool isolation**: enforces canonical path checks (`realpath`, `O_NOFOLLOW`, `lstat`-only traversal) on `read`, `write`, `edit`, `find`, and `ls`, and runs `grep` (`rg`) inside `bwrap` so all tools share one filesystem boundary.
4. **Kernel-level `bwrap` sandbox**: isolates `bash` and `grep` with `--unshare-all` (plus `--share-net` only when `network: true`; under `uid=0` in containers where nested user namespaces cannot mount `/proc`, falls back to explicit PID/IPC/UTS/cgroup/net unsharing), `--cap-drop ALL`, `--clearenv`, `--die-with-parent`, `--new-session`, a fresh `/proc`, a blanked `$HOME` tmpfs, read-only system mounts with sensitive `/etc` masking, and a single read-write bind mount for the active project directory.

## Requirements

- Linux with [`bubblewrap`](https://github.com/containers/bubblewrap) (`bwrap`) available on `PATH`
- Node.js `>= 22.19.0`
- Pi launched with `--no-approve --no-context-files` so untrusted project configs, extensions, and parent context files are not loaded before the sandbox activates

## Installation

> **Fail-open caveat:** When an extension is configured as an unpinned `npm:` package in Pi's `settings.json`, Pi logs a warning and continues without the extension if loading or fetching fails.

For reliable enforcement, use one of the following approaches:

1. **Pin and pre-install:** Install a specific version first (`pi install npm:pi-bwrap-sandbox@x.y.z`) and keep the exact version pinned in `settings.json`.
2. **Explicit local path:** Load the installed extension directly with `-e <local-path>` so startup fails immediately if the extension is missing.

## Configuration

Create `$PI_CODING_AGENT_DIR/bwrap-sandbox.json`. If `bwrap` is missing, the config file is missing or invalid, or the project root cannot be resolved, all tool calls are blocked (fail-closed).

```json
{
    "network": false,
    "writableGitWorktree": false,
    "roBind": ["/path/to/toolchain"],
    "denyHostPaths": ["/path/to/private-dir"],
    "cacheRoot": "/path/to/sandbox-cache",
    "envAllowlist": ["PATH", "LANG", "LC_ALL", "TERM"],
    "denyProjectGlobs": [".env", ".env.*"],
    "extraTools": {
        "search_docs": {
            "allow": true
        },
        "delegate_task": {
            "allowWhere": {
                "mode": ["readonly"]
            },
            "override": {
                "target.profile": "sandboxed"
            },
            "denyFields": ["target.environment"]
        }
    }
}
```

### Keys

- `network` (`boolean`, default `false`): Allow network access inside `bwrap` when `true`.
- `writableGitWorktree` (`boolean`, default `false`): Mount linked git worktree metadata directories read-write (`--bind`) instead of read-only (`--ro-bind`) so `git add` and `git commit` work inside linked worktrees. Only enable if you accept the risk that the sandbox can modify the main repository's `.git/config` (e.g., `core.fsmonitor`, `core.sshCommand`) or `.git/hooks/*`, which execute during subsequent host `git` commands.
- `roBind` (`string[]`, default `[]`): Absolute paths (or `~/...`) mounted read-only inside the sandbox.
- `denyHostPaths` (`string[]`, default `[]`): Host paths always blocked from built-in file tools and masked if nested under the project root (in addition to `$PI_CODING_AGENT_DIR`).
- `cacheRoot` (`string`, optional): Root directory under which per-project isolated writable cache directories (`<cacheRoot>/<project-hash>/{cargo,npm,sccache,xdg}`) are created and injected via `CARGO_HOME`, `npm_config_cache`, `SCCACHE_DIR`, and `XDG_CACHE_HOME`. The parent `cacheRoot` is never mounted.
- `envAllowlist` (`string[]`, default `[]`): Environment variable names forwarded into `bwrap` after `--clearenv`.
- `denyProjectGlobs` (`string[]`, default `[]`): Project-relative glob patterns denied inside the project directory.
- `extraTools` (`object`, default `{}`): Declarative rules for non-built-in tools. All non-built-in tools are denied unless listed here. Each rule supports:
    - `allow`: `true` or `false` (`false` cannot be combined with constraints)
    - `allowWhere`: map of dot-paths to an allowed scalar or non-empty scalar array
    - `denyFields`: dot-paths that must not be present in tool arguments
    - `override`: map of dot-paths forcefully set before execution

    Allowed rules are evaluated in order: `denyFields` → `allowWhere` → `override`.

## License

Dual-licensed under [Apache-2.0](LICENSE-APACHE) OR [MIT](LICENSE-MIT).
