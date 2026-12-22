import { EventEmitter } from "node:events";
import crossSpawn from "cross-spawn";
import readline from "node:readline";
import { booleanEnv, envValue } from "./env.mjs";

export class ServeError extends Error {
  constructor(error) {
    super(error?.message ?? "serve error");
    this.name = "ServeError";
    this.code = error?.code;
    this.dataCode = error?.data?.code;
    this.data = error?.data;
  }
}

export class BackendExecutableNotFoundError extends Error {
  constructor(executable) {
    super(`backend executable not found: ${executable}. Verify that the backend CLI is installed and available on PATH, or set BRIDGE_BACKEND_BIN to the executable path.`);
    this.name = "BackendExecutableNotFoundError";
    this.executable = executable;
  }
}

function captureCommand(command, args, { env, timeout }) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = crossSpawn(command, args, { env, windowsHide: true });
    } catch (err) {
      reject(err);
      return;
    }
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (err, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill();
      const err = new Error(`command timed out after ${timeout}ms`);
      err.code = "ETIMEDOUT";
      finish(err);
    }, timeout);
    child.stdout?.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk) => {
      stderr += chunk;
    });
    child.once("error", finish);
    child.once("close", (code) => {
      if (code === 0) {
        finish(null, { stdout, stderr });
        return;
      }
      const err = new Error(`command exited with code ${code}`);
      err.code = code;
      err.stderr = stderr;
      finish(err);
    });
  });
}

export function jwtExpiry(token) {
  try {
    const payload = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
    return typeof payload.exp === "number" ? payload.exp * 1000 : 0;
  } catch {
    return 0;
  }
}

export class TokenProvider {
  constructor({ bin, env = process.env, log = () => {} } = {}) {
    this.bin = bin || envValue(env, "BRIDGE_BACKEND_BIN", "AXET_CODE_BIN") || "axet-code";
    this.env = env;
    this.log = log;
    this.cached = null;
    this.inflight = null;
  }

  async get({ force = false } = {}) {
    const fixed = envValue(this.env, "BRIDGE_TOKEN", "AXET_ACP_TOKEN");
    if (fixed) return { access_token: fixed, expires_at: toIso(jwtExpiry(fixed)) };
    if (!force && this.cached && this.cached.expiresMs - Date.now() > 60_000) {
      return this.cached.value;
    }
    if (this.inflight) return this.inflight;
    this.inflight = this.fetchToken().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  async fetchToken() {
    let stdout;
    try {
      ({ stdout } = await captureCommand(this.bin, ["codex-token"], { env: this.env, timeout: 30_000 }));
    } catch (err) {
      if (err?.code === "ENOENT") throw new BackendExecutableNotFoundError(this.bin);
      throw new Error("backend authentication unavailable: sign in with the configured CLI first");
    }
    const token = String(stdout ?? "").trim();
    if (!token) throw new Error("backend authentication unavailable: sign in with the configured CLI first");
    const expiresMs = jwtExpiry(token);
    const value = { access_token: token };
    if (expiresMs) value.expires_at = toIso(expiresMs);
    this.cached = { value, expiresMs };
    return value;
  }
}

function toIso(ms) {
  return ms ? new Date(ms).toISOString() : undefined;
}

export class ServeClient extends EventEmitter {
  constructor({ bin, args = [], cwd, env = process.env, tokens, log = () => {}, spawnFn = crossSpawn } = {}) {
    super();
    this.bin = bin || envValue(env, "BRIDGE_BACKEND_BIN", "AXET_CODE_BIN") || "axet-code";
    this.args = args;
    this.cwd = cwd;
    this.env = env;
    this.tokens = tokens ?? new TokenProvider({ bin, env, log });
    this.log = log;
    this.spawnFn = spawnFn;
    this.nextId = 1;
    this.pending = new Map();
    this.child = null;
    this.exited = null;
  }

  start() {
    const args = ["serve", ...this.args];
    if (this.cwd) args.push("--cwd", this.cwd);
    this.child = this.spawnFn(this.bin, args, {
      stdio: ["pipe", "pipe", booleanEnv(envValue(this.env, "BRIDGE_DEBUG", "AXET_ACP_DEBUG"), false) ? "inherit" : "ignore"],
      env: this.env,
      windowsHide: true,
    });
    this.exited = new Promise((resolve) => {
      this.child.once("exit", (code, signal) => resolve({ code, signal }));
      this.child.once("error", (err) => resolve({ code: null, signal: null, error: err }));
    });
    this.exited.then((info) => {
      const err = info.error?.code === "ENOENT"
        ? new BackendExecutableNotFoundError(this.bin)
        : new Error(info.error ? `cannot start backend serve: ${info.error.message}` : `backend serve exited (${info.code ?? info.signal})`);
      for (const { reject } of this.pending.values()) reject(err);
      this.pending.clear();
      this.emit("exit", info);
    });
    this.child.stdin.on("error", () => {});
    readline.createInterface({ input: this.child.stdout }).on("line", (line) => this.onLine(line));
  }

  onLine(line) {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      this.log("serve: non-JSON line", line.slice(0, 200));
      return;
    }
    if (msg.method !== undefined && msg.id !== undefined) {
      this.onServerRequest(msg);
    } else if (msg.method !== undefined) {
      this.emit("notification", msg.method, msg.params ?? {});
    } else if (msg.id !== undefined) {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      if (msg.error) entry.reject(new ServeError(msg.error));
      else entry.resolve(msg.result ?? {});
    }
  }

  async onServerRequest(msg) {
    try {
      if (msg.method === "auth/token") {
        const token = await this.tokens.get({ force: Boolean(msg.params?.force) });
        this.write({ jsonrpc: "2.0", id: msg.id, result: token });
        return;
      }
      this.write({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `method not supported: ${msg.method}` } });
    } catch (err) {
      this.write({ jsonrpc: "2.0", id: msg.id, error: { code: -32001, message: err.message, data: { code: "auth_required" } } });
    }
  }

  write(obj) {
    if (!this.child || this.child.stdin.destroyed) return;
    this.child.stdin.write(JSON.stringify(obj) + "\n");
  }

  call(method, params = {}, workspaceId) {
    const id = this.nextId++;
    const payload = workspaceId ? { ...params, workspace_id: workspaceId } : params;
    return new Promise((resolve, reject) => {
      if (!this.child) {
        reject(new Error("serve not started"));
        return;
      }
      this.pending.set(id, { resolve, reject });
      this.write({ jsonrpc: "2.0", id, method, params: payload });
    });
  }

  async close() {
    if (!this.child) return;
    const child = this.child;
    try {
      await Promise.race([this.call("shutdown", {}), new Promise((r) => setTimeout(r, 1500))]);
    } catch {}
    child.stdin.end();
    const timer = setTimeout(() => child.kill(), 3000);
    await this.exited;
    clearTimeout(timer);
  }
}
