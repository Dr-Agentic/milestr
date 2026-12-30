# Milestr MCP and local cloud development

## Local MCP

```sh
milestr --agent builder --data /path/to/project mcp
```

Configure an MCP client to run this command over stdio. The server uses `--data`,
then `MILESTR_DATA`, then the current directory. Local MCP writes stay local.
Publishing is disabled unless the server starts with `--allow-publish`; even then,
each publish call requires `confirm: true` and an existing Wrangler login and
Cloudflare Pages project.

## Dedicated stdio bridge to hosted MCP

```sh
MILESTR_TOKEN=<agent-or-oauth-token> milestr mcp --remote --server http://127.0.0.1:8787
```

Starts a dedicated stdio bridge that forwards JSON-RPC messages between an MCP
stdio client and the hosted `POST /mcp` endpoint using Bearer authentication.
Never pass tokens as command-line arguments; use `MILESTR_TOKEN` or stored credentials.

## Local backend

```sh
npm run cloud:local
```

Open http://127.0.0.1:8787 and sign in as one of the two development users.
The local server binds only to loopback addresses. It stores DynamoDB-style records
and versioned objects in `.milestr-local-cloud/`. Set `MILESTR_LOCAL_CLOUD_DIR`
to choose another directory. This development server uses a fake identity provider
and must not be exposed publicly.

### CLI sign-in

Browser-based OAuth login with PKCE and a loopback redirect:

```sh
milestr login --server http://127.0.0.1:8787
# Headless / manual browser opening:
milestr login --server http://127.0.0.1:8787 --no-browser
```

Credentials are stored in `${XDG_CONFIG_HOME:-~/.config}/milestr/credentials.json`
with mode `0600` and are never printed to stdout or stderr.

You can still supply a credential via standard input or environment variables:

```sh
milestr login --server http://127.0.0.1:8787 --token-stdin
```

Alternatively, set `MILESTR_CLOUD_URL` and `MILESTR_TOKEN`.

### Linked directories

```sh
milestr cloud import --dry-run
milestr cloud import
milestr cloud pull
milestr cloud checkout <dashboard-id>
milestr cloud detach
```

In a linked directory, CLI and MCP operations use the cloud dashboard.
Local `data.json` is a cache. If it was edited directly, Milestr stops instead of
overwriting it. Use `milestr cloud detach --keep local` or
`milestr cloud detach --keep cloud` to choose which copy to keep.
Every agent using a linked directory must use a Milestr version that understands
`.milestr-cloud.json`.

### Collaboration, sharing, MCP OAuth, and account lifecycle

- **MCP OAuth (interactive clients):** Discovery at `/.well-known/oauth-protected-resource`
  and `/.well-known/oauth-authorization-server`; authorization code + PKCE consent at
  `/oauth/authorize`; 1-hour MCP-audience-bound access tokens and rotating 30-day refresh
  tokens (with family-wide reuse revocation) at `/oauth/token`; revocation at `/oauth/revoke`.
- **Invitations & ownership transfer:** Owners invite collaborators by verified email via
  `POST /api/v1/dashboards/:id/invitations` and recipients accept via
  `POST /api/v1/invitations/accept`. Ownership transfer uses
  `POST /api/v1/dashboards/:id/transfer` and `POST /api/v1/dashboards/:id/transfer/accept`.
- **Read-only public progress links:** Owners manage revocable links at
  `/api/v1/dashboards/:id/share-links`. Public views render on the separate view origin at
  `GET /share/:token` with `noindex, nofollow`, `Referrer-Policy: no-referrer`, and task
  activity notes stripped by default.
- **Account export & deletion:** `GET /api/v1/me/export` exports profile, agents, sessions,
  and owned dashboards. `DELETE /api/v1/me` requires a fresh browser sign-in, revokes all
  credentials, trashes owned dashboards, anonymizes shared audit history, and records a
  deletion ledger entry.

## Infrastructure and scheduled disaster-recovery backups

```sh
npm run cloud:synth
```

This synthesizes AWS CDK templates into `cdk.out/` without deploying them, including:
- Separate stacks for `shared`, `auth`, `dashboards`, `mcp`, `rendering`, `static`, `edge`, `edge-permissions`, `demo`, and `backups`.
- Daily EventBridge Scheduler DynamoDB point-in-time exports for all three tables into a KMS-encrypted `BackupBucket` (30-day retention) with a KMS-encrypted SQS DLQ and CloudWatch failure alarm.
- S3 replication of dashboard documents to the DR backup bucket.
- A 365-day `DeletionLedgerBucket` so database restores never resurrect deleted accounts.

Pass CDK context values `environment`, `appOrigin`, `googleClientId`, and
`allowedEmails` for a real environment. Deployment requires separate approval.

## Landing page and custom domains

The public app origin serves the static landing page in [`web/index.html`](../web/index.html).
Upload that file to the `Web` bucket in the `milestr-<environment>-static` stack, using the
object key `index.html`. `AppDistribution` already sets `defaultRootObject` to `index.html`,
so `GET /` returns the landing page with status 200 after the upload. An empty bucket returns 403.
The bucket name is the `WebBucketName` output of the static stack.

Custom domains are optional. Pass each CloudFront alias together with a `us-east-1` ACM certificate ARN:

```sh
npx cdk synth --app 'npx tsx infra/app.ts' -c environment=staging \
  -c appDomainName=staging.app.milestr.specialized.live \
  -c appCertificateArn=arn:aws:acm:us-east-1:ACCOUNT:certificate/CERT-ID \
  -c viewDomainName=staging.view.milestr.specialized.live \
  -c viewCertificateArn=arn:aws:acm:us-east-1:ACCOUNT:certificate/CERT-ID \
  -c demoDomainName=staging.demo.milestr.specialized.live \
  -c demoCertificateArn=arn:aws:acm:us-east-1:ACCOUNT:certificate/CERT-ID
```

When `appDomainName` is set and `appOrigin` is not, the app origin defaults to `https://<appDomainName>`.
An explicit `appOrigin` keeps precedence. Without these context values, the distributions keep their default `*.cloudfront.net` domains.
