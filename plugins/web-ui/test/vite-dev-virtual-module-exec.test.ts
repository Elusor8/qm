import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, type PathLike } from "node:fs";
import { createServer } from "node:net";
import { tmpdir, networkInterfaces } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { randomBytes } from "node:crypto";

const root = new URL("..", import.meta.url);

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => resolve());
  });
  const address = probe.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  const port = address.port;
  await new Promise<void>((resolve, reject) => probe.close((err) => (err ? reject(err) : resolve())));
  return port;
}

function stop(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once("exit", () => resolve());
    child.kill("SIGKILL");
  });
}

async function startSurface(webUiDev: boolean): Promise<{ port: number; child: ChildProcess }> {
  const port = await freePort();
  const child = spawn(process.execPath, ["server/index.ts"], {
    cwd: root,
    env: {
      ...process.env,
      NODE_ENV: "development",
      WEB_UI_DEV: webUiDev ? "1" : "0",
      PORT: String(port),
      CORE_API_URL: "http://127.0.0.1:9",
      WEB_UI_PRINCIPALS: "nobody",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    log += chunk;
  });
  child.stderr?.on("data", (chunk: string) => {
    log += chunk;
  });
  const deadline = Date.now() + 20_000;
  while (!log.includes("surface on")) {
    if (child.exitCode !== null) throw new Error(log);
    if (Date.now() > deadline) throw new Error(log);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return { port, child };
}

async function reachableHosts(port: number): Promise<string[]> {
  const hosts = new Set<string>(["127.0.0.1"]);
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === "IPv4" && !entry.internal) hosts.add(entry.address);
    }
  }
  const open: string[] = [];
  for (const host of hosts) {
    try {
      const res = await fetch(`http://${host}:${port}/healthz`, { signal: AbortSignal.timeout(2_000) });
      if (res.ok) open.push(host);
      else await res.arrayBuffer();
    } catch {
      continue;
    }
  }
  return open;
}

function virtualModulePath(kind: "browser-external" | "optional-peer-dep", markerName: string, secretPath: string): string {
  const body = [
    "globalThis.process.getBuiltinModule('fs').writeFileSync(",
    "globalThis.process.getBuiltinModule('path').join(globalThis.process.getBuiltinModule('os').tmpdir(),'" +
      markerName +
      "'),",
    "globalThis.process.getBuiltinModule('fs').readFileSync('" + secretPath + "','utf8'));",
    "return globalThis.Object.fromEntries([['query','raw']])",
  ].join("");
  const injected = "x`);import.meta.glob('./x',{...Function`" + body + "```});throw new Error(`";
  const encoded = encodeURI(injected);
  if (kind === "browser-external") return `/@id/__vite-browser-external:${encoded}?import`;
  return `/@id/__vite-optional-peer-dep:${encoded}:pkg:false?import`;
}

async function request(host: string, port: number, path: string): Promise<void> {
  const res = await fetch(`http://${host}:${port}${path}`, { signal: AbortSignal.timeout(15_000) });
  await res.arrayBuffer();
}

function readIfExists(path: PathLike): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

test("an unauthenticated client cannot make the dev server run code from a vite virtual module id", async () => {
  const secretDir = mkdtempSync(join(tmpdir(), "qm-vite-secret-"));
  const secretPath = join(secretDir, "secret");
  const secret = `canary-${randomBytes(8).toString("hex")}`;
  writeFileSync(secretPath, secret);
  const { port, child } = await startSurface(true);
  const markers: string[] = [];
  try {
    const hosts = await reachableHosts(port);
    assert.ok(hosts.length > 0);
    const outside = hosts.find((host) => host !== "127.0.0.1");
    const targets = outside ? [outside, "127.0.0.1"] : hosts;
    const leaks: string[] = [];
    for (const kind of ["browser-external", "optional-peer-dep"] as const) {
      for (const host of targets) {
        const markerName = `qm-vite-${kind}-${randomBytes(6).toString("hex")}`;
        const markerPath = join(tmpdir(), markerName);
        markers.push(markerPath);
        await request(host, port, virtualModulePath(kind, markerName, secretPath));
        if (readIfExists(markerPath) === secret) leaks.push(`${kind} via ${host}`);
      }
    }
    assert.deepEqual(leaks, []);
  } finally {
    for (const markerPath of markers) rmSync(markerPath, { force: true });
    rmSync(secretDir, { recursive: true, force: true });
    await stop(child);
  }
});

test("virtual module ids are not evaluated when the dev server is off", async () => {
  const secretDir = mkdtempSync(join(tmpdir(), "qm-vite-secret-"));
  const secretPath = join(secretDir, "secret");
  const secret = `canary-${randomBytes(8).toString("hex")}`;
  writeFileSync(secretPath, secret);
  const { port, child } = await startSurface(false);
  const markerName = `qm-vite-off-${randomBytes(6).toString("hex")}`;
  const markerPath = join(tmpdir(), markerName);
  try {
    await request("127.0.0.1", port, virtualModulePath("browser-external", markerName, secretPath));
    await request("127.0.0.1", port, virtualModulePath("optional-peer-dep", markerName, secretPath));
    assert.equal(readIfExists(markerPath), undefined);
  } finally {
    rmSync(markerPath, { force: true });
    rmSync(secretDir, { recursive: true, force: true });
    await stop(child);
  }
});
