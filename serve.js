/* Tiny local static server for previewing Inkwell.
   Run:  bun serve.js 5173
   Then open http://localhost:5173 (or http://<your-ip>:5173 on the iPad). */

const root = import.meta.dir;
const port = Number(process.argv[2] || process.env.PORT || 5173);
const types = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon'
};

Bun.serve({
  hostname: '127.0.0.1',
  port,
  async fetch(req) {
    const url = new URL(req.url);
    let path = decodeURIComponent(url.pathname);
    if (path.endsWith('/')) path += 'index.html';
    const file = Bun.file(root + path);
    if (!(await file.exists())) {
      return new Response('Not found', { status: 404 });
    }
    const ext = path.slice(path.lastIndexOf('.'));
    return new Response(file, {
      headers: {
        'content-type': types[ext] || 'application/octet-stream',
        'cache-control': 'no-cache'
      }
    });
  }
});

console.log(`Inkwell running at http://127.0.0.1:${port}`);
