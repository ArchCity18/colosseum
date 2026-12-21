// Browsers and crawlers still ask for /favicon.ico by name. Serve the same
// SVG mark as /icon.svg at that path so it never 404s.
const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#0a0f0c"/><g fill="none" stroke="#d3a24f" stroke-width="3"><path d="M14 50V30a18 14 0 0 1 36 0v20"/><path d="M14 38h36"/><path d="M22 50V38a4 5 0 0 1 8 0v12"/><path d="M36 50V38a4 5 0 0 1 8 0v12"/></g><path d="M10 54h44" stroke="#57a773" stroke-width="3" stroke-linecap="round"/></svg>`;

export function GET() {
  return new Response(svg, {
    headers: {
      "Content-Type": "image/svg+xml",
      "Cache-Control": "public, max-age=86400",
    },
  });
}
