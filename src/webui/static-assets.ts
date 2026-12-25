import { existsSync, readFileSync, statSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

export function defaultStaticDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return resolve(here, '..', 'webui-assets');
}

export function createStaticAssetHandler(staticDir: string, basePath: string) {
  return function serveStatic(res: ServerResponse, pathname: string): void {
    if (!existsSync(staticDir)) {
      res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Isla Memory WebUI frontend assets are not built. Run "npm run build:webui" first.');
      return;
    }

    const trimmed = pathname.replace(/^\/+/, '');
    const candidate = trimmed ? resolve(staticDir, trimmed) : join(staticDir, 'index.html');
    const safeInside =
      candidate === staticDir || candidate.startsWith(`${staticDir}\\`) || candidate.startsWith(`${staticDir}/`);
    const targetFile =
      safeInside && existsSync(candidate) && statSync(candidate).isFile() ? candidate : join(staticDir, 'index.html');

    if (!existsSync(targetFile)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }

    const ext = extname(targetFile).toLowerCase();
    const mime = MIME_TYPES[ext] ?? 'application/octet-stream';
    if (ext === '.html') {
      const html = readFileSync(targetFile, 'utf8').replace(
        '</head>',
        `<script>window.__ISLA_BASE_PATH__=${JSON.stringify(basePath)};</script></head>`,
      );
      res.writeHead(200, {
        'Content-Type': mime,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
      });
      res.end(html);
      return;
    }

    res.writeHead(200, {
      'Content-Type': mime,
      'Cache-Control': 'public, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(readFileSync(targetFile));
  };
}
