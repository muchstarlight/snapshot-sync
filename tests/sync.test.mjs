import SnapshotSyncPlugin from "../src/main";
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

test("full restore checks every file before modifying any note and releases staged chunks", async () => {
  const remote = cloud();
  const source = vault({ "A.md": "original", "Z.bin": "seed" });
  // Distinct chunks larger in total than the in-memory limit.
  const data = new Uint8Array(10 * 1024 * 1024);
  for (let i = 0; i < 10; i++) data[i * 1024 * 1024] = i;
  source.files.get("Z.bin").bytes = data;
  await source.engine(remote).sync();
  const local = vault({ "A.md": "before", "extra.md": "preserve" });
  const engine = local.engine(remote);
  const [snapshot] = await engine.listCloudSnapshots();
  const broken = structuredClone(snapshot);
  broken.files[1].hash = "0".repeat(64);
  let staged = 0;
  const write = local.adapter.writeBinary;
  local.adapter.writeBinary = async (path, bytes) => {
    if (path.endsWith(".tmp")) staged++;
    await write(path, bytes);
  };
  await assert.rejects(engine.restoreFullSnapshot(broken), /完整性/);
  assert.ok(staged > 0);
  assert.equal([...local.files.keys()].some(path => path.endsWith(".tmp")), false);
  assert.equal(await local.adapter.read("A.md"), "before");
  assert.equal(await local.adapter.read("extra.md"), "preserve");
  const result = await engine.restoreFullSnapshot(snapshot);
  assert.deepEqual(result, { restored: 2, deleted: 1, backedUp: 2 });
  assert.equal(await local.adapter.read("A.md"), "original");
  assert.deepEqual(local.files.get("Z.bin").bytes, data);
  assert.equal([...local.files.keys()].some(path => path.endsWith(".tmp")), false);
});

test("cloud changes invalidate a pending direction preview", async () => {
  const { a, b, engine } = await switched();
  const before = await a.io.loadState();
  await assert.rejects(engine.sync({ onSelectDirection: async () => {
    const c = vault({});
    await c.engine(b, other).sync();
    await c.adapter.write("new.md", "new");
    await c.engine(b, other).sync();
    return "upload";
  }}), /云端快照已变化/);
  assert.deepEqual(await a.io.loadState(), before);
});

test("a missing file in a listing cannot publish a deletion while it still exists", async () => {
  const a = vault({ "A.md": "base" });
  const engine = a.engine(cloud());
  await engine.sync();
  a.adapter.list = async () => ({ files: [], folders: [] });
  await assert.rejects(engine.sync(), /本地文件/);
  assert.equal((await a.io.loadState()).lastSyncedFiles.length, 1);
});

test("an encrypted repository remains readable after changing the chunk size", async () => {
  const remote = cloud();
  const config = { ...settings, enableEncryption: true, passphrase: "test only", chunkSizeBytes: 3 };
  const a = vault({ "note.md": "notes across chunks" });
  await a.engine(remote, config).sync();
  const b = vault({});
  await assert.rejects(b.engine(remote, { ...config, passphrase: "wrong" }).sync(), /口令/);
  const engine = b.engine(remote, { ...config, chunkSizeBytes: 5 });
  assert.equal((await engine.sync()).downloaded, 1);
  assert.equal(await b.adapter.read("note.md"), "notes across chunks");
  assert.equal((await engine.sync()).changed, false);
});

test("a legacy baseline migrates only when the head is known", async () => {
  const local = vault({ "A.md": "old" });
  const remote = cloud();
  await local.engine(remote).sync();
  const legacy = await local.io.loadState();
  delete legacy.sourceId;
  await local.io.saveState(legacy);
  const b = cloud();
  await vault({ "B.md": "new" }).engine(b, other).sync();
  await assert.rejects(local.engine(b, other).sync(), /同步来源/);
  assert.equal((await local.engine(remote).sync()).changed, false);
  assert.equal((await local.io.loadState()).sourceId, await sourceIdentity(settings));
});

test("an active restore excludes sync, cleanup, and a second restore", async () => {
  const plugin = new SnapshotSyncPlugin();
  plugin.settings = { ...settings };
  plugin.ribbon = { setAttribute() {} };
  await plugin.runRestore(async () => {
    await plugin.syncNow();
    await plugin.cleanCloudStorage();
    await assert.rejects(plugin.runRestore(async () => {}), /当前任务/);
    assert.equal(plugin.syncStatus.state, "syncing");
  });
  await assert.rejects(plugin.runRestore(async () => { throw new Error("failed"); }), /failed/);
  await plugin.runRestore(async () => {});
  assert.equal(plugin.syncStatus.state, "idle");
});

test("single-file restore does not overwrite an edit made while downloading", async () => {
  const remote = cloud();
  await vault({ "one.md": "old" }).engine(remote).sync();
  const local = vault({ "one.md": "new" });
  const engine = local.engine(remote);
  const [snapshot] = await engine.listCloudSnapshots();
  const get = remote.getObject.bind(remote);
  remote.getObject = async key => {
    if (key.startsWith("objects/")) await local.adapter.write("one.md", "edited");
    return get(key);
  };
  await assert.rejects(engine.restoreSnapshotFile(snapshot.files[0], "overwrite"), /恢复期间/);
  assert.equal(await local.adapter.read("one.md"), "edited");
});

test("garbage collection rejects incomplete chunk listings before deleting history", async () => {
  const remote = cloud();
  const a = vault({ "one.md": "v1" });
  const engine = a.engine(remote, { ...settings, gcKeepSnapshots: 1 });
  await engine.sync();
  await a.adapter.write("one.md", "version 2");
  await engine.sync();
  const list = remote.listObjects.bind(remote);
  remote.listObjects = prefix => prefix === "objects/" ? [] : list(prefix);
  await assert.rejects(engine.gc(), /列表不完整/);
  assert.equal((await list("indexes/")).length, 2);
  remote.listObjects = list;
  assert.equal((await engine.gc()).deletedIndexes, 1);
});
