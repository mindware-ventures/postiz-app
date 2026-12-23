# Railway

`railway.ts` declares the Railway project `postiz` (Mindware Ventures workspace): Postgres, Redis,
Temporal, and the Postiz app built from this fork with `Dockerfile.dev`.

```bash
cd .railway && npm install          # railway/iac for the CLI to evaluate railway.ts
railway link                        # pick the postiz project, production
railway config plan                 # review, it deletes anything not declared
railway config apply
```

Secrets are shared variables set in the Railway dashboard, listed at the top of `railway.ts`.
