# MCP-ToolHub

A small local MCP capability broker for exposing selected workstation capabilities without turning the machine into a general-purpose remote shell. Current modules cover fixed local build operations, local MCP integrations for JLCEDA Pro, IDA Pro, JADX and project-scoped Chrome DevTools, plus a remote Streamable HTTP MCP proxy with fixed local routing/authentication.

## Architecture

```text
ChatGPT / Codex
        |
        v
OpenAI Secure MCP Tunnel
        |
        v
official openai/tunnel-client
        | stdio MCP
        v
MCP-ToolHub Core
        |
        +---------------+---------------+---------------+---------------+---------------+
        |               |               |               |               |               |
        v               v               v               v               v               v
   Local Build      JLCEDA Pro       IDA Pro          JADX        Chrome MCP      Remote MCP
        |               |               |               |               |               |
 fixed project +   lceda-pro MCP   ida-pro-mcp    local HTTP    project profile   HTTPS + static
 fixed operation        |            stdio        MCP facade   + DevTools stdio      routing
        |               v               |               |               |               |
        v          JLCEDA editor        v               v               v               v
 local toolchain                    IDA GUI         JADX GUI       Chrome        remote server
```

The tunnel layer is not reimplemented here. MCP-ToolHub uses OpenAI's official `openai/tunnel-client`.

## Requirements

- Node.js 20+
- npm
- Windows PowerShell 5.1+ or PowerShell 7+ for helper scripts
- an OpenAI Secure MCP Tunnel ID and runtime API key when using Tunnel

## Configuration

There are two local configuration layers.

### 1. ToolHub config

Copy:

```powershell
Copy-Item .\toolhub.example.yaml .\toolhub.local.yaml
```

Example:

```yaml
version: 1

tunnel:
  name: main
  id: tunnel_0123456789abcdef0123456789abcdef
  raw_key: sk-replace-me

modules:
  local-build:
    enabled: true
    config: ./modules/local-build/local-build.local.yaml
```

`toolhub.local.yaml` is gitignored. For v0.1 the raw runtime key is intentionally stored directly in this local file; a credential provider can replace this later.

### 2. Local Build bridge

Copy:

```powershell
Copy-Item .\modules\local-build\local-build.example.yaml .\modules\local-build\local-build.local.yaml
```

Example:

```yaml
version: 1

defaults:
  timeout_ms: 900000
  max_output_kb: 1024

projects:
  HalluCine:
    description: HalluCine workspace
    root: 'C:\STanJK\Development\HalluCine'

    operations:
      check:
        program: cargo.exe
        args:
          - check
          - --workspace

      build:
        program: cargo.exe
        args:
          - build
          - --workspace

      frontend-build:
        cwd: app\gui
        program: npm.cmd
        args:
          - run
          - build
```

`operations` is the allowlist. If an operation is not present, it cannot be requested remotely.

### Cargo locked verification

The default Cargo examples use `--locked`:

```text
cargo check --workspace --locked
cargo build --workspace --locked
cargo test  --workspace --locked
```

These operations are verification capabilities: if `Cargo.toml` and `Cargo.lock` disagree, Cargo fails instead of rewriting the local lockfile.

### Safe generated-state synchronization

Local Build also supports one narrow builtin:

```yaml
git-sync-generated:
  description: Safely replace a locally dirty Cargo.lock with an incoming origin/main Cargo.lock and fast-forward
  builtin: git-sync-generated
```

This is not a general Git reset/restore capability. It is hard-coded to `Cargo.lock`, `main`, and `origin/main`, and fails closed unless all of these are true:

1. `git fetch origin` succeeds.
2. The current branch is exactly `main`.
3. There are no staged changes.
4. The complete visible worktree change set is exactly one unstaged `Cargo.lock` modification.
5. `origin/main` is a fast-forward descendant of local `HEAD`.
6. `HEAD..origin/main` contains an incoming `Cargo.lock` change.

