import { marked } from "marked";
import DOMPurify, { type Config } from "dompurify";

export const MARKDOWN_SANITIZE_CONFIG: Config = {
  USE_PROFILES: { html: true, mathMl: true, svg: true },
  ADD_TAGS: ["annotation", "semantics"],
  ADD_ATTR: ["target", "encoding"],
};

const SANDBOX_WORKSPACE_LINK = /\shref=(["'])sandbox:\/home\/sprite\/workspace\/([^"']+)\1/gi;

function decodedWorkspacePath(path: string): string | null {
  const segments: string[] = [];
  for (const encoded of path.split("/")) {
    let segment: string;
    try {
      segment = decodeURIComponent(encoded);
    } catch {
      return null;
    }
    if (!segment || segment === "." || segment === ".." || segment.includes("/")) return null;
    segments.push(segment);
  }
  return segments.length > 0 ? segments.join("/") : null;
}

export function rewriteSandboxFileLinks(html: string, conversationScope?: string | null): string {
  return html.replace(SANDBOX_WORKSPACE_LINK, (match, quote: string, path: string) => {
    const workspacePath = decodedWorkspacePath(path);
    if (!workspacePath) return match;
    const qs = new URLSearchParams({ path: workspacePath });
    if (conversationScope) qs.set("scope", conversationScope);
    const href = `/api/files/workspace/content?${qs.toString().replace(/&/g, "&amp;")}`;
    return ` href=${quote}${href}${quote}`;
  });
}

let conversationScope: () => string | null = () => null;
let installed = false;

export function installMarkdownSanitizer(scope?: () => string | null): void {
  if (scope) conversationScope = scope;
  if (installed) return;
  installed = true;
  marked.use({
    hooks: {
      postprocess: (html: string) =>
        String(DOMPurify.sanitize(rewriteSandboxFileLinks(html, conversationScope()), MARKDOWN_SANITIZE_CONFIG)),
    },
  });
}
