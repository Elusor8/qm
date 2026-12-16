import type { IncomingMessage, ServerResponse } from "node:http";
import { verifySignature, type SourceAuth, SOURCE_AUTH_REPLAY_WINDOW_MS } from "../auth/source-auth.ts";

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json" });
  res.end(data);
}

export function contentTypeWithUtf8Charset(contentType: string): string {
  let parameterStart = -1;
  let inQuotes = false;
  let escaped = false;
  for (let i = 0; i < contentType.length; i += 1) {
    const character = contentType[i]!;
    if (escaped) {
      escaped = false;
    } else if (inQuotes && character === "\\") {
      escaped = true;
    } else if (character === '"') {
      inQuotes = !inQuotes;
    } else if (!inQuotes && character === ";") {
      if (parameterStart >= 0 && /^\s*charset\s*=/i.test(contentType.slice(parameterStart, i))) return contentType;
      parameterStart = i + 1;
    }
  }
  if (parameterStart >= 0 && /^\s*charset\s*=/i.test(contentType.slice(parameterStart))) return contentType;
  const mime = contentType.split(";", 1)[0]!.trim().toLowerCase();
  const textual =
    mime.startsWith("text/") ||
    mime === "application/json" ||
    mime === "application/xml" ||
    mime === "application/yaml" ||
    mime === "application/x-yaml" ||
    mime === "application/javascript" ||
    mime === "application/x-javascript" ||
    mime === "application/graphql" ||
    mime === "application/sql" ||
    mime === "application/toml" ||
    mime === "image/svg+xml" ||
    mime.endsWith("+json") ||
    mime.endsWith("+xml") ||
    mime.endsWith("+yaml");
  return textual ? `${contentType}; charset=utf-8` : contentType;
}

export function pipeToResponse(
  res: ServerResponse,
  stream: NodeJS.ReadableStream & { destroy?: () => void },
  errorMessage: string,
): void {
  stream.on("error", () => {
    if (!res.headersSent) sendJson(res, 500, { error: "stream_error", message: errorMessage });
    else res.destroy();
  });
  res.on("close", () => stream.destroy?.());
  stream.pipe(res);
}

export function sendRedirect(res: ServerResponse, location: string): void {
  res.writeHead(302, { location });
  res.end();
}

export function headerValue(req: IncomingMessage, name: string): string | undefined {
  const v = req.headers[name];
  return typeof v === "string" ? v : undefined;
}

export class PayloadTooLargeError extends Error {
  constructor() {
    super("request body too large");
    this.name = "PayloadTooLargeError";
  }
}

const MAX_BODY_BYTES = 1_000_000;

export async function readBodyBytes(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  if (Number(req.headers["content-length"] ?? 0) > maxBytes) throw new PayloadTooLargeError();
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (size <= maxBytes) {
        chunks.push(chunk);
        return;
      }
      cleanup();
      chunks.length = 0;
      reject(new PayloadTooLargeError());
    };
    const onEnd = () => {
      cleanup();
      resolve(Buffer.concat(chunks, size));
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("aborted", onAborted);
    };
    const onAborted = () => onError(new Error("request aborted"));
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAborted);
  });
}

export async function readRawBody(req: IncomingMessage): Promise<string> {
  return (await readBodyBytes(req, MAX_BODY_BYTES)).toString("utf8");
}

export function canonicalPayload(method: string, pathWithQuery: string, tail: string): string {
  return `${method}\n${pathWithQuery}\n${tail}`;
}

export async function verifyOrReject(
  req: IncomingMessage,
  res: ServerResponse,
  secret: string | undefined,
  auth: SourceAuth | null,
  payload: string,
  dedup: boolean,
  allowUnsigned = false,
): Promise<boolean> {
  if (!secret) {
    if (allowUnsigned) return true;
    sendJson(res, 401, { error: "unauthorized", message: "source authentication is not configured" });
    return false;
  }
  const signature = String(req.headers["x-signature"] ?? "");
  const timestamp = Number(req.headers["x-timestamp"] ?? NaN);
  const r =
    dedup && auth
      ? await auth.verify({ signature, timestamp, body: payload, eventId: signature })
      : verifySignature(secret, { signature, timestamp, body: payload }, Date.now(), SOURCE_AUTH_REPLAY_WINDOW_MS);
  if (!r.ok) {
    sendJson(res, 401, { error: "unauthorized", message: r.reason });
    return false;
  }
  return true;
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

export function contentDispositionAttachment(name: string, kind: "attachment" | "inline" = "attachment"): string {
  const fallback = name.replace(/[\r\n"\\]/g, "_").replace(/[^\x20-\x7e]/g, "_") || "download";
  return `${kind}; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}