Only then does it restore the local `Cargo.lock` from `HEAD`, fast-forward to `origin/main`, and require the final `git status --porcelain` to be clean.


Remote callers cannot provide executable paths, argv, cwd, shell text, project roots, or arbitrary environment variables.

Local Build always launches configured operations with:

```text
spawn(program, args, { shell: false })
```

An optional operation `cwd` must be relative and must resolve inside the configured project root.

### Output retention

`max_output_kb` is enforced independently for stdout and stderr using UTF-8 byte counts. If a stream exceeds the configured limit, Local Build keeps the **tail** of that stream and reports the truncation explicitly.

A run result includes:

```json
{
  "stdout": "...",
  "stdout_truncated": false,
  "stdout_bytes_seen": 128,
  "stdout_bytes_returned": 128,
  "stderr": "...",
  "stderr_truncated": false,
  "stderr_bytes_seen": 0,
  "stderr_bytes_returned": 0
}
```

When `stdout_truncated` or `stderr_truncated` is `true`, the corresponding text is only the retained tail rather than the complete stream.

## Local Build MCP tools

The module exposes:

- `local_build_list_projects`
- `local_build_list_operations`
- `local_build_list_directory`
- `local_build_run`
- `local_build_get_run`
- `local_build_list_runs`
- `local_build_cancel_run`

### Workspace directory browsing

`local_build_list_directory` lists one directory inside a configured Local Build project root. It is intended for browsing real local workspace structure, including Git-ignored asset directories, without exposing arbitrary filesystem access or file contents.

Example:

```json
{
  "project": "To-Serve",
  "path": "assets/quarry"
}
```

The path is workspace-relative only. Absolute paths are refused, lexical traversal outside the project root is refused, and the target is checked again through `realpath` so symlinks or Windows junctions cannot be used to escape the real project root.

The action is read-only and non-recursive. It returns only lightweight entry metadata, sorts directories before files with stable case-insensitive name ordering, and returns at most 500 entries with `truncated: true` when the directory is larger. It never returns file contents, absolute paths, ACL/owner metadata, or shell output.

Directory listing is a direct metadata query. It does not spawn a child process, create a `run_id`, or participate in the per-project active run lock, so it remains available while a build/test operation is running.

`local_build_run` starts a configured operation and returns immediately with a `run_id`:

```json
{
  "ok": true,
  "run_id": "run_...",
  "status": "running",
  "project": "HalluCine",
  "operation": "cargo-build"
}
```

Long-running work is polled separately:

```json
{
  "run_id": "run_..."
}
```

with `local_build_get_run`. This keeps the local process lifecycle independent from any individual Tunnel request deadline.

At most one active job may exist per project. A busy response includes the current `active_run_id`.

On Windows, `local_build_cancel_run` uses `taskkill /PID <pid> /T /F` so the process tree is terminated rather than only the immediate parent process.

## Local setup

```powershell
git clone https://github.com/STanJK/MCP-ToolHub.git
cd MCP-ToolHub
npm install

Copy-Item .\toolhub.example.yaml .\toolhub.local.yaml
Copy-Item .\modules\local-build\local-build.example.yaml .\modules\local-build\local-build.local.yaml

notepad .\toolhub.local.yaml
notepad .\modules\local-build\local-build.local.yaml
```

For local stdio MCP testing:

```powershell
npx @modelcontextprotocol/inspector node .\src\index.mjs
```

## STanJK PC Control Center

ToolHub targets the current **CC Module Spec v1 / CC Pipe Protocol v1**.

The integration keeps the original ToolHub backend authoritative:

```text
CC static host + opaque HTTP proxy
        |
        v
\\.\pipe\STanJK-CC-toolhub
        |
        v
mcp-toolhub-gui-host.exe
```

The same React frontend now supports two transports:

- standalone Tauri: existing `invoke(...)`;
- CC static hosting: same-origin `/api/modules/toolhub/*` through the persistent pipe.

The same backend executable supports:

```text
mcp-toolhub-gui-host.exe
mcp-toolhub-gui-host.exe -bootstrap
mcp-toolhub-gui-host.exe --cc-backend --bootstrap
```

Build the CC-ready package:

```powershell
npm run cc:build
```

This stages the original release backend at `bin/mcp-toolhub-gui-host.exe` and builds the static frontend at `app/gui/dist/index.html`.

The existing `run-tunnel.ps1`, standalone GUI, and DSH `--local` modes remain supported.

See [docs/CONTROL_CENTER.md](docs/CONTROL_CENTER.md).

## Local mode / DeepSeek Harness

ToolHub can run directly as a local stdio MCP server without OpenAI Secure MCP Tunnel:

```powershell
npm run start:local
```

or equivalently:

```powershell
node .\src\index.mjs --local
```

`--local` is a runtime override. It deliberately bypasses validation of the `tunnel` block while keeping the same module registry and Local Build allowlists. Existing tunnel-mode configuration remains valid and unchanged.

This is the preferred integration for a local DeepSeek Harness (DSH) process: DSH owns the stdio child lifecycle, ToolHub owns the capability policy, and no OpenAI control-plane connection is required for local tool calls.

Example DSH `cordis.patch.yml` entry:

```yaml
- insert:
    - id: mcp-toolhub-local
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: toolhub
        transport: stdio
        command: node
        args:
          - 'C:/STanJK/Development/MCP-ToolHub/src/index.mjs'
          - --local
        cwd: 'C:/STanJK/Development/MCP-ToolHub'
        env:
          TOOLHUB_CONFIG: 'C:/STanJK/Development/MCP-ToolHub/toolhub.local.yaml'
```

With `serverName: toolhub`, DSH exposes ToolHub actions as `mcp__toolhub__<tool>`.

### DSH_Test Local Build target

The Local Build example includes a Rust validation project:

```text
C:\STanJK\AIWorkspace\DSH\DSH_Test
```

Allowlisted operations:

```text
cargo-init
git-status
cargo-check
cargo-build
cargo-test
```

`cargo-init` is the restricted `cargo-init-rust` builtin. It refuses to overwrite an existing `Cargo.toml`, then runs a fixed Rust binary initialization followed by `cargo generate-lockfile --offline`. This makes a fresh project immediately compatible with the locked check/build/test operations without exposing arbitrary Cargo arguments.

The Cargo operations use `--workspace --locked`, so DSH can exercise the normal ToolHub build path without receiving arbitrary command execution.

To merge this project into the gitignored local runtime config without replacing the other registered projects:

```powershell
npm run setup:dsh-test
```

Override the default project root when needed:

```powershell
$env:DSH_TEST_ROOT = 'C:\path\to\DSH_Test'
npm run setup:dsh-test
```

## Local Build project: RA3MCP

RA3MCP is wired directly to the underlying CMake / Cargo toolchains rather than through `Build.ps1`, `Test.ps1`, or `Stage.ps1`.

Project root:

```text
C:\STanJK\Development\RA3MCP
```

Current fixed operations:

```text
git-status
git-pull
git-sync-generated

native-configure
native-build
native-test

cargo-check
cargo-build
cargo-test
```

Native configuration uses the Visual Studio 2026 bundled CMake:

```text
C:\Program Files\Microsoft Visual Studio\18\Community\Common7\IDE\CommonExtensions\Microsoft\CMake\CMake\bin\cmake.exe
```

with generator:

```text
Visual Studio 18 2026
Win32
```

The native sequence is equivalent to:

```text
cmake -S . -B build/win32
      -G "Visual Studio 18 2026"
      -A Win32
      -DMINHOOK_DIR:PATH=C:/STanJK/Development/RA3MCP/third_party/minhook
      -DRA3_BUILD_BRIDGE=ON

cmake --build build/win32 --config Release
ctest --test-dir build/win32 -C Release --output-on-failure
```

The Rust controller uses locked offline verification:

```text
cargo check --locked --offline -p ra3ctl
cargo build --locked --offline -p ra3ctl --release
cargo test  --locked --offline -p ra3ctl
```

