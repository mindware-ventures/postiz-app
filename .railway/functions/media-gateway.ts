// Social media gateway (Railway Function, Bun), in the postiz Railway project.
// GET  /m/<key>       public read of a file in the social-media bucket (Postiz pulls from here)
// PUT  /upload/<key>  write a file; needs a GitHub Actions OIDC token from the outbox workflow
// GET  /health        liveness
// Declared in the postiz-app .railway/railway.ts so a whole-project `railway config apply` keeps it.
import { S3Client } from 'bun';
import { createRemoteJWKSet, jwtVerify } from 'jose';

const env = Bun.env;
const ISSUER = 'https://token.actions.githubusercontent.com';
const JWKS = createRemoteJWKSet(new URL(`${ISSUER}/.well-known/jwks`));
const MAX_BYTES = 200 * 1024 * 1024;

function client(virtualHostedStyle: boolean) {
  return new S3Client({
    accessKeyId: env.BUCKET_ACCESS_KEY_ID,
    secretAccessKey: env.BUCKET_SECRET_ACCESS_KEY,
    bucket: env.BUCKET_NAME,
    endpoint: env.BUCKET_ENDPOINT,
    // Railway buckets sign with "auto", whatever region they live in.
    region: env.BUCKET_SIGNING_REGION || 'auto',
    virtualHostedStyle,
  });
}
const clients = [client(true), client(false)];

const TYPES: Record<string, string> = {
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  mp3: 'audio/mpeg',
  txt: 'text/plain; charset=utf-8',
  json: 'application/json',
};
const typeOf = (key: string) =>
  TYPES[key.split('.').pop()?.toLowerCase() ?? ''] ??
  'application/octet-stream';

function validKey(key: string) {
  return (
    key.length > 0 &&
    key.length <= 512 &&
    /^[A-Za-z0-9._\/-]+$/.test(key) &&
    !key.split('/').some((p) => p === '' || p === '.' || p === '..')
  );
}

async function authorized(req: Request) {
  const h = req.headers.get('authorization') ?? '';
  const token = h.toLowerCase().startsWith('bearer ') ? h.slice(7).trim() : '';
  if (!token) return 'missing token';
  try {
    const { payload } = await jwtVerify(token, JWKS, {
      issuer: ISSUER,
      audience: env.OIDC_AUDIENCE,
    });
    if (payload.repository !== env.OUTBOX_REPO) return 'wrong repository';
    if (payload.ref !== env.OUTBOX_REF) return 'wrong ref';
    const wf = String(payload.workflow_ref ?? '');
    if (!wf.startsWith(`${env.OUTBOX_REPO}/${env.OUTBOX_WORKFLOW}@`))
      return 'wrong workflow';
    return null;
  } catch (e) {
    return `invalid token: ${(e as Error).message}`;
  }
}

async function put(key: string, body: ArrayBuffer) {
  let last: unknown;
  for (const c of clients) {
    try {
      await c.write(key, body, { type: typeOf(key) });
      return;
    } catch (e) {
      last = e;
    }
  }
  throw last;
}

async function get(key: string, req: Request) {
  for (const c of clients) {
    const f = c.file(key);
    try {
      const stat = await f.stat();
      const size = stat.size;
      const headers: Record<string, string> = {
        'content-type': typeOf(key),
        'accept-ranges': 'bytes',
        'cache-control': 'public, max-age=3600',
      };
      const range = req.headers.get('range')?.match(/^bytes=(\d*)-(\d*)$/);
      if (range && (range[1] || range[2])) {
        let start = range[1]
          ? Number(range[1])
          : Math.max(0, size - Number(range[2]));
        let end = range[1] && range[2] ? Number(range[2]) : size - 1;
        end = Math.min(end, size - 1);
        if (start > end)
          return new Response(null, {
            status: 416,
            headers: { 'content-range': `bytes */${size}` },
          });
        headers['content-range'] = `bytes ${start}-${end}/${size}`;
        headers['content-length'] = String(end - start + 1);
        if (req.method === 'HEAD')
          return new Response(null, { status: 206, headers });
        return new Response(f.slice(start, end + 1).stream(), {
          status: 206,
          headers,
        });
      }
      headers['content-length'] = String(size);
      if (req.method === 'HEAD')
        return new Response(null, { status: 200, headers });
      return new Response(f.stream(), { status: 200, headers });
    } catch (e) {
      const msg = String((e as Error)?.message ?? e);
      if (/NoSuchKey|not found|404/i.test(msg))
        return new Response('not found', { status: 404 });
    }
  }
  return new Response('not found', { status: 404 });
}

Bun.serve({
  port: Number(env.PORT ?? 8080),
  maxRequestBodySize: MAX_BYTES,
  async fetch(req) {
    const url = new URL(req.url);
    const path = decodeURIComponent(url.pathname);
    if (path === '/health') return Response.json({ ok: true });
    if (
      (req.method === 'GET' || req.method === 'HEAD') &&
      path.startsWith('/m/')
    ) {
      const key = path.slice(3);
      if (!validKey(key)) return new Response('bad key', { status: 400 });
      return get(key, req);
    }
    if (req.method === 'PUT' && path.startsWith('/upload/')) {
      const key = path.slice(8);
      if (!validKey(key)) return new Response('bad key', { status: 400 });
      const why = await authorized(req);
      if (why) return new Response(why, { status: 401 });
      const body = await req.arrayBuffer();
      if (body.byteLength === 0)
        return new Response('empty body', { status: 400 });
      try {
        await put(key, body);
      } catch (e) {
        console.error('upload failed', key, e);
        return new Response('storage error', { status: 502 });
      }
      console.log('stored', key, body.byteLength);
      return Response.json({ key, bytes: body.byteLength });
    }
    return new Response('not found', { status: 404 });
  },
});
