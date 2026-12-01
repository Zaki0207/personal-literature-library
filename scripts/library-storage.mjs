import { constants } from "node:fs";
import { chmod, cp, lstat, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { verifySqliteDatabaseFile } from "./sqlite-backup.mjs";

export const LOCAL_LIBRARY_DIRECTORY = join(homedir(), "Library", "Application Support", "个人文献库");
const ICLOUD_DRIVE_DIRECTORY = join(homedir(), "Library", "Mobile Documents", "com~apple~CloudDocs");
const ICLOUD_LIBRARY_DIRECTORY = join(ICLOUD_DRIVE_DIRECTORY, "个人文献库");
const DATABASE_NAME = "library.sqlite3";
export const DEFAULT_DATABASE_PATH = join(
  process.platform === "darwin" ? ICLOUD_LIBRARY_DIRECTORY : LOCAL_LIBRARY_DIRECTORY,
  DATABASE_NAME,
);
export const DEFAULT_BACKUP_DIRECTORY = join(ICLOUD_DRIVE_DIRECTORY, "个人文献库备份");
export const LOCAL_CREDENTIAL_DATABASE_PATH = join(LOCAL_LIBRARY_DIRECTORY, DATABASE_NAME);

async function existingPath(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

export async function prepareICloudLibrary({
  localDirectory = LOCAL_LIBRARY_DIRECTORY,
  cloudDirectory = ICLOUD_LIBRARY_DIRECTORY,
} = {}) {
  const cloudDrive = dirname(cloudDirectory);
  if (!(await existingPath(cloudDrive))?.isDirectory()) {
    throw new Error("无法访问 iCloud Drive。请在系统设置中开启 iCloud Drive 后重新打开文献库。");
  }

  const marker = join(localDirectory, "icloud-library-migrated");
  const cloudDatabase = join(cloudDirectory, DATABASE_NAME);
  await mkdir(localDirectory, { recursive: true, mode: 0o700 });

  if (!(await existingPath(cloudDirectory))) {
    if (await existingPath(marker)) {
      throw new Error("找不到 iCloud Drive 中的个人文献库。请等待同步，或恢复资料库后重新打开。");
    }

    const sourceDatabase = join(localDirectory, DATABASE_NAME);
    const legacyDatabase = await existingPath(sourceDatabase);
    try {
      // Assemble the complete library outside iCloud Drive before publishing it.
      const stage = await mkdtemp(join(localDirectory, "literature-library-migration-"));
      try {
        const stagedDatabase = join(stage, DATABASE_NAME);
        if (legacyDatabase) {
          if (!legacyDatabase.isFile()) throw new Error("原数据库路径不是普通文件。");
          const source = new DatabaseSync(sourceDatabase, { readOnly: true });
          try {
            await backup(source, stagedDatabase);
          } finally {
            source.close();
          }
        } else {
          const database = new DatabaseSync(stagedDatabase);
          try {
            database.exec("PRAGMA user_version = 0");
          } finally {
            database.close();
          }
        }
        await chmod(stagedDatabase, 0o600);
        await verifySqliteDatabaseFile(stagedDatabase);

        for (const name of ["pdfs", "supplements"]) {
          const source = join(localDirectory, name);
          if (!(await existingPath(source))) continue;
          if (!legacyDatabase) throw new Error("发现原有附件，但找不到原数据库。");
          await cp(source, join(stage, name), {
            recursive: true,
            mode: constants.COPYFILE_FICLONE,
            filter: async (entry) => {
              if (entry === join(source, ".tmp")) return false;
              const info = await lstat(entry);
              if (!info.isDirectory() && !info.isFile()) throw new Error("原归档包含无法迁移的文件类型。");
              return true;
            },
          });
        }
        await rename(stage, cloudDirectory).catch((error) => {
          if (!["EEXIST", "ENOTEMPTY"].includes(error.code)) throw error;
        });
      } finally {
        await rm(stage, { recursive: true, force: true });
      }
    } catch (error) {
      throw new Error(`无法迁移文献库到 iCloud Drive：${error.message}`, { cause: error });
    }
  }

  if (!(await existingPath(cloudDirectory))?.isDirectory() || !(await existingPath(cloudDatabase))?.isFile()) {
    throw new Error("iCloud Drive 中的个人文献库缺少数据库。请等待同步，或恢复数据库后重新打开。");
  }
  await writeFile(marker, "", { flag: "wx", mode: 0o600 }).catch((error) => {
    if (error.code !== "EEXIST") throw error;
  });
}