`--locked` prevents local dependency-resolution drift; `--offline` prevents ToolHub verification from downloading dependencies.

RA3MCP staging remains outside the normal ToolHub build path for now.
## JLCEDA Pro / 嘉立创 EDA official MCP proxy

ToolHub can aggregate the MCP server built into JLCEDA Pro desktop client V4.1.60+.

```text
ChatGPT
  -> OpenAI Secure MCP Tunnel
  -> MCP-ToolHub
  -> @modelcontextprotocol/client (stdio)
  -> lceda-pro --mcp stdio
  -> JLCEDA Pro local bridge
  -> active editor session
```

ToolHub does not reimplement the editor protocol or JLCEDA WebSocket bridge. It launches the official MCP server as a child process, discovers its tools with `tools/list`, mirrors each upstream JSON input schema, and forwards `tools/call` results as native MCP results.

Create the local module config:

```powershell
Copy-Item .\modules\lceda-pro\lceda-pro.example.yaml .\modules\lceda-pro\lceda-pro.local.yaml
```

Example:

```yaml
version: 1
command: lceda-pro
args:
  - --mcp
  - stdio
allow_tools:
  - '*'
deny_tools: []
```

If the executable is not on PATH, use an absolute path such as:

```yaml
command: 'C:/Program Files/lceda-pro/lceda-pro.exe'
```

Then enable it in `toolhub.local.yaml`:

```yaml
modules:
  local-build:
    enabled: true
    config: ./modules/local-build/local-build.local.yaml

  lceda-pro:
    enabled: true
    config: ./modules/lceda-pro/lceda-pro.local.yaml
```

`allow_tools: ['*']` is an explicit trust decision: it mirrors the complete official MCP surface exposed by the installed JLCEDA Pro version, including editor-changing operations and any generic invocation capability. Replace `*` with exact upstream tool names to narrow the surface, and/or use `deny_tools`.

The upstream tool catalog is discovered when ToolHub starts. After changing the JLCEDA client version or tool policy, restart ToolHub and refresh the ChatGPT connector so the new tool catalog is discovered.
## IDA Pro / mrexodia ida-pro-mcp proxy

ToolHub can also aggregate the GUI MCP bridge from `mrexodia/ida-pro-mcp`.

```text
ChatGPT
  -> OpenAI Secure MCP Tunnel
  -> MCP-ToolHub
  -> ida-pro-mcp --transport stdio
  -> upstream instance auto-discovery
  -> IDA GUI plugin MCP on 127.0.0.1:<port>
  -> current IDB
```

The upstream stdio server already knows how to discover registered IDA GUI instances and proxy MCP requests to them, so ToolHub deliberately does not parse Hex-Rays discovery files or reimplement the IDA HTTP bridge.

Create the local config:

```powershell
Copy-Item .\modules\ida-pro\ida-pro.example.yaml .\modules\ida-pro\ida-pro.local.yaml
```

Example for the local Python environment used during installation:

```yaml
version: 1
command: 'C:/STanJK/Env/Python/3.11.9/Scripts/ida-pro-mcp.exe'
args:
  - --transport
  - stdio
allow_tools:
  - '*'
deny_tools: []
```

Enable it under `modules.ida-pro` in `toolhub.local.yaml`, restart ToolHub, and refresh the ChatGPT connector.

When multiple IDA instances are running, add `--ida-rpc http://127.0.0.1:<port>` to the local args to pin a specific instance. Debugger tools are an upstream opt-in extension and can be selected by pinning an RPC URL containing `?ext=dbg`.

`ida-pro` now exposes only the fixed facade `ida_pro_status`, `ida_pro_discover`, and `ida_pro_call`; the 60+ upstream IDA schemas are discovered only on demand. `allow_tools: ['*']` permits the runtime catalog except ToolHub hard-denies IDAPython execution tools (`py_eval`, `py_exec_file`, and future `py`/`python`-named execution surfaces).

