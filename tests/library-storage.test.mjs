import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { prepareICloudLibrary } from "../scripts/library-storage.mjs";

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), "literature-storage-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const localDirectory = join(root, "local");
  const drive = join(root, "iCloud Drive");
  const cloudDirectory = join(drive, "个人文献库");
  await mkdir(localDirectory);
  await mkdir(drive);

  const database = new DatabaseSync(join(localDirectory, "library.sqlite3"));
  database.exec("CREATE TABLE notes (text TEXT); INSERT INTO notes VALUES ('已有笔记');");
  database.close();
  return { localDirectory, cloudDirectory, drive };
}

test("moves the default library to iCloud without copying local credentials or drafts", async (t) => {
  const paths = await setup(t);
  const { localDirectory, cloudDirectory } = paths;
  await mkdir(join(localDirectory, "pdfs", ".tmp"), { recursive: true });
  await mkdir(join(localDirectory, "supplements", "id"), { recursive: true });
  await mkdir(join(localDirectory, "library.sqlite3.credentials"));
  await writeFile(join(localDirectory, "library.sqlite3.credentials", "service"), "synthetic key");
  await writeFile(join(localDirectory, "pdfs", "paper.pdf"), "synthetic PDF");
  await writeFile(join(localDirectory, "pdfs", ".tmp", "partial.part"), "unfinished PDF");
  await writeFile(join(localDirectory, "supplements", "id", "资料.txt"), "synthetic supplement");

  await prepareICloudLibrary(paths);
  assert.deepEqual((await readdir(cloudDirectory)).sort(), ["library.sqlite3", "pdfs", "supplements"]);
  assert.deepEqual(await readdir(join(cloudDirectory, "pdfs")), ["paper.pdf"]);
  assert.equal(await readFile(join(cloudDirectory, "pdfs", "paper.pdf"), "utf8"), "synthetic PDF");
  assert.equal(await readFile(join(cloudDirectory, "supplements", "id", "资料.txt"), "utf8"), "synthetic supplement");
  const database = new DatabaseSync(join(cloudDirectory, "library.sqlite3"));
  try {
    assert.equal(database.prepare("SELECT text FROM notes").get().text, "已有笔记");
    database.exec("UPDATE notes SET text = '迁移后新增的笔记'");
    await prepareICloudLibrary(paths);
    assert.equal(database.prepare("SELECT text FROM notes").get().text, "迁移后新增的笔记");
  } finally {
    database.close();
  }

  await rename(cloudDirectory, join(paths.drive, "temporarily-unavailable"));
  await assert.rejects(prepareICloudLibrary(paths), /找不到 iCloud Drive 中的个人文献库/u);
  assert.deepEqual(await readdir(paths.drive), ["temporarily-unavailable"]);
});

test("leaves the original library intact after an archive-copy failure", async (t) => {
  const paths = await setup(t);
  const pdfDirectory = join(paths.localDirectory, "pdfs");
  await mkdir(pdfDirectory);
  await symlink(join(paths.localDirectory, "library.sqlite3"), join(pdfDirectory, "unexpected-link"));

  await assert.rejects(prepareICloudLibrary(paths), /原归档包含无法迁移的文件类型/u);
  assert.deepEqual(await readdir(paths.drive), []);
  assert.deepEqual((await readdir(paths.localDirectory)).sort(), ["library.sqlite3", "pdfs"]);
});
