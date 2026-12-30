# pi-bwrap-sandbox Agent Guidelines

## Core Principle

`pi-bwrap-sandbox` is a general-purpose, default-deny security sandbox extension for Pi using `bubblewrap` (`bwrap`). Use strict TypeScript types to keep it minimal, readable, auditable, and fail-closed.

- **Security correctness is paramount**: avoiding over-defense must never weaken isolation at the sandbox, filesystem, or tool-policy boundaries — PID/mount/user namespace isolation, `--cap-drop ALL`, `--clearenv`, `realpath` symlink-escape prevention, default-deny tool enforcement, and fail-closed behavior are non-negotiable.
- **Trust trusted first-party boundaries**: treat internal cross-module typed data flow, Pi SDK contracts (beyond required extension API checks), and operator-authored config intent as trusted first-party. Treat violated internal invariants as fail-fast errors.
- **Validate config and untrusted inputs strictly once at ingress**: parse `bwrap-sandbox.json` into normalized strong types once on load, and validate untrusted model/tool arguments and filesystem paths at the extension boundary.
- **Type-driven elegance over defensive ceremony**: make illegal states unrepresentable with discriminated unions, narrow types, and normalized data instead of weakly typed shadow structs, multi-stage wrappers, or scattered runtime checks.
- **Never harden against hypotheticals**: when a failure mode is speculative or vanishingly unlikely, name the concrete failure, its likelihood, and the defense cost, then stop and let the user decide.

## Hard Prohibitions

### 1. Upstream Dependency Bugs & Missing APIs — Zero Local Workarounds

- **Never work around upstream Pi SDK or dependency defects locally**: no monkey-patching, compatibility shims, SDK wrappers, or retry loops compensating for upstream bugs — use intended public APIs and wait for the upstream fix.
- **Track exclusively in `UPSTREAM_ISSUES.md`**: if a genuine upstream defect or missing API is encountered, log it there (with accepted caveat), mark affected sites with `FIXME(upstream: <pkg> <version>, UPSTREAM_ISSUES.md#<id>)`, and re-check on dependency upgrades.
- **Stop on new hard blockers**: if an unavoidable hard blocker occurs (build/typecheck failure, sandbox bypass, or broken default runtime behavior), stop and report it to the user instead of inventing a local workaround unilaterally.
- **Not an upstream workaround**: legitimate Linux/`bwrap` isolation mechanics (e.g., git worktree metadata detection, `/proc` and `$HOME` masking) and boundary normalization for tool inputs.

### 2. Binding Intentional Non-Goals

Do not re-introduce these rejected over-defense classes under any name:

1. **Speculative rollback & backup engines**: copying project files, config files, or cache directories for speculative rollback or recovery.
2. **Double-confirmation nanny flags & interactive approval popups**: `shouldAllow*` booleans duplicating explicit config, or interactive prompts that punch temporary holes outside `projectRoot` (built-in tools and `bash` must share one hard filesystem boundary).
3. **Mockable single-impl wrapper harnesses**: abstract interfaces, DI containers, or single-implementation wrappers built solely to mock first-party modules in tests.
4. **Heuristic secret scanning & env-value guessing**: scanning trusted local config files for secret patterns or guessing which arbitrary env vars look sensitive — use `--clearenv` with explicit `envAllowlist` instead.
5. **Redundant runtime re-validation**: re-checking already-parsed, strongly typed internal values inside internal helper modules.

### 3. No Backward Compatibility & No Biome/TS-Lint Contortions

- **Do not preserve backward compatibility when changing code**: implement the cleanest idiomatic design directly with strict, explicit semantics (while leaving unrelated public contracts untouched).
- **Never contort idiomatic code to silence Biome or TypeScript**: never replace fail-closed errors or direct invariants with silent fallbacks, dummy strings, `any`, or loose casts; fix the root cause cleanly or justify a narrow `biome-ignore` on the exact line.

## Boundaries & Invariants