The upstream project currently recommends the official Hex-Rays IDA MCP server for new deployments and describes this GUI-plugin path as transitional. The ToolHub module is intentionally isolated so the upstream implementation can be swapped later.

See `docs/IDA_PRO_MCP.md` for the exact runtime and trust model.
## JADX / 0xdad0 jadx-mcp local proxy

ToolHub integrates the local `0xdad0/jadx-mcp` plugin through a dedicated module rather than `remote-mcp`.

```text
ChatGPT
  -> OpenAI Secure MCP Tunnel
  -> MCP-ToolHub
  -> jadx_mcp_status / discover / call
  -> http://127.0.0.1:8811/mcp
  -> jadx-mcp plugin
  -> JADX GUI
  -> current APK / DEX / JAR
```

The connector-visible surface is fixed:

```text
jadx_mcp_status
jadx_mcp_discover
jadx_mcp_call
```

The module only accepts loopback endpoints and discovers upstream JADX schemas on demand.

Create the local config:

```powershell
Copy-Item .\modules\jadx-mcp\jadx-mcp.example.yaml `
          .\modules\jadx-mcp\jadx-mcp.local.yaml
```

Then enable `modules.jadx-mcp` in `toolhub.local.yaml`.

See `docs/JADX_MCP.md`.


## Chrome DevTools MCP / project-scoped browser profiles

ToolHub wraps the official `chrome-devtools-mcp` server behind a project-scoped
facade:

```text
chrome_mcp_list_projects
chrome_mcp_status
chrome_mcp_start
chrome_mcp_stop
chrome_mcp_discover
chrome_mcp_call
```

Each configured project receives a persistent Chrome user-data directory under:

```text
modules/chrome-mcp/project-profiles/<project-id>
```

ToolHub launches Chrome itself with a project-specific loopback remote-debugging
port and `--user-data-dir`, then starts the upstream MCP server with
`--browser-url`. This deliberately does not use `--autoConnect`, so project
automation cannot silently attach to the normal personal Chrome profile.

The remote caller can choose only a configured project and a permitted upstream
tool. Browser executable, debugging port, profile path, filesystem roots and URL
guardrails remain local static policy.

Create the local config:

```powershell
Copy-Item .\modules\chrome-mcp\chrome-mcp.example.yaml `
          .\modules\chrome-mcp\chrome-mcp.local.yaml
```

Then enable:

```yaml
modules:
  chrome-mcp:
    enabled: true
    config: ./modules/chrome-mcp/chrome-mcp.local.yaml
```

See `docs/CHROME_MCP.md`.


## Remote MCP proxy

`remote-mcp` is a generic forwarding module exposed through a fixed facade:

```text
remote_mcp_status
remote_mcp_discover
remote_mcp_call
```

The preferred configuration is now hierarchical:

```text
provider -> profile -> fixed remote environment
```

For Tencent CloudBase:

```text
CloudBase
  -> sleep-record
  -> edu-pulse-dev
```

Provider-level headers can hold shared account credentials while each profile
fixes its own endpoint/environment. Calls therefore select:

```text
remote_mcp_call(
  provider = cloudbase,
  profile = edu-pulse-dev,
  tool = queryPgDatabase,
  arguments = {...}
)
```

The caller cannot provide the URL, `env_id`, or authentication headers.
Environment routing stays local ToolHub policy. This is required for upstream
tools such as `queryPgDatabase` whose schema does not expose an environment
selector.

Legacy flat `servers:` configs and the old `server=` selector remain accepted
for migration, but new profiles should use `providers -> profiles`.

See `docs/REMOTE_MCP.md`.

## OpenAI Secure MCP Tunnel

Install the official tunnel client release and verify its SHA-256:

```powershell
.\scripts\bootstrap-tunnel.ps1
```

Create the official stdio tunnel-client profile from `toolhub.local.yaml`:

```powershell
.\scripts\init-tunnel.ps1
```

Run it:

```powershell
.\scripts\run-tunnel.ps1
```

