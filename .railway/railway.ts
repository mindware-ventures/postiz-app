import {
  bucket,
  defineRailway,
  fn,
  github,
  image,
  postgres,
  project,
  redis,
  service,
  volume,
} from 'railway/iac';

// Self-hosted Postiz on Railway (project "postiz", workspace Mindware Ventures).
// Preview with `railway config plan`, apply with `railway config apply` from this repo, linked to the
// postiz project only. A whole-project apply deletes anything not listed in resources[], so keep every
// service, database and volume declared here.
//
// Shared variables (Railway > postiz > Variables > Shared), set in the dashboard, never committed:
//   JWT_SECRET       random, signs sessions. Changing it signs everyone out.
//   PUBLIC_DOMAIN    the host the app is served on (postiz.mindware.ventures).
//   INSTAGRAM_APP_ID / INSTAGRAM_APP_SECRET   Instagram API with Instagram Login (an older Meta app: new
//                                             Meta apps no longer get Instagram Login)
//   FACEBOOK_APP_ID / FACEBOOK_APP_SECRET     Facebook Login / Instagram via Facebook pages (same Meta app)
//   TIKTOK_CLIENT_ID / TIKTOK_CLIENT_SECRET   own TikTok developer app (posts stay private until TikTok audits it)
//   YOUTUBE_CLIENT_ID / YOUTUBE_CLIENT_SECRET Google OAuth client: Postiz uses it for "Continue with Google"
//                                             sign-in and for YouTube
// A social key left unset resolves to empty and that provider stays off.
export default defineRailway((ctx) => {
  const region = 'asia-southeast1-eqsg3a';
  const replicas = { [region]: 1 };
  const PUBLIC_URL = 'https://${{shared.PUBLIC_DOMAIN}}';

  const Postgres = postgres('Postgres', { region });
  const Redis = redis('Redis', { region });

  // Postiz runs scheduled posting, token refresh and the rest of its background jobs on Temporal.
  // auto-setup creates its own databases on the Postgres above; SQL visibility, no Elasticsearch.
  // SQL visibility allows only 3 Text search attributes and Postiz registers 2 (organizationId, postId),
  // so auto-setup's sample Custom*Field attributes stay off. Single node, so it broadcasts on loopback.
  const temporal = service('temporal', {
    source: image('temporalio/auto-setup:1.28.1'),
    replicas,
    networking: {},
    env: {
      DB: 'postgres12',
      DB_PORT: Postgres.env.PGPORT,
      POSTGRES_SEEDS: Postgres.env.RAILWAY_PRIVATE_DOMAIN,
      POSTGRES_USER: Postgres.env.PGUSER,
      POSTGRES_PWD: Postgres.env.PGPASSWORD,
      ENABLE_ES: 'false',
      BIND_ON_IP: '0.0.0.0',
      TEMPORAL_BROADCAST_ADDRESS: '127.0.0.1',
      DBNAME: 'temporal_main',
      VISIBILITY_DBNAME: 'temporal_vis',
      SKIP_ADD_CUSTOM_SEARCH_ATTRIBUTES: 'true',
      DEFAULT_NAMESPACE: 'default',
      SKIP_DEFAULT_NAMESPACE_CREATION: 'false',
    },
  });

  const uploads = volume('postiz-uploads', { region });

  // One container: nginx on 5000 in front of the backend (3000), frontend (4200) and orchestrator,
  // all under pm2 (see Dockerfile.dev and var/docker/nginx.conf). Built from this fork's main branch.
  const postiz = service('postiz', {
    source: github('mindware-ventures/postiz-app', { branch: 'main' }),
    build: { builder: 'DOCKERFILE', dockerfilePath: 'Dockerfile.dev' },
    deploy: { restartPolicyType: 'ON_FAILURE', restartPolicyMaxRetries: 10 },
    replicas,
    volumeMounts: { '/uploads': uploads },
    networking: {
      customDomains: {
        'postiz.mindware.ventures': { port: 5000 },
      },
    },
    env: {
      RAILWAY_DOCKERFILE_PATH: 'Dockerfile.dev',
      // The backend's port. nginx listens on 5000 (the domain's target); PORT=5000 makes the backend
      // fight nginx for it.
      PORT: '3000',
      MAIN_URL: PUBLIC_URL,
      FRONTEND_URL: PUBLIC_URL,
      NEXT_PUBLIC_BACKEND_URL: `${PUBLIC_URL}/api`,
      BACKEND_INTERNAL_URL: 'http://localhost:3000',
      JWT_SECRET: ctx.shared.JWT_SECRET,
      DATABASE_URL: Postgres.env.DATABASE_URL,
      REDIS_URL: Redis.env.REDIS_URL,
      TEMPORAL_ADDRESS: '${{temporal.RAILWAY_PRIVATE_DOMAIN}}:7233',
      TEMPORAL_NAMESPACE: 'default',
      IS_GENERAL: 'true',
      // Set to 'true' once the first account exists.
      DISABLE_REGISTRATION: 'false',
      // Media lives on the postiz-uploads volume and is served from <PUBLIC_URL>/uploads, which is
      // the public URL Instagram and TikTok fetch from.
      STORAGE_PROVIDER: 'local',
      UPLOAD_DIRECTORY: '/uploads',
      NEXT_PUBLIC_UPLOAD_DIRECTORY: '/uploads',
      API_LIMIT: '30',
      NX_ADD_PLUGINS: 'false',
      NODE_OPTIONS: '--max-old-space-size=4096',
      INSTAGRAM_APP_ID: ctx.shared.INSTAGRAM_APP_ID,
      INSTAGRAM_APP_SECRET: ctx.shared.INSTAGRAM_APP_SECRET,
      FACEBOOK_APP_ID: ctx.shared.FACEBOOK_APP_ID,
      FACEBOOK_APP_SECRET: ctx.shared.FACEBOOK_APP_SECRET,
      TIKTOK_CLIENT_ID: ctx.shared.TIKTOK_CLIENT_ID,
      TIKTOK_CLIENT_SECRET: ctx.shared.TIKTOK_CLIENT_SECRET,
      YOUTUBE_CLIENT_ID: ctx.shared.YOUTUBE_CLIENT_ID,
      YOUTUBE_CLIENT_SECRET: ctx.shared.YOUTUBE_CLIENT_SECRET,
    },
  });

  // Public media for Instagram/TikTok scheduling (Postiz pulls from the gateway). The evenworth/marketing
  // outbox workflow PUTs files with a GitHub OIDC token; GET /m/<key> is public. Moved here from the
  // evenworth project; keep it declared so a whole-project `config apply` doesn't delete it.
  const socialMedia = bucket('social-media', { region: 'sin' });
  const mediaGateway = fn('media-gateway', {
    codeFile: './functions/media-gateway.ts',
    replicas,
    networking: {
      serviceDomains: {
        'media-gateway-production-8d58933f.up.railway.app': {},
      },
    },
    env: {
      BUCKET_NAME: '${{social-media.BUCKET}}',
      BUCKET_ACCESS_KEY_ID: '${{social-media.ACCESS_KEY_ID}}',
      BUCKET_SECRET_ACCESS_KEY: '${{social-media.SECRET_ACCESS_KEY}}',
      BUCKET_ENDPOINT: '${{social-media.ENDPOINT}}',
      OIDC_AUDIENCE: 'evenworth-media-gateway',
      OUTBOX_REPO: 'evenworth/marketing',
      OUTBOX_REF: 'refs/heads/claude/project-thread-k81ww0',
      OUTBOX_WORKFLOW: '.github/workflows/outbox.yml',
    },
  });

  return project('postiz', {
    id: '34999f7c-2df1-4967-9d86-bf0b556d6b85',
    variables: { managed: true },
    resources: [Postgres, Redis, temporal, postiz, uploads, socialMedia, mediaGateway],
  });
});
