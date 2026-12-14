import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const cliRoot = fileURLToPath(new URL("../../../cli/", import.meta.url));
const VICTIM = "victim";
const SESSION_SECRET = "portal-session-secret-placeholder";
const SIGNING_SECRET = "core-signing-secret-placeholder";

const upstream = createServer((req: IncomingMessage, res: ServerResponse) => {
  const cookie = req.headers.cookie ?? "";
  const principal = cookie.match(/(?:^|;\s*)webuiuser=([^;]*)/)?.[1];
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ principal: principal ? decodeURIComponent(principal) : null }));
});
await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
const upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;

process.env.PORTAL_PUBLIC_URL = "https://d111111abcdef8.cloudfront.net";
process.env.PORTAL_SESSION_SECRET = SESSION_SECRET;
process.env.CORE_SIGNING_SECRET = SIGNING_SECRET;
process.env.CORE_ORG_ID = "acme";
process.env.CORE_API_URL = upstreamUrl;
process.env.WEB_UI_UPSTREAM = upstreamUrl;
process.env.ADMIN_UPSTREAM = upstreamUrl;
process.env.NODE_ENV = "production";

const { server } = await import("../src/index.ts");
const { deriveKey, seal } = await import("../src/session.ts");
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const portalBase = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const sessionKey = deriveKey(SESSION_SECRET, "portal.session.v1");
function victimCookie(): string {
  const now = Math.floor(Date.now() / 1000);
  const sealed = seal({ k: "session", sub: VICTIM, org: "acme", iat: now, exp: now + 28800 }, sessionKey);
  return `portal_session=${encodeURIComponent(sealed)}`;
}

async function principalFromCookie(cookie: string | undefined): Promise<string | null> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (cookie) headers.cookie = cookie;
  const response = await fetch(`${portalBase}/`, { headers });
  if (response.status === 401) return null;
  const body = (await response.json()) as { principal?: string | null };
  return body.principal ?? null;
}

interface Attr {
  type: "attr";
  name: string;
  value: string;
}
interface Block {
  type: "block";
  name: string;
  labels: string[];
  body: string;
}
type Node = Attr | Block;

