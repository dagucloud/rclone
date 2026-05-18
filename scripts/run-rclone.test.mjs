import assert from "node:assert/strict";
import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { buildRcloneInvocation, parseParams, runRclone } from "./run-rclone.mjs";

test("parseParams reads a JSON object", () => {
  assert.deepEqual(parseParams('{"command":"ls","source":"."}'), {
    command: "ls",
    source: ".",
  });
});

test("builds a copy invocation with common flags", () => {
  const invocation = buildRcloneInvocation({
    command: "copy",
    source: "./source",
    destination: "./dest",
    dryRun: true,
    checksum: true,
    transfers: 2,
    include: ["*.txt"],
    exclude: ["tmp/**"],
    extraArgs: ["--create-empty-src-dirs"],
  });

  assert.deepEqual(invocation.args, [
    "--dry-run",
    "--checksum",
    "--transfers",
    "2",
    "--include",
    "*.txt",
    "--exclude",
    "tmp/**",
    "copy",
    "--create-empty-src-dirs",
    "./source",
    "./dest",
  ]);
});

test("requires allowDestructive for sync unless dryRun is true", () => {
  assert.throws(
    () => buildRcloneInvocation({
      command: "sync",
      source: "./source",
      destination: "./dest",
    }),
    /allowDestructive/,
  );

  const invocation = buildRcloneInvocation({
    command: "sync",
    source: "./source",
    destination: "./dest",
    dryRun: true,
  });
  assert.equal(invocation.args[0], "--dry-run");
});

test("requires source and destination for two-path commands", () => {
  assert.throws(
    () => buildRcloneInvocation({ command: "copy", source: "./source" }),
    /destination is required/,
  );
});

test("runs rclone without invoking a shell", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rclone-action-"));
  const fake = join(dir, "rclone");
  await writeFile(fake, "#!/bin/sh\nprintf 'stdout:%s\\n' \"$*\"\nprintf 'stderr:%s\\n' \"$*\" >&2\n");
  await chmod(fake, 0o755);

  const output = await runRclone({
    command: "lsf",
    source: "./source path",
  }, { bin: fake, mirrorStreams: false });

  assert.equal(output.ok, true);
  assert.equal(output.exitCode, 0);
  assert.match(output.stdout, /stdout:lsf \.\/source path/);
  assert.match(output.stderr, /stderr:lsf \.\/source path/);
});

test("truncates captured stdout without failing the command", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rclone-action-"));
  const fake = join(dir, "rclone");
  const payload = "a".repeat(2048);
  await writeFile(fake, `#!/bin/sh\nprintf '${payload}'\n`);
  await chmod(fake, 0o755);

  const output = await runRclone({
    command: "lsf",
    source: ".",
    maxOutputBytes: 1024,
  }, { bin: fake, mirrorStreams: false });

  assert.equal(output.ok, true);
  assert.equal(output.stdout.length, 1024);
  assert.equal(output.stdoutTruncated, true);
});
