// Explicitly opted-in, bounded UTF-8 workspace operations. No shell or path
// supplied by the caller is ever used as a command. This is a tool boundary,
// NOT an OS sandbox against hostile local processes or code run by a build.
import { lstat, realpath, open, rename, unlink, mkdir, link } from "node:fs/promises";
import { constants } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";

export const MAX_FILE_BYTES = 512 * 1024;
const sha = bytes => createHash("sha256").update(bytes).digest("hex");

class Refusal extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const refuse = message => { throw new Refusal("refused", message); };

function segments(value, directoryRule = false) {
  if (typeof value !== "string" || value.length === 0 || value.length > 512) refuse("Invalid workspace relative path");
  const v = directoryRule && value.endsWith("/") ? value.slice(0, -1) : value;
  const parts = v.split("/");
  for (const part of parts) {
    // Portable deliberately restricted names: no ADS, device paths, traversal,
    // Windows aliases via trailing dots/spaces, or backslash separators.
    if (!/^[A-Za-z0-9_.-]+$/.test(part) || part === "." || part === ".." ||
        part.endsWith(".") || part.length > 128 ||
        /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part)) {
      refuse("Unsupported workspace path segment");
    }
    if (/^(?:\.git|\.hg|\.svn|\.ssh|\.env(?:\..*)?|node_modules|target|\.cargo|\.npmrc|\.toolhub)$/i.test(part) ||
        /^(?:credentials\.json|toolhub\.local\.yaml|.+\.local\.yaml)$/i.test(part) ||
        /\.(?:pem|key|pfx|p12)$/i.test(part)) {
      refuse("Protected workspace path");
    }
  }
  return parts;
}
function policy(project, requested, mode) {
  const rules = project.workspace?.[mode + "_paths"];
  if (!Array.isArray(rules) || rules.length === 0 || rules.length > 128) refuse("Workspace capability not enabled");
  const parts = segments(requested);
  const fold = s => process.platform === "win32" ? s.toLowerCase() : s;
  const p = fold(parts.join("/"));
  // A rule ending in slash authorizes that directory and descendants.
  // Without slash it authorizes exactly one path.
  let allowed = false;
  for (const rule of rules) {
    const r = fold(segments(rule, true).join("/"));
    if (p === r || (rule.endsWith("/") && p.startsWith(r + "/"))) allowed = true;
  }
  if (!allowed) refuse("Path outside explicit workspace allowlist");
  return parts;
}
function isInside(root, target) {
  const rel = path.relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}
async function resolve(project, requested, mode) {
  const parts = policy(project, requested, mode);
  const root = await realpath(project.root);
  let target = root;
  let stat;
  for (let i = 0; i < parts.length; i++) {
    target = path.join(target, parts[i]);
    try {
      stat = await lstat(target);
    } catch (e) {
      if (e?.code === "ENOENT" && i === parts.length - 1) return { root, target, stat: null };
      throw e;
    }
    if (stat.isSymbolicLink()) refuse("Symbolic links and junctions are not admitted");
    const resolved = await realpath(target);
    if (!isInside(root, resolved) || path.relative(target, resolved) !== "") refuse("Workspace path alias or escape");
    if (i < parts.length - 1 && !stat.isDirectory()) refuse("Parent is not a directory");
  }
  return { root, target, stat };
}

function regular(stat) {
  if (!stat) throw new Refusal("not_found", "Workspace file does not exist");
  if (!stat.isFile() || stat.nlink !== 1) refuse("Only non-linked regular files are admitted");
  if (stat.size > MAX_FILE_BYTES) refuse("Workspace file exceeds byte budget");
}

async function readBytes(target, expectedStat) {
  regular(expectedStat);
  const handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const before = await handle.stat();
    regular(before);
    if (before.dev !== expectedStat.dev || before.ino !== expectedStat.ino) refuse("Workspace file changed during resolution");
    const buf = Buffer.alloc(MAX_FILE_BYTES + 1);
    let size = 0;
    while (size < buf.length) {
      const { bytesRead } = await handle.read(buf, size, buf.length - size, size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    const after = await handle.stat();
    if (size > MAX_FILE_BYTES) refuse("Workspace file exceeds byte budget");
    if (before.size !== size || after.size !== size || after.mtimeMs !== before.mtimeMs ||
        before.ctimeMs !== after.ctimeMs) throw new Refusal("conflict", "Workspace file changed during read");
    return buf.subarray(0, size);
  } finally {
    await handle.close();
  }
}

function decode(bytes) {
  const text = bytes.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(bytes) || text.includes("\0")) refuse("Only valid UTF-8 text files are admitted");
  return text;
}
function encode(text) {
  if (typeof text !== "string" || text.includes("\0") || text.length > MAX_FILE_BYTES) refuse("Invalid workspace text or byte budget");
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length > MAX_FILE_BYTES || bytes.toString("utf8") !== text) refuse("Invalid workspace UTF-8 or byte budget");
  return bytes;
}
async function checkPin(project, requested, expected) {
  const current = await resolve(project, requested, "write");
  if (expected === null) {
    if (current.stat !== null) throw new Refusal("conflict", "File already exists");
  } else {
    if (typeof expected !== "string" || !/^[0-9a-f]{64}$/.test(expected)) refuse("Expected SHA-256 or explicit null is required");
    if (!current.stat) throw new Refusal("conflict", "File no longer exists");
    const bytes = await readBytes(current.target, current.stat);
    decode(bytes);
    if (sha(bytes) !== expected) throw new Refusal("conflict", "Workspace file pin changed");
  }
  return current;
}

export async function workspaceOperation({ projectId, project, action, input }) {
  const base = { project: projectId, path: input.path };
  try {
    if (action === "read_file") {
      const found = await resolve(project, input.path, "read");
      const bytes = await readBytes(found.target, found.stat);
      return { ...base, ok: true, status: "completed", text: decode(bytes), sha256: sha(bytes), bytes: bytes.length };
    }
    if (action === "make_directory") {
      const found = await resolve(project, input.path, "write");
      if (found.stat !== null) throw new Refusal("conflict", "Path already exists");
      await mkdir(found.target);
      return { ...base, ok: true, status: "completed" };
    }
    if (action !== "write_file") refuse("Unknown workspace operation");
    const bytes = encode(input.text);
    const current = await checkPin(project, input.path, input.expected_sha256);
    const temp = path.join(path.dirname(current.target), ".toolhub-write-" + randomUUID());
    let created = false;
    try {
      const handle = await open(temp, "wx", current.stat ? (current.stat.mode & 0o777) : 0o600);
      created = true;
      try {
        await handle.writeFile(bytes);
        await handle.sync();
      } finally {
        await handle.close();
      }
      const rechecked = await checkPin(project, input.path, input.expected_sha256);
      if (current.target !== rechecked.target || current.root !== rechecked.root) refuse("Workspace target changed");
      if (input.expected_sha256 === null) {
        // Atomic publication without replacing an existing path.
        await link(temp, current.target);
      } else {
        // Same-directory replacement, preserving the existing content on errors
        // before rename. Do not use a non-atomic delete/recreate fallback.
        await rename(temp, current.target);
        created = false;
      }
      return { ...base, ok: true, status: "completed", sha256: sha(bytes), bytes: bytes.length };
    } finally {
      if (created) await unlink(temp).catch(() => {});
    }
  } catch (error) {
    return { ...base, ok: false,
      status: error instanceof Refusal ? error.status : error?.code === "ENOENT" ? "not_found" : error?.code === "EEXIST" ? "conflict" : "failed",
      message: error instanceof Refusal ? error.message : "Workspace filesystem operation failed" };
  }
}