The helper scripts read `tunnel.name`, `tunnel.id`, and `tunnel.raw_key` from the local ToolHub YAML. `raw_key` is injected into `CONTROL_PLANE_API_KEY` for the official tunnel client.

## Module API v1

Modules live at:

```text
modules/<module-id>/index.mjs
```

and implement only:

```text
describe()
invoke(action, input, context)
```

Core converts module actions to MCP tools. See `docs/MODULE_API.md` for the exact v1 contract.

## Repository layout

```text
src/
  index.mjs
  core/
    config.mjs
    config-cli.mjs
    modules.mjs
    server.mjs

modules/
  local-build/
    index.mjs
    builtins/
      git-sync-generated.mjs
    local-build.example.yaml
    local-build.local.yaml      # gitignored

  lceda-pro/
    index.mjs
    lceda-pro.example.yaml
    lceda-pro.local.yaml        # gitignored

  ida-pro/
    index.mjs
    ida-pro.example.yaml
    ida-pro.local.yaml          # gitignored

  jadx-mcp/
    index.mjs
    jadx-mcp.example.yaml
    jadx-mcp.local.yaml         # gitignored

  remote-mcp/
    index.mjs
    remote-mcp.example.yaml
    remote-mcp.local.yaml       # gitignored

  chrome-mcp/
    index.mjs
    chrome-mcp.example.yaml
    chrome-mcp.local.yaml       # gitignored
    project-profiles/
      README.md
      <project-id>/             # gitignored persistent browser state

scripts/
  bootstrap-tunnel.ps1
  init-tunnel.ps1
  run-tunnel.ps1

docs/
  ARCHITECTURE.md
  MODULE_API.md
  JLCEDA_MCP.md
  IDA_PRO_MCP.md
  REMOTE_MCP.md
  JADX_MCP.md
  CHROME_MCP.md

toolhub.example.yaml
toolhub.local.yaml              # gitignored
```

## Security direction

The current application boundary is a local declarative allowlist. For stronger isolation later, run ToolHub and `tunnel-client.exe` under a dedicated low-privilege Windows account with NTFS access only to explicitly exposed project roots.

## Upstream

- OpenAI tunnel client: https://github.com/openai/tunnel-client
- OpenAI Secure MCP Tunnel guide: https://developers.openai.com/api/docs/guides/secure-mcp-tunnels
- MCP TypeScript SDK: https://github.com/modelcontextprotocol/typescript-sdk


### Opt-in Local Build workspace text operations (candidate)

A project can opt into workspace access with `workspace.read_paths` and
`workspace.write_paths`. Empty or absent lists refuse access. Rules are exact
portable relative paths, or a directory and descendants when suffixed by `/`.
Only valid UTF-8 regular files up to 512 KiB are admitted. Protected metadata,
credential names, traversal, ADS/device names, links/junctions and hard-linked
files are refused. Use distinct non-overlapping project roots.

- `local_build_read_file(project, path)`: returns exact text and SHA-256.
- `local_build_write_file(project, path, expected_sha256, text)`: existing
  files require the exact old SHA-256; explicit null creates a new file without
  clobbering. Parent directory must exist. Conflicts do not overwrite.
- `local_build_make_directory(project, path)`: create one allowed directory.

No recursive deletion, arbitrary command, path outside the configured root,
or remote permission/config editing is added. Workspace operations serialize
with configured build jobs for the same project. Build/test continues to use
the operator's fixed operation IDs and argv, never caller-supplied commands.
The workspace API is **not a process sandbox**: any build/test of edited code
can execute that code with the service account's permissions, and path checks
cannot defeat a hostile concurrent local filesystem actor. Enable these
capabilities only for explicitly trusted development sessions in a separately
isolated low-privilege execution environment with restricted filesystem,
environment/credentials and network access. Do not rely on these checks for
tenant isolation. Keep build scripts and service configuration outside writable
roots. Review changes before granting execution. Platform-specific NTFS
junction/replacement and real build tests are required before deployment.
