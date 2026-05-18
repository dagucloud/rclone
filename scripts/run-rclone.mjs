#!/usr/bin/env node
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import process from "node:process";

const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_OUTPUT_BYTES_LIMIT = 10 * 1024 * 1024;

const COMMAND_ARITY = new Map([
  ["copy", 2],
  ["copyto", 2],
  ["sync", 2],
  ["move", 2],
  ["moveto", 2],
  ["check", 2],
  ["ls", 1],
  ["lsf", 1],
  ["lsd", 1],
  ["tree", 1],
  ["size", 1],
  ["about", 1],
  ["mkdir", 1],
  ["rmdir", 1],
  ["delete", 1],
  ["purge", 1],
  ["cat", 1],
]);

const DESTRUCTIVE_COMMANDS = new Set([
  "sync",
  "move",
  "moveto",
  "rmdir",
  "delete",
  "purge",
]);

const LOG_LEVELS = new Set(["DEBUG", "INFO", "NOTICE", "ERROR"]);

export function parseParams(raw = process.env.DAG_PARAMS_JSON) {
  if (!raw) {
    throw new Error("DAG_PARAMS_JSON is required");
  }
  let params;
  try {
    params = JSON.parse(raw);
  } catch (error) {
    throw new Error(`DAG_PARAMS_JSON must be valid JSON: ${error.message}`);
  }
  if (params === null || Array.isArray(params) || typeof params !== "object") {
    throw new Error("DAG_PARAMS_JSON must be a JSON object");
  }
  return params;
}

function optionalString(params, key) {
  const value = params[key];
  if (value === undefined || value === null || value === "") {
    return "";
  }
  if (typeof value !== "string") {
    throw new Error(`${key} must be a string`);
  }
  return value;
}

function optionalBoolean(params, key, defaultValue = false) {
  const value = params[key];
  if (value === undefined || value === null || value === "") {
    return defaultValue;
  }
  if (typeof value !== "boolean") {
    throw new Error(`${key} must be a boolean`);
  }
  return value;
}

