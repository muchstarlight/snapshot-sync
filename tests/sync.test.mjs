import test from "node:test";
import assert from "node:assert/strict";
import { SyncEngine, SyncCancelledError } from "../src/engine";
import { sourceIdentity } from "../src/sync-source";
import { VaultIO } from "../src/vault-io";
import { DEFAULT_SETTINGS } from "../src/types";
import { PathFilter } from "../src/ignore";
import { CloudNotFoundError, CloudPreconditionError } from "../src/backend/interface";

globalThis.window = globalThis;
const enc = new TextEncoder();
const dec = new TextDecoder();
const settings = { ...DEFAULT_SETTINGS, enableEncryption: false,
  s3: { ...DEFAULT_SETTINGS.s3, endpoint: "https://example.org", bucket: "a" } };
const other = { ...settings, s3: { ...settings.s3, prefix: "b" } };

function cloud() {
  const objects = new Map();
  let version = 0;
  return {
    objects,
    async getObject(key) {
      if (!objects.has(key)) throw new CloudNotFoundError();
      return objects.get(key);
    },
    async putObject(key, data) {
      const etag = String(++version);
      objects.set(key, { data, etag });
      return { etag };
    },
    async putObjectIfUnchanged(key, data, prev, existed) {
      if (objects.has(key) !== existed || prev !== objects.get(key)?.etag) throw new CloudPreconditionError();
      return this.putObject(key, data);
    },
    async deleteObject(key) { objects.delete(key); },
    async listObjects(prefix) {
      return Array.from(objects.keys()).filter(k => k.startsWith(prefix)).map(key => ({ key }));
    },
  };
}

function vault(notes) {
  const files = new Map();
  const dirs = new Set();
  let ts = 0;
  function write(path, bytes) {
    files.set(path, { bytes, mtime: ++ts });
    while (path.includes("/")) {
      path = path.slice(0, path.lastIndexOf("/"));
      dirs.add(path);
    }
  }
  for (const [path, text] of Object.entries(notes)) write(path, enc.encode(text));
  const adapter = {
    async exists(p) { return files.has(p) || dirs.has(p); },
    async list(p) {
      const child = name => name.split("/").slice(0, -1).join("/") === p;
      return { files: [...files.keys()].filter(child), folders: [...dirs].filter(child) };
    },
    async mkdir(p) { dirs.add(p); },
    async rmdir(p) { dirs.delete(p); },
    async read(p) { return dec.decode(files.get(p).bytes); },
    async readBinary(p) { return files.get(p).bytes.buffer; },
    async write(p, text) { write(p, enc.encode(text)); },
    async writeBinary(p, bytes) { write(p, new Uint8Array(bytes)); },
    async stat(p) {
      const file = files.get(p);
      return file ? { type: "file", size: file.bytes.length, mtime: file.mtime } : null;
    },
    async remove(p) { files.delete(p); },
  };
  const io = new VaultIO({ adapter, configDir: ".obsidian" });
  return { io, adapter, files, engine: (store, config = settings) => new SyncEngine(config, io, store) };
}

async function switched() {
  const a = vault({ "A.md": "A" });
  const b = cloud();
  await a.engine(cloud()).sync();
  await vault({ "B.md": "B" }).engine(b, other).sync();
  return { a, b, engine: a.engine(b, other) };
}

test("a source switch never silently merges unrelated repositories", async () => {
  const { a, engine } = await switched();
  const before = await a.io.loadState();
  await assert.rejects(engine.sync(), /同步来源/);
  await assert.rejects(engine.sync({ onSelectDirection: async preview => {
    assert.deepEqual(preview.download.deleteLocalPaths, ["A.md"]);
    assert.deepEqual(preview.upload.deleteRemotePaths, ["B.md"]);
    return null;
  } }), SyncCancelledError);
  assert.deepEqual(await a.io.loadState(), before);
  assert.equal(await a.adapter.read("A.md"), "A");
});

test("download direction backs up removed files and binds after success", async () => {
  const { a, engine } = await switched();
  await engine.sync({ onSelectDirection: async () => "download" });
  assert.equal(await a.adapter.read("B.md"), "B");
  assert.equal(a.files.has("A.md"), false);
  const backup = [...a.files.keys()].find(k => k.startsWith(".sync-history/switch-"));
  assert.equal(await a.adapter.read(backup), "A");
  assert.equal((await engine.sync()).changed, false);
});

