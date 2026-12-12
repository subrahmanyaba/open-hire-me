# Security policy

## Reporting a vulnerability

Please **do not open a public issue** for security problems.

Report privately through GitHub's
[private vulnerability reporting](https://github.com/subrahmanyaba/open-hire-me/security/advisories/new)
("Security" tab -> "Report a vulnerability"). Include:

- what is affected (service, endpoint, file) and the version / commit,
- steps to reproduce or a proof of concept,
- the impact you expect (data exposure, privilege escalation, denial of service, ...).

You should get an acknowledgement within 3 working days and a first assessment within 10. Fixes are released as
soon as they are ready; the advisory is published after a fix is available. Please give us a reasonable window
before disclosing publicly. Good-faith research that respects user data and service availability is welcome.

## Supported versions

This project has no long-term-support releases. Only the latest commit on `main` receives security fixes.

| Version         | Supported |
| --------------- | --------- |
| `main` (latest) | yes       |
| anything older  | no        |

## Security model (summary)

The full description lives in the [README](README.md) (sections _Reliability, safety & observability_ and
_Full setup_) and in [`docs/CONTRACTS.md`](docs/CONTRACTS.md) §13. In short:

- **Authentication: JWT only.** Stateless HS256 access tokens (`Authorization: Bearer`), no sessions, cookies or
  refresh tokens. `JWT_SECRET` (>= 32 chars) is required when `NODE_ENV=production`; the API refuses to start
  without it. Passwords are hashed with scrypt and compared in constant time.
- **Authorization: default deny.** Every `/api/*` route requires a token unless it is explicitly public
  (health/readiness, login, candidate token links). Roles: `admin`, `recruiter`, `client`; clients only see their own
  jobs and reports (another client's job is a 404). Identity is taken from the token, never from request bodies.
- **Candidate links** are random tokens stored as SHA-256 hashes, with expiry and revocation.
- **Hardening:** helmet headers, request body limit, rate limits (global, login, candidate routes), log redaction of
  credentials/tokens/PII, PII redaction before any LLM or embedding call, candidate erasure and a retention job.
- **Deployment:** containers run as the non-root `node` user with `no-new-privileges` and all capabilities dropped;
  images contain no secrets; Compose requires `POSTGRES_PASSWORD`, `REDIS_PASSWORD` and `JWT_SECRET` from `.env`
  and publishes only the web and API ports (loopback by default). Postgres and Redis (password-protected) stay on the
  internal network.
- **Supply chain:** `npm ci` from a committed lockfile, `npm audit --omit=dev --audit-level=critical` in CI,
  Dependabot for npm and GitHub Actions.

## Operator checklist

- Generate secrets with a CSPRNG, e.g. `openssl rand -hex 48` for `JWT_SECRET`, `openssl rand -hex 24` for the
  database and Redis passwords. Rotate `JWT_SECRET` to invalidate every issued token.
- Never set `SEED_ON_START=true` / `SEED_ON_BOOT=true` in a real deployment: the demo seed creates demo users with a
  known password.
- Terminate TLS at a reverse proxy in front of web and API; set `TRUST_PROXY=true` only behind one you control.
- Set `CORS_ORIGINS` and `WEB_BASE_URL` to your real origins.
- Keep LLM API keys in your secret store; never pass secrets as Docker build args.