function optionalPositiveInteger(params, key) {
  const value = params[key];
  if (value === undefined || value === null || value === "") {
    return undefined;
  }
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${key} must be a positive integer`);
  }
  return value;
}

function optionalStringArray(params, key) {
  const value = params[key];
  if (value === undefined || value === null) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new Error(`${key} must be an array of strings`);
  }
  return value.map((item, index) => {
    if (typeof item !== "string" || item === "") {
      throw new Error(`${key}[${index}] must be a non-empty string`);
    }
    return item;
  });
}

function resolveMaxOutputBytes(params) {
  const value = params.maxOutputBytes;
  if (value === undefined || value === null || value === "") {
    return DEFAULT_MAX_OUTPUT_BYTES;
  }
  if (!Number.isInteger(value) || value < 1024 || value > MAX_OUTPUT_BYTES_LIMIT) {
    throw new Error(`maxOutputBytes must be between 1024 and ${MAX_OUTPUT_BYTES_LIMIT}`);
  }
  return value;
}

function resolveEnv(params) {
  const extra = params.env;
  if (extra === undefined || extra === null) {
    return { ...process.env };
  }
  if (Array.isArray(extra) || typeof extra !== "object") {
    throw new Error("env must be an object of string values");
  }

  const env = { ...process.env };
  for (const [key, value] of Object.entries(extra)) {
    if (!key) {
      throw new Error("env contains an empty key");
    }
    if (typeof value !== "string") {
      throw new Error(`env.${key} must be a string`);
    }
    env[key] = value;
  }
  return env;
}

function requirePath(value, key, command) {
  if (!value) {
    throw new Error(`${key} is required for rclone ${command}`);
  }
  return value;
}

export function buildRcloneInvocation(params) {
  const command = optionalString(params, "command");
  if (!COMMAND_ARITY.has(command)) {
    throw new Error(`unsupported rclone command: ${command || "(empty)"}`);
  }

  const dryRun = optionalBoolean(params, "dryRun");
  const allowDestructive = optionalBoolean(params, "allowDestructive");
  if (DESTRUCTIVE_COMMANDS.has(command) && !dryRun && !allowDestructive) {
    throw new Error(`rclone ${command} can delete or move data; set allowDestructive: true or dryRun: true`);
  }

  const source = optionalString(params, "source");
  const destination = optionalString(params, "destination");
  const arity = COMMAND_ARITY.get(command);
  const args = [];

  const configPath = optionalString(params, "configPath");
  if (configPath) {
    args.push("--config", configPath);
  }
  if (dryRun) {
    args.push("--dry-run");
  }
  if (optionalBoolean(params, "checksum")) {
    args.push("--checksum");
  }
  if (optionalBoolean(params, "fastList")) {
    args.push("--fast-list");
  }
  if (optionalBoolean(params, "verbose")) {
    args.push("-v");
  }

  const stats = optionalString(params, "stats");
  if (stats) {
    args.push("--stats", stats);
  }

  const logLevel = optionalString(params, "logLevel");
  if (logLevel) {
    if (!LOG_LEVELS.has(logLevel)) {
      throw new Error("logLevel must be one of DEBUG, INFO, NOTICE, ERROR");
    }
    args.push("--log-level", logLevel);
  }

  const transfers = optionalPositiveInteger(params, "transfers");
  if (transfers !== undefined) {
    args.push("--transfers", String(transfers));
  }

  const checkers = optionalPositiveInteger(params, "checkers");
  if (checkers !== undefined) {
    args.push("--checkers", String(checkers));
  }

  for (const pattern of optionalStringArray(params, "include")) {
    args.push("--include", pattern);
  }
  for (const pattern of optionalStringArray(params, "exclude")) {
    args.push("--exclude", pattern);
  }
  for (const rule of optionalStringArray(params, "filter")) {
    args.push("--filter", rule);
  }

  args.push(command);
  args.push(...optionalStringArray(params, "extraArgs"));

  if (arity >= 1) {
    args.push(requirePath(source, "source", command));
  }
  if (arity >= 2) {
    args.push(requirePath(destination, "destination", command));
  }

  return {
    command,
    args,
    cwd: optionalString(params, "workdir") || process.cwd(),
    env: resolveEnv(params),
    maxOutputBytes: resolveMaxOutputBytes(params),
  };
}

function createCapture(maxBytes) {
  const chunks = [];
  let bytes = 0;
  let truncated = false;

  return {
    append(chunk) {
      if (bytes >= maxBytes) {
        truncated = true;
        return;
      }
      const remaining = maxBytes - bytes;
      if (chunk.byteLength <= remaining) {
        chunks.push(Buffer.from(chunk));
        bytes += chunk.byteLength;
        return;
      }
      chunks.push(Buffer.from(chunk.subarray(0, remaining)));
      bytes = maxBytes;
      truncated = true;
    },
    text() {
      return Buffer.concat(chunks).toString("utf8");
    },
    get truncated() {
      return truncated;
    },
  };
}

export function runRclone(params, options = {}) {
  const startedAt = process.hrtime.bigint();
  const invocation = buildRcloneInvocation(params);
  const bin = options.bin || process.env.RCLONE_BIN || "rclone";
  const mirrorStreams = options.mirrorStreams ?? true;
  const stdout = createCapture(invocation.maxOutputBytes);
  const stderr = createCapture(invocation.maxOutputBytes);

  return new Promise((resolve) => {
    const child = spawn(bin, invocation.args, {
      cwd: invocation.cwd,
      env: invocation.env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    child.stdout.on("data", (chunk) => {
      stdout.append(chunk);
      if (mirrorStreams) {
        process.stderr.write(chunk);
      }
    });

    child.stderr.on("data", (chunk) => {
      stderr.append(chunk);
      if (mirrorStreams) {
        process.stderr.write(chunk);
      }
    });

    child.on("error", (error) => {
      resolve({
        ok: false,
        command: invocation.command,
        stdout: stdout.text(),
        stderr: stderr.text(),
        stdoutTruncated: stdout.truncated,
        stderrTruncated: stderr.truncated,
        durationMs: durationMs(startedAt),
        exitCode: 1,
        error: error.message,
      });
    });

    child.on("close", (code) => {
      resolve({
        ok: code === 0,
        command: invocation.command,
        stdout: stdout.text(),
        stderr: stderr.text(),
        stdoutTruncated: stdout.truncated,
        stderrTruncated: stderr.truncated,
        durationMs: durationMs(startedAt),
        exitCode: code ?? 1,
        ...(code === 0 ? {} : { error: `rclone exited with code ${code ?? 1}` }),
      });
    });
  });
}

function durationMs(startedAt) {
  return Number((process.hrtime.bigint() - startedAt) / 1_000_000n);
}

function writeOutput(output) {
  process.stdout.write(`${JSON.stringify(output)}\n`);
}

export async function main() {
  try {
    const params = parseParams();
    const output = await runRclone(params);
    writeOutput(output);
    if (!output.ok) {
      process.exitCode = output.exitCode || 1;
    }
  } catch (error) {
    writeOutput({
      ok: false,
      command: "",
      stdout: "",
      stderr: "",
      stdoutTruncated: false,
      stderrTruncated: false,
      durationMs: 0,
      exitCode: 2,
      error: error?.message || String(error),
    });
    process.exitCode = 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
