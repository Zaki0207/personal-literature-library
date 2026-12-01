import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

const MAX_SECRET_BYTES = 32_768;

function assertPrivate(info, validType) {
  if (!validType || (typeof process.getuid === "function" && info.uid !== process.getuid()) || (info.mode & 0o077)) {
    throw new Error("本地 AI 密钥存储的文件类型、所有者或访问权限无效。");
  }
}

export class FileCredentialStore {
  constructor(databasePath) {
    if (typeof databasePath !== "string" || !isAbsolute(databasePath)) {
      throw new TypeError("本地 AI 密钥存储需要数据库的绝对路径。");
    }
    this.directory = `${databasePath}.credentials`;
  }

  #filePath(account) {
    if (typeof account !== "string" || !/^[a-z0-9-]{1,64}$/u.test(account)) {
      throw new Error("本地 AI 密钥标识无效。");
    }
    return join(this.directory, account);
  }

  async #assertPrivateDirectory() {
    const info = await lstat(this.directory);
    assertPrivate(info, info.isDirectory());
  }

  async has(account) {
    return (await this.get(account)) !== null;
  }

  async get(account) {
    const path = this.#filePath(account);
    let file;
    try {
      await this.#assertPrivateDirectory();
      file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const info = await file.stat();
      assertPrivate(info, info.isFile());
      if (info.size === 0 || info.size > MAX_SECRET_BYTES) throw new Error("本地 AI 密钥文件的内容无效。");
      const secret = await file.readFile("utf8");
      if (!secret.trim() || /[\r\n\u0000]/u.test(secret)) throw new Error("本地 AI 密钥文件的内容无效。");
      return secret;
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    } finally {
      await file?.close();
    }
  }

  async set(account, secret) {
    const path = this.#filePath(account);
    if (typeof secret !== "string" || !secret.trim() || /[\r\n\u0000]/u.test(secret) || Buffer.byteLength(secret) > MAX_SECRET_BYTES) {
      throw new Error("API Key 格式无效。");
    }
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await this.#assertPrivateDirectory();
    const temporary = join(this.directory, `.${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, secret, { flag: "wx", mode: 0o600, flush: true });
      await rename(temporary, path);
    } finally {
      await rm(temporary, { force: true });
    }
  }

  async delete(account) {
    const path = this.#filePath(account);
    try {
      await this.#assertPrivateDirectory();
      await rm(path, { force: true });
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
}

export class MemoryCredentialStore {
  constructor(initial = {}) {
    this.values = new Map(Object.entries(initial));
  }

  async has(account) {
    return this.values.has(account);
  }

  async get(account) {
    return this.values.get(account) ?? null;
  }

  async set(account, secret) {
    this.values.set(account, secret);
  }

  async delete(account) {
    this.values.delete(account);
  }
}