- **Four defense layers**: (1) startup flags (`--no-approve --no-context-files`) blocking untrusted project configs/extensions and ancestor context files before hooks run; (2) default-deny tool policy allowing only the 7 built-in tools (`read`, `write`, `edit`, `bash`, `grep`, `find`, `ls`) by default; (3) isolated built-in file tools sharing one hard `projectRoot` boundary with `bash`; (4) kernel-level `bwrap` sandbox for `bash` and `grep`.
- **`bwrap` isolation constraints**: `--unshare-all` (add `--share-net` only when `network: true`), falling back under `uid=0` only when the kernel forbids mounting fresh `/proc` inside a nested user namespace (e.g. LXC/LXCFS) to explicit `--unshare-pid --unshare-ipc --unshare-uts --unshare-cgroup-try` (plus `--unshare-net` when `network: false`), always paired with `--die-with-parent`, `--new-session`, `--cap-drop ALL`, `--clearenv`, fresh `--proc /proc`, `--dev /dev`, `--tmpfs /tmp`, blanked `$HOME` tmpfs, read-only system dirs with sensitive `/etc` masking (`/etc/shadow`, `/etc/gshadow`, `/etc/sudoers`, `/etc/ssl/private`), single RW `--bind` for `projectRoot` (rejecting `/`), and per-project `<cacheRoot>/<hash>` bind without mounting parent `cacheRoot`.
- **Git worktree metadata**: detect linked worktree `.git` metadata directories and mount them `--ro-bind` by default, or `--bind` only when `writableGitWorktree: true`; never mount the main working tree or allow metadata overlapping denied host paths.
- **Built-in file tool invariants**: all 7 overridden tools keep `defaultActive: false`; `read`/`write`/`edit` enforce `realpath` (including dangling symlink resolution), `O_NOFOLLOW`, `deniedHostRoots` (`$PI_CODING_AGENT_DIR` and `denyHostPaths`), and `denyProjectGlobs` (including ancestor dirs); `grep` runs `rg` inside `bwrap` with split stdout/stderr; `find`/`ls` use `lstat`-only traversal without external probing or `fd`.
- **Declarative `extraTools` primitives**: rules support `allow`, `allowWhere`, `denyFields`, and `override` using dot-paths (rejecting `__proto__`/`constructor`/`prototype` and built-in tool names; `allow: false` rejects constraints). Evaluation order for allowed rules: plain-object check → `denyFields` → `allowWhere` → validate and apply `override`.
- **No runtime build step**: Pi loads `./src/index.ts` directly via `pi.extensions` in `package.json`; keep the package runnable on Node.js >= `22.19.0` without a compile/bundle step.
- **Pi peer dependencies**: declare `@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`, `@earendil-works/pi-agent-core`, `@earendil-works/pi-tui`, and `typebox` as optional `"*"` `peerDependencies` (never runtime `dependencies`), pinned in `devDependencies` for type checking.
- **No host-specific paths or orchestrator names**: never hardcode user home directories, host toolchain paths, cache locations, or host/orchestrator tool names in config defaults, source, tests, or docs — all host policy belongs in `$PI_CODING_AGENT_DIR/bwrap-sandbox.json`.
- **Fail-closed everywhere**: missing `bwrap`, missing or invalid config, or unresolvable `projectRoot` must block all tool calls; never fall back silently to unsandboxed execution.
- **TypeScript project scope**: `tsconfig.json` includes `package.json`, `src/**/*`, and `tests/**/*`.

## Style, Testing & Documentation

- **Style**: English only; ESM with `node:` prefixes on built-ins, explicit `.ts` extensions on relative imports, and `import type` / `type` modifiers (`verbatimModuleSyntax`). Follow [biome.json](biome.json) (4-space indent, double quotes, trailing commas, semicolons, LF, line width 100) and [tsconfig.json](tsconfig.json) strict flags (`exactOptionalPropertyTypes`, `noPropertyAccessFromIndexSignature`, `noUncheckedIndexedAccess`). Prefix booleans with predicates (`is`, `can`, `has`, `should`).
- **Testing**: use `node:test` and `node:assert/strict` in `tests/*.test.ts`. Use TDD for non-trivial logic only; test security invariants, edge cases, and failure paths at public boundaries with real temp fixtures and real `bwrap` where applicable. Never write trivial tests, type-excluded states, or mocked first-party domain logic. Never launch `pi` directly in automated checks.
- **Documentation & audience split**: `README.md` is strictly a concise human overview with zero agent instructions — never refer agents to `README.md` for layout, contracts, or workflows. Keep agent-facing guidance in `AGENTS.md` and `UPSTREAM_ISSUES.md` (when needed).

## Verification & Workflows

- `npm run check`: runs `biome check && tsc --noEmit`.
- `npm run fix`: runs `biome check --write --unsafe && tsc --noEmit`.
- `npm test`: runs `node --test tests/*.test.ts`.
- Do not launch `pi` directly during implementation or automated checks.

## Authoring & Maintaining `AGENTS.md` (All Levels)

- **Canonical structure**: keep the heading vocabulary and strict priority order — `# <Scope> Agent Guidelines`, `## Core Principle`, `## Hard Prohibitions`, `## Boundaries & Invariants`, `## Style, Testing & Documentation`, `## Verification & Workflows` (plus this section in root only). Subdirectory `AGENTS.md` files include only delta sections.
- **Zero fluff; earn every line**: concise, scannable rules (bold lead-ins, short bullets). State each rule once; no mega-paragraphs or CLI manuals.
- **Link facts; keep scar-tissue sharp**: never duplicate volatile lists already owned by `package.json`, `biome.json`, or `tsconfig.json` — link to them instead (never to `README.md`). Keep explicit bans, representative counterexamples, and stop/report actions sharp.
- **Three-tier escalation funnel**: (1) enforce mechanically first (TypeScript strict flags, Biome, tests); (2) keep subsystem details local (source comments, subdirectory `AGENTS.md`, `UPSTREAM_ISSUES.md`); (3) add to root `AGENTS.md` only for cross-repo rules that cannot be checked mechanically.
- **Merge or replace, never append-only**: cap counterexamples to 2–3 high-leverage anchors per rule; refine or replace instead of accumulating patch lists.