test("upload direction replaces the remote file list", async () => {
  const { b, engine } = await switched();
  await engine.sync({ onSelectDirection: async () => "upload" });
  const c = vault({});
  await c.engine(b, other).sync();
  assert.equal(await c.adapter.read("A.md"), "A");
  assert.equal(c.files.has("B.md"), false);
});

test("stale previews and failed uploads do not move the baseline", async () => {
  const { a, b, engine } = await switched();
  const before = await a.io.loadState();
  await assert.rejects(engine.sync({ onSelectDirection: async () => {
    await a.adapter.write("A.md", "edited");
    return "download";
  } }), /预览/);
  const put = b.putObject.bind(b);
  b.putObject = (k, bytes) => {
    if (k.startsWith("objects/")) throw new Error("offline");
    return put(k, bytes);
  };
  await assert.rejects(engine.sync({ onSelectDirection: async () => "upload" }), /offline/);
  assert.deepEqual(await a.io.loadState(), before);
  assert.equal(await a.adapter.read("A.md"), "edited");
});

test("rotating credentials does not change the remote identity", async () => {
  const id = await sourceIdentity(settings);
  assert.equal(id, await sourceIdentity({ ...settings, s3: { ...settings.s3, secretAccessKey: "new" } }));
  assert.notEqual(id, await sourceIdentity(other));
  const dav = { ...settings, backend: "webdav", webdav: { url: "https://example.org/dav/", prefix: "/notes/" } };
  assert.equal(await sourceIdentity(dav), await sourceIdentity({ ...dav, webdav: { ...dav.webdav, prefix: "notes" } }));
});

test("an equal-size edit immediately after download survives the next scan", async () => {
  const remote = cloud();
  await vault({ "test.md": "one" }).engine(remote).sync();
  const reader = vault({});
  const engine = reader.engine(remote);
  const write = reader.adapter.writeBinary;
  reader.adapter.writeBinary = async (p, b) => {
    await write(p, b);
    await reader.adapter.write(p, "two");
  };
  await engine.sync();
  assert.equal((await engine.sync()).uploaded, 1);
});

test("full verification detects metadata-preserving external changes", async () => {
  const local = vault({ "test.md": "one" });
  const engine = local.engine(cloud());
  await engine.sync();
  local.files.get("test.md").bytes = enc.encode("two");
  assert.equal((await engine.sync({ fullCheck: true })).uploaded, 1);
});

test("self configuration is excluded even with config sync enabled", () => {
  const filter = new PathFilter({ ...settings, syncObsidianConfig: true }, "!*.json", ".config");
  for (const id of ["cas-snapshot-sync", "snapshot-sync"]) {
    assert.equal(filter.shouldSkipPath(".config/plugins/" + id + "/data.json"), true);
  }
  assert.equal(filter.shouldSkipPath(".config/plugins/other/data.json"), false);
});

test("local delete versus cloud edit keeps deletion and archives the edit", async () => {
  const remote = cloud();
  const a = vault({ "note.md": "base" });
  const b = vault({});
  await a.engine(remote).sync();
  await b.engine(remote).sync();
  await a.adapter.write("note.md", "latest");
  await a.engine(remote).sync();
  await b.adapter.remove("note.md");
  const result = await b.engine(remote).sync();
  assert.equal(result.deletedRemote, 1);
  const [archive] = await b.io.listLocalHistory(settings.historyDir);
  assert.equal(await b.adapter.read(archive.archivePath), "latest");
});

test("an edit between scan and local delete aborts the operation", async () => {
  const remote = cloud();
  const a = vault({ "note.md": "base" });
  const b = vault({});
  await a.engine(remote).sync();
  await b.engine(remote).sync();
  await a.adapter.remove("note.md");
  await a.engine(remote).sync();
  await assert.rejects(b.engine(remote).sync({ onProgress(message) {
    if (message === "正在写入本地变更") b.files.get("note.md").bytes = enc.encode("edit");
  } }), /本地文件/);
  assert.equal(await b.adapter.read("note.md"), "edit");
});