function skipSpace(source: string, index: number): number {
  let i = index;
  while (i < source.length) {
    const char = source[i];
    if (char === " " || char === "\t" || char === "\r" || char === "\n") {
      i++;
      continue;
    }
    if (char === "#" || (char === "/" && source[i + 1] === "/")) {
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    break;
  }
  return i;
}

function readString(source: string, index: number): { value: string; next: number } {
  if (source[index] !== '"') throw new Error("expected string");
  let i = index + 1;
  let value = "";
  while (i < source.length) {
    const char = source[i];
    if (char === "\\") {
      value += source[i + 1] ?? "";
      i += 2;
      continue;
    }
    if (char === '"') return { value, next: i + 1 };
    value += char;
    i++;
  }
  throw new Error("unterminated string");
}

function readBalanced(source: string, open: number): { body: string; next: number } {
  let depth = 0;
  let i = open;
  let inString = false;
  while (i < source.length) {
    const char = source[i];
    if (inString) {
      if (char === "\\") {
        i += 2;
        continue;
      }
      if (char === '"') inString = false;
      i++;
      continue;
    }
    if (char === '"') {
      inString = true;
      i++;
      continue;
    }
    if (char === "{") depth++;
    if (char === "}") {
      depth--;
      if (depth === 0) return { body: source.slice(open + 1, i), next: i + 1 };
    }
    i++;
  }
  throw new Error("unclosed block");
}

function readExpr(source: string, index: number): { value: string; next: number } {
  const start = index;
  let depth = 0;
  let inString = false;
  let i = index;
  while (i < source.length) {
    const char = source[i];
    if (inString) {
      if (char === "\\") {
        i += 2;
        continue;
      }
      if (char === '"') inString = false;
      i++;
      continue;
    }
    if (char === '"') {
      inString = true;
      i++;
      continue;
    }
    if (char === "(" || char === "[" || char === "{") depth++;
    else if (char === ")" || char === "]" || char === "}") {
      if (depth === 0) break;
      depth--;
    } else if ((char === "\n" || char === "#") && depth === 0) break;
    i++;
  }
  return { value: source.slice(start, i).trim(), next: i };
}

function parseBody(source: string): Node[] {
  const nodes: Node[] = [];
  let i = 0;
  while (i < source.length) {
    i = skipSpace(source, i);
    if (i >= source.length) break;
    const ident = /^[A-Za-z_][A-Za-z0-9_]*/.exec(source.slice(i));
    if (!ident) throw new Error(`cannot parse template near ${JSON.stringify(source.slice(i, i + 40))}`);
    const name = ident[0];
    i = skipSpace(source, i + name.length);
    if (source[i] === "=") {
      const expr = readExpr(source, skipSpace(source, i + 1));
      nodes.push({ type: "attr", name, value: expr.value });
      i = expr.next;
      continue;
    }
    const labels: string[] = [];
    while (source[i] === '"') {
      const label = readString(source, i);
      labels.push(label.value);
      i = skipSpace(source, label.next);
    }
    if (source[i] !== "{") throw new Error(`expected block after ${name}`);
    const block = readBalanced(source, i);
    nodes.push({ type: "block", name, labels, body: block.body });
    i = block.next;
  }
  return nodes;
}

function attr(nodes: Node[], name: string): string | undefined {
  const found = nodes.find((node): node is Attr => node.type === "attr" && node.name === name);
  return found?.value;
}

function blocks(nodes: Node[], name: string): Block[] {
  return nodes.filter((node): node is Block => node.type === "block" && node.name === name);
}

function resources(source: string, type: string): Array<{ name: string; body: string }> {
  const found: Array<{ name: string; body: string }> = [];
  const marker = `resource "${type}"`;
  let from = 0;
  while (from < source.length) {
    const at = source.indexOf(marker, from);
    if (at < 0) break;
    let i = skipSpace(source, at + marker.length);
    if (source[i] !== '"') {
      from = at + marker.length;
      continue;
    }
    const name = readString(source, i);
    i = skipSpace(source, name.next);
    if (source[i] !== "{") throw new Error(`expected body for ${type}.${name.value}`);
    const body = readBalanced(source, i);
    found.push({ name: name.value, body: body.body });
    from = body.next;
  }
  return found;
}

function splitTernary(expr: string): [string, string, string] | undefined {
  let depth = 0;
  let inString = false;
  let question = -1;
  for (let i = 0; i < expr.length; i++) {
    const char = expr[i];
    if (inString) {
      if (char === "\\") {
        i++;
        continue;
      }
      if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === "(" || char === "[" || char === "{") depth++;
    else if (char === ")" || char === "]" || char === "}") depth--;
    else if (char === "?" && depth === 0 && question < 0) question = i;
    else if (char === ":" && depth === 0 && question >= 0) {
      return [expr.slice(0, question).trim(), expr.slice(question + 1, i).trim(), expr.slice(i + 1).trim()];
    }
  }
  return undefined;
}

function evalExpr(expr: string, certificateArn: string): unknown {
  const value = expr.trim();
  if (value === "null") return null;
  if (value === "true") return true;
  if (value === "false") return false;
  if (/^-?\d+$/.test(value)) return Number(value);
  if (value.startsWith('"')) return readString(value, 0).value;
  if (value === "var.certificate_arn") return certificateArn;
  const ternary = splitTernary(value);
  if (ternary) {
    const [cond, whenTrue, whenFalse] = ternary;
    const empty = cond.match(/^var\.certificate_arn\s*(==|!=)\s*""$/);
    if (!empty) throw new Error(`unsupported condition ${cond}`);
    const isEmpty = certificateArn === "";
    const takeTrue = empty[1] === "==" ? isEmpty : !isEmpty;
    return evalExpr(takeTrue ? whenTrue : whenFalse, certificateArn);
  }
  if (value.startsWith("[")) {
    const inner = value.slice(1, value.lastIndexOf("]"));
    if (inner.trim() === "") return [];
    return splitList(inner).map((item) => evalExpr(item, certificateArn));
  }
  if (/^[A-Za-z_][A-Za-z0-9_.]*$/.test(value)) return value;
  throw new Error(`unsupported template expression ${value}`);
}

function splitList(inner: string): string[] {
  const items: string[] = [];
  let depth = 0;
  let inString = false;
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    const char = inner[i];
    if (inString) {
      if (char === "\\") {
        i++;
        continue;
      }
      if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === "(" || char === "[" || char === "{") depth++;
    else if (char === ")" || char === "]" || char === "}") depth--;
    else if (char === "," && depth === 0) {
      items.push(inner.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = inner.slice(start).trim();
  if (tail) items.push(tail);
  return items;
}

function stringList(expr: string | undefined, certificateArn: string): string[] {
  if (expr === undefined) return [];
  const value = evalExpr(expr, certificateArn);
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error(`expected string list, got ${JSON.stringify(value)}`);
  }
  return value;
}

interface Origin {
  id: string;
  domain: string;
  httpPort: number;
  httpsPort: number;
  protocolPolicy: string;
}

interface Behavior {
  targetOriginId: string;
  viewerProtocol: string;
  cookieForward: string;
  cookieNames: string[];
  headers: string[];
}

interface Listener {
  loadBalancer: string;
  port: number;
  protocol: string;
}

function stringAttr(nodes: Node[], name: string, certificateArn: string): string {
  const expr = attr(nodes, name);
  if (expr === undefined) throw new Error(`missing ${name}`);
  const value = evalExpr(expr, certificateArn);
  if (typeof value !== "string") throw new Error(`${name} is not a string`);
  return value;
}

function numberAttr(nodes: Node[], name: string, certificateArn: string): number {
  const expr = attr(nodes, name);
  if (expr === undefined) throw new Error(`missing ${name}`);
  const value = evalExpr(expr, certificateArn);
  if (typeof value !== "number") throw new Error(`${name} is not a number`);
  return value;
}

function distributionModel(source: string, certificateArn: string): { origins: Origin[]; behaviors: Behavior[] } {
  const distributions = resources(source, "aws_cloudfront_distribution");
  const origins: Origin[] = [];
  const behaviors: Behavior[] = [];
  for (const distribution of distributions) {
    const top = parseBody(distribution.body);
    for (const origin of blocks(top, "origin")) {
      const nodes = parseBody(origin.body);
      const custom = blocks(nodes, "custom_origin_config")[0];
      if (!custom) continue;
      const config = parseBody(custom.body);
      origins.push({
        id: stringAttr(nodes, "origin_id", certificateArn),
        domain: stringAttr(nodes, "domain_name", certificateArn),
        httpPort: numberAttr(config, "http_port", certificateArn),
        httpsPort: numberAttr(config, "https_port", certificateArn),
        protocolPolicy: stringAttr(config, "origin_protocol_policy", certificateArn),
      });
    }
    for (const behavior of [...blocks(top, "default_cache_behavior"), ...blocks(top, "ordered_cache_behavior")]) {
      const nodes = parseBody(behavior.body);
      const forwarded = blocks(nodes, "forwarded_values")[0];
      let cookieForward = "none";
      let cookieNames: string[] = [];
      let headers: string[] = [];
      if (forwarded) {
        const forwardedNodes = parseBody(forwarded.body);
        headers = stringList(attr(forwardedNodes, "headers"), certificateArn);
        const cookies = blocks(forwardedNodes, "cookies")[0];
        if (cookies) {
          const cookieNodes = parseBody(cookies.body);
          cookieForward = stringAttr(cookieNodes, "forward", certificateArn);
          cookieNames = stringList(attr(cookieNodes, "whitelisted_names"), certificateArn);
        }
      }
      behaviors.push({
        targetOriginId: stringAttr(nodes, "target_origin_id", certificateArn),
        viewerProtocol: stringAttr(nodes, "viewer_protocol_policy", certificateArn),
        cookieForward,
        cookieNames,
        headers,
      });
    }
  }
  return { origins, behaviors };
}

function listenersFor(source: string, certificateArn: string): Listener[] {
  return resources(source, "aws_lb_listener").map((listener) => {
    const nodes = parseBody(listener.body);
    const target = attr(nodes, "load_balancer_arn");
    if (!target) throw new Error("listener has no load balancer");
    return {
      loadBalancer: target,
      port: numberAttr(nodes, "port", certificateArn),
      protocol: stringAttr(nodes, "protocol", certificateArn),
    };
  });
}

function forwardsPortalSession(behavior: Behavior): boolean {
  if (behavior.cookieForward === "all" || behavior.cookieForward === "*") return true;
  if (behavior.cookieForward === "none") return false;
  if (behavior.cookieForward === "whitelist") {
    return behavior.cookieNames.some((name) => name === "portal_session" || name === "*");
  }
  throw new Error(`unsupported cookie forward ${behavior.cookieForward}`);
}

function httpsViewerUsesCleartext(origin: Origin): boolean {
  if (origin.protocolPolicy === "http-only") return true;
  if (origin.protocolPolicy === "https-only" || origin.protocolPolicy === "match-viewer") return false;
  throw new Error(`unsupported origin protocol ${origin.protocolPolicy}`);
}

function cleartextSessionHop(
  source: string,
  certificateArn: string,
): { origin: string; port: number } | undefined {
  const model = distributionModel(source, certificateArn);
  const listeners = listenersFor(source, certificateArn);
  for (const behavior of model.behaviors) {
    if (!forwardsPortalSession(behavior)) continue;
    const origin = model.origins.find((candidate) => candidate.id === behavior.targetOriginId);
    if (!origin) continue;
    if (!httpsViewerUsesCleartext(origin)) continue;
    const albRef = /aws_lb\.([A-Za-z0-9_]+)/.exec(origin.domain);
    if (!albRef) continue;
    const accepts = listeners.some(
      (listener) =>
        listener.protocol === "HTTP" &&
        listener.port === origin.httpPort &&
        listener.loadBalancer.includes(`aws_lb.${albRef[1]}`),
    );
    if (!accepts) continue;
    return { origin: origin.domain, port: origin.httpPort };
  }
  return undefined;
}

function scaffoldedEdge(): { certificateArn: string; preservedCertificateArn: string; mainSha256: string } {
  const script = `
    import { createHash } from "node:crypto";
    import { readFileSync } from "node:fs";
    import { awsScaffold } from "./src/provider-scaffold.ts";
    import { declaredVariables, terraformVars } from "./src/terraform.ts";
    const config = {
      contract: 1,
      orgId: "acme",
      publicUrl: "https://acme.example.com",
      target: "aws",
      services: ["core", "web-ui", "admin", "portal", "auth"],
      plugins: [],
      skills: [],
      env: { core: { AWS_DEPLOY_IMAGE: "acme-qm-sandbox" } },
      imageOverrides: {},
      sandbox: { app: "acme-sandboxes" },
      aws: {
        accountId: "123456789012",
        region: "us-west-2",
        cluster: "acme-qm",
        deployRoleArn: "arn:aws:iam::123456789012:role/acme-qm-github-deploy",
        secretsPrefix: "acme/qm/",
        imageLabel: "latest",
        networking: { cloudMapNamespace: "acme.internal" },
        services: {
          core: { ecrRepository: "acme-qm-core", ecsService: "acme-qm-core", cpu: 2048, memory: 4096 },
          "web-ui": { ecrRepository: "acme-qm-web-ui", ecsService: "acme-qm-web-ui", cpu: 512, memory: 1024 },
          admin: { ecrRepository: "acme-qm-admin", ecsService: "acme-qm-admin", cpu: 512, memory: 1024 },
          portal: { ecrRepository: "acme-qm-portal", ecsService: "acme-qm-portal", cpu: 512, memory: 1024 },
          auth: { ecrRepository: "acme-qm-auth", ecsService: "acme-qm-auth", cpu: 256, memory: 512 },
        },
      },
    };
    const files = awsScaffold.files(config);
    const main = files.find((file) => file.segments.join("/") === "infra/main.tf")?.content;
    const tfvars = files.find((file) => file.segments.join("/") === "infra/terraform.tfvars")?.content;
    if (!main || !tfvars) throw new Error("scaffold did not emit the AWS edge");
    const template = readFileSync("templates/aws/main.tf", "utf8");
    if (main !== template) throw new Error("scaffold rewrote the AWS template");
    const declared = declaredVariables(readFileSync("templates/aws/variables.tf", "utf8"));
    const certificateLine = tfvars.match(/^certificate_arn\\s*=\\s*("(?:[^"\\\\]|\\\\.)*")\\s*$/m);
    if (!certificateLine) throw new Error("scaffold omitted certificate_arn");
    const certificateArn = JSON.parse(certificateLine[1]);
    const preserved = terraformVars(
      config,
      tfvars.replace(certificateLine[0], 'certificate_arn     = "arn:aws:acm:us-west-2:123456789012:certificate/abc"'),
      declared,
    );
    const preservedLine = preserved.match(/^certificate_arn\\s*=\\s*("(?:[^"\\\\]|\\\\.)*")\\s*$/m);
    if (!preservedLine) throw new Error("re-render dropped certificate_arn");
    process.stdout.write(JSON.stringify({
      certificateArn,
      preservedCertificateArn: JSON.parse(preservedLine[1]),
      mainSha256: createHash("sha256").update(main).digest("hex"),
    }));
  `;
  const ran = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "--eval", script], {
    cwd: cliRoot,
    encoding: "utf8",
  });
  if (ran.status !== 0) {
    throw new Error(ran.stderr || ran.stdout || "could not render the AWS scaffold");
  }
  return JSON.parse(ran.stdout) as { certificateArn: string; preservedCertificateArn: string; mainSha256: string };
}

test("AWS portal origin does not carry a replayable session cookie in cleartext", async () => {
  const cookie = victimCookie();
  const actedAs = await principalFromCookie(cookie);
  assert.equal(actedAs, VICTIM);
  assert.equal(await principalFromCookie(undefined), null);

  const edge = scaffoldedEdge();
  const template = readFileSync(new URL("../../../cli/templates/aws/main.tf", import.meta.url), "utf8");
  assert.equal(createHash("sha256").update(template).digest("hex"), edge.mainSha256);

  const scenarios = [
    { name: "shipped empty certificate", certificateArn: edge.certificateArn },
    { name: "preserved operator certificate", certificateArn: edge.preservedCertificateArn },
  ];
  for (const scenario of scenarios) {
    const hop = cleartextSessionHop(template, scenario.certificateArn);
    if (!hop) continue;
    assert.equal(
      actedAs,
      null,
      `${scenario.name} sends the viewer portal_session to ${hop.origin} on cleartext HTTP port ${hop.port}, and replaying that cookie acts as ${actedAs}`,
    );
  }
});

test.after(() => {
  server.close();
  upstream.close();
});
