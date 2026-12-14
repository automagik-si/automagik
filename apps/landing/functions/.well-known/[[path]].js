// Prevent Cloudflare Pages SPA fallback from serving 200 text/html for unknown /.well-known/* paths
// (such as /.well-known/mcp.json). automagik.si does not host an MCP server directly; Workit's
// hosted Streamable HTTP MCP server lives at https://workit.automagik.si/mcp.
const HEADERS = Object.freeze({
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'X-Robots-Tag': 'noindex, nofollow',
})

export function onRequest({ request }) {
  const isHead = request?.method?.toUpperCase() === 'HEAD'
  return new Response(isHead ? null : JSON.stringify({ error: 'not_found' }), {
    status: 404,
    headers: HEADERS,
  })
}
