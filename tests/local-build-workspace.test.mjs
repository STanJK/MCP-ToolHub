import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm, symlink, link } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { workspaceOperation, MAX_FILE_BYTES } from "../modules/local-build/workspace.mjs";

async function withFixture(fn) {
  const base = await mkdtemp(path.join(os.tmpdir(), "toolhub-workspace-"));
  const root = path.join(base, "repo");
  const outside = path.join(base, "outside");
  try {
    await mkdir(path.join(root, "src"), { recursive: true });
    await mkdir(outside);
    await writeFile(path.join(root, "src", "main.rs"), "original\r\n");
    await writeFile(path.join(root, "secret.txt"), "private");
    await writeFile(path.join(outside, "victim.txt"), "outside");
    const project = { root, operations: {}, workspace: { read_paths: ["src/"], write_paths: ["src/"] } };
    const invoke = (action, input, p = project) => workspaceOperation({ projectId: "Test", project: p, action, input });
    await fn({ base, root, outside, project, invoke });
  } finally { await rm(base, { recursive: true, force: true }); }
}

test("explicit opt-in, byte-preserving read, pinned replace and conflict", async () => withFixture(async ({ root, project, invoke }) => {
  const input = { path: "src/main.rs" };
  assert.equal((await invoke("read_file", input, { ...project, workspace: undefined })).status, "refused");
  const old = await invoke("read_file", input);
  assert.equal(old.text, "original\r\n");
  assert.match(old.sha256, /^[0-9a-f]{64}$/);
  const next = await invoke("write_file", { ...input, expected_sha256: old.sha256, text: "updated\r\n" });
  assert.equal(next.ok, true);
  assert.equal(await readFile(path.join(root, input.path), "utf8"), "updated\r\n");
  assert.equal((await invoke("write_file", { ...input, expected_sha256: old.sha256, text: "wrong" })).status, "conflict");
  assert.equal((await invoke("write_file", { ...input, text: "wrong" })).status, "refused");
  assert.equal((await invoke("write_file", { ...input, expected_sha256: null, text: "wrong" })).status, "conflict");
  assert.equal(await readFile(path.join(root, input.path), "utf8"), "updated\r\n");
}));

test("create directory and exclusive file, exact path allowlist", async () => withFixture(async ({ project, invoke }) => {
  assert.equal((await invoke("make_directory", { path: "src/nested" })).ok, true);
  assert.equal((await invoke("write_file", { path: "src/nested/new.rs", expected_sha256: null, text: "new" })).ok, true);
  assert.equal((await invoke("read_file", { path: "src/nested/new.rs" })).text, "new");
  assert.equal((await invoke("read_file", { path: "secret.txt" })).status, "refused");
  assert.equal((await invoke("read_file", { path: "src/nested/new.rs" }, { ...project, workspace: { read_paths: ["src/main.rs"] } })).status, "refused");
  assert.equal((await invoke("make_directory", { path: "src/nested" })).status, "conflict");
  assert.equal((await invoke("write_file", { path: "src/missing/new.rs", expected_sha256: null, text: "no" })).status, "not_found");
}));

test("reject traversal, device names, protected paths and oversized or non-UTF8 text", async () => withFixture(async ({ root, invoke }) => {
  for (const requested of ["../outside/victim.txt", "src/../secret.txt", "C:/Windows/a", "C:foo", "/tmp/a", "//server/share/a", "src\\..\\secret.txt", "src/main.rs:stream", "src/NUL.txt", "src/a.", "src/.git/config", "src/.env", "src/a.pem", "src/.cargo/config.toml"]) {
    assert.equal((await invoke("read_file", { path: requested })).status, "refused", requested);
  }
  await writeFile(path.join(root, "src", "binary.rs"), Buffer.from([0xff, 0]));
  assert.equal((await invoke("read_file", { path: "src/binary.rs" })).status, "refused");
  assert.equal((await invoke("write_file", { path: "src/big.rs", expected_sha256: null, text: "a".repeat(MAX_FILE_BYTES + 1) })).status, "refused");
  assert.equal((await invoke("write_file", { path: "src/nul.rs", expected_sha256: null, text: "x\0y" })).status, "refused");
}));

test("deny external junctions, symlinks and hard links", async () => withFixture(async ({ root, outside, invoke }) => {
  await symlink(outside, path.join(root, "src", "external"), process.platform === "win32" ? "junction" : "dir");
  assert.equal((await invoke("read_file", { path: "src/external/victim.txt" })).status, "refused");
  assert.equal((await invoke("write_file", { path: "src/external/new.rs", expected_sha256: null, text: "no" })).status, "refused");
  await link(path.join(outside, "victim.txt"), path.join(root, "src", "linked.rs"));
  assert.equal((await invoke("read_file", { path: "src/linked.rs" })).status, "refused");
  assert.equal(await readFile(path.join(outside, "victim.txt"), "utf8"), "outside");
}));

test("MCP module exposes workspace actions and refuses writes during a running job", async () => withFixture(async ({ base, project }) => {
  const configPath = path.join(base, "config.json");
  project.operations = { wait: { program: process.execPath, args: ["-e", "setTimeout(()=>{},5000)"] } };
  await writeFile(configPath, JSON.stringify({ version: 1, projects: { Test: project } }));
  const create = (await import("../modules/local-build/index.mjs")).default;
  const module = await create({ moduleId: "local-build", configPath });
  const descriptor = await module.describe();
  for (const id of ["read_file", "write_file", "make_directory"]) assert.ok(descriptor.actions.some(a => a.id === id));
  const run = await module.invoke("run", { project: "Test", operation: "wait" });
  assert.equal(run.status, "running");
  try {
    assert.equal((await module.invoke("write_file", { project: "Test", path: "src/new.rs", expected_sha256: null, text: "no" })).status, "busy");
    assert.equal((await module.invoke("read_file", { project: "Test", path: "src/main.rs" })).status, "busy");
  } finally {
    await module.invoke("cancel_run", { run_id: run.run_id });
    for (let i = 0; i < 200; i++) {
      if (!["running","cancelling","cancel_failed","starting"].includes((await module.invoke("get_run", {run_id: run.run_id})).status)) break;
      await new Promise(r => setTimeout(r, 20));
    }
  }
  assert.equal((await module.invoke("read_file", { project: "Test", path: "src/main.rs" })).ok, true);
}));
