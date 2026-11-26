// Loopback HTTP server for the headless page: the prebuilt reader app under
// `/<token>/app/`, and read-only files inside the workspace root under
// `/<token>/fs/<absolute path>` (images, and HEAD probes for link targets).
// The random token keeps other local processes from guessing URLs.

import { randomBytes } from "node:crypto";
import { createReadStream, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, resolve, sep } from "node:path";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".map": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".md": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

export interface FileServer {
  /** Origin + token prefix, e.g. `http://127.0.0.1:5555/abc123`. */
  base: string;
  appUrl: string;
  fsBase: string;
  close(): void;
}

function isInside(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}

function sendFile(req: IncomingMessage, res: ServerResponse, path: string, cors: boolean) {
  let size: number;
  try {
    const stat = statSync(path);
    if (!stat.isFile()) throw new Error("not a file");
    size = stat.size;
  } catch {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, {
    "content-type": MIME[extname(path).toLowerCase()] ?? "application/octet-stream",
    "content-length": size,
    "cache-control": "no-store",
    ...(cors ? { "access-control-allow-origin": "*" } : {}),
  });
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  createReadStream(path).pipe(res);
}

export function startServer(options: {
  appDir: string;
  workspaceRoot: string;
  /** Allow cross-origin reads of /fs (dev mode, page served by Vite). */
  cors: boolean;
}): Promise<FileServer> {
  const token = randomBytes(12).toString("hex");
  const appDir = resolve(options.appDir);
  const root = resolve(options.workspaceRoot);

  const server = createServer((req, res) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405).end();
      return;
    }
    const url = new URL(req.url ?? "/", "http://localhost");
    const prefix = `/${token}/`;
    if (!url.pathname.startsWith(prefix)) {
      res.writeHead(404).end();
      return;
    }
    const rest = url.pathname.slice(prefix.length);
    let decoded: string;
    try {
      decoded = decodeURIComponent(rest);
    } catch {
      res.writeHead(400).end();
      return;
    }
    if (decoded.startsWith("app/")) {
      const path = resolve(appDir, decoded.slice("app/".length) || "index.html");
      if (!isInside(path, appDir)) return void res.writeHead(403).end();
      sendFile(req, res, path, false);
      return;
    }
    if (decoded.startsWith("fs/")) {
      const path = resolve("/", decoded.slice("fs/".length));
      if (!isInside(path, root)) return void res.writeHead(403).end();
      sendFile(req, res, path, options.cors);
      return;
    }
    res.writeHead(404).end();
  });

  return new Promise((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      const base = `http://127.0.0.1:${port}/${token}`;
      resolvePromise({
        base,
        appUrl: `${base}/app/index.html`,
        fsBase: `${base}/fs`,
        close: () => server.close(),
      });
    });
  });
}
