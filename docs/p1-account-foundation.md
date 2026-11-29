# P1 secure account foundation (synthetic only)

Authority: #40 and #23 D1–D8. Base #39 at
5939ef6b0a5333dd50e008e08f9797a9a78190e3. No deployment, production
migration, real identities/credentials, OAuth, vault, or new Canvas writes.

## Entry points and storage

The existing private legacy Core process and migration command remain
unchanged in behavior. P1 has a separate explicit programmatic entrypoint
startP1Api({registry, now?, monotonic?, port?}) in src/p1-api.js, binding
127.0.0.1 only (default ephemeral port). It mounts no legacy API token,
Telegram, AI, job, archive, provider, or Canvas transport. No executable
production launcher is supplied. Use only a disposable protected directory
outside the repository for the synthetic fixture. Local trusted functions in
src/p1-registry.js initialize/open a registry, bootstrap one owner, issue/revoke
invites, resume pending provisioning, suspend members and perform recovery.
These are not HTTP endpoints; access to these functions assumes a trusted
local operator and protected filesystem, not remote admin authorization.

Registry SQLite user_version=1 (exact catalog checked at open, integrity/FK
checks). One users row per accounts row; unique normalized ASCII username,
one owner partial unique index; one account per user; stable independent
UUIDs. Lifecycle active/suspended, provisioning pending/ready, and connection
unconnected/verified are independent. Unique verified origin/profile and
binding ID, binding revision; no credential storage or OAuth claims.
Auth version monotonically increases on recovery/suspension. Explicit
initialization never overwrites existing registry. WAL, FK enforcement and
short immediate transactions, one runtime process. No network/KDF inside
SQLite transactions.

Account path = protected server root + account UUID + .db, never a request
parameter. Private owned directory (0700) and files (0600), no symlink or
unsafe sidecar. P1 singleton p1_identity and user_version=1 identify the
account/user even before connection. A newly created account starts
unconnected, with no copied owner rows. Provisioning commits pending account
and consumes invitation in registry atomically; builds a complete private
staging DB and exclusively links it to final path; verifies the singleton
before marking ready. A failure leaves pending state for explicit local
resume; if final file is present it must be the correct empty unbound DB.
Ready accounts never recreate missing files. Interrupted unpublished staging
files may require offline cleanup; no cross-file atomicity is claimed.
If response after creation is lost, do not re-redeem; local operator can
resume pending account and user can log in with chosen credentials. Lost
initial recovery code cannot be retrieved; operator-assisted recovery
policy beyond the one-time code remains a separate gate.

Synthetic fixture alone records a verified profile and creates CORE-2A
schema using shared initializer, then publishes a complete generation with
existing academic publisher. The fresh fixture has only new local stopped
monitoring/disabled Calendar settings, no inherited rows or secrets.
No real binding/rebinding/credential activation endpoint; P2 must design
resumable binding publication and verification, not use fixture SQL.
AccountContext has accountId, principalOrJob, lifecycleStatus,
storageHandle (read-only service), timezone and optionalVerifiedCanvasBinding;
credential/developer-key references are absent until P2. Session
authorization precedes storage resolution; verified binding, UUID path,
singleton identity, exact academic schema and integrity are checked.
Unconnected users may inspect their own connection/provisioning state without
opening the academic file. Provisioning status ready is not a DB health
claim. Missing/mismatched/corrupt files fail closed. No operator role bypass.

## Authentication contract

Provisional synthetic parameters: username lower-case ASCII
[a-z0-9][a-z0-9_.-]{2,63}; creation/recovery password minimum 15 Unicode code points, maximum 256 UTF-8 bytes, well-formed Unicode; no truncation. Login also accepts the prior 12–128-byte input policy for existing scrypt-v1 hashes. Async scrypt-v1,
N=2^17,r=8,p=1, 16 random salt bytes, 32 derived bytes, maxmem 192 MiB,
one concurrent KDF per registry process; no queued KDF, return 429 if busy.
Versioned salt/hash only; generic credential errors. Per-name five attempts
and global twenty password/invite/recovery attempts per monotonic minute;
auth HTTP budget 120/min, academic Core existing 120/min global and
30/min/device, at most eight active device sessions/account. These are
synthetic limits, not measured host capacity; rate counters reset on process
restart, no proxy identity trust. Password, invitation, recovery and token
values never logged. Token digests are SHA-256 of 32-byte opaque random
base64url tokens; tokens returned once. Invite TTL 24h, single use,
revocable locally, atomic consumption with unique user creation. Recovery
requires trusted local path and current one-time code, atomically replaces
credential and code and revokes all sessions. No public recovery or
bootstrap. Owner MFA required before any exposure.

Access 15min; refresh 30d absolute and 14d idle (capped at absolute).
Login allocates independent device/session UUIDs. Refresh rotates both
credentials under BEGIN IMMEDIATE; spent refresh digest records family,
reuse revokes only that family, even on concurrent retries. Ambiguous
response: discard old token and reauthenticate, do not blindly retry.
No token response cache. Session revocation checks live registry on each
request and before academic response; exact access token rechecked after
HTTP body receipt before authenticated account/session operations. Password reset/suspension increases
authVersion and invalidates all previous sessions. Logout revokes current
device; own-device revoke only. Expired access cannot be used for logout,
refresh or local revocation needed. Revoked/expired rows retained in this
synthetic registry; retention/cleanup and production limits are not frozen.
No client-selected account identity, role, device or scope accepted as
caller authorization. Principal fields userId/accountId/deviceId/sessionId/
role/scopes/authVersion, server-derived. Connection and session self scopes
plus academic:read when enabled.

## Loopback HTTP

Strict JSON, Content-Type application/json, Content-Length <=4096, exact
string fields for body routes, no chunked request/duplicate headers/Expect.
No query on auth routes. GET/no-body and logout require empty body.
Response JSON no-store, no cookies/CORS/logs. Same Core error envelope
{error:{code,message,requestId}}, 400 INVALID_REQUEST for invalid invite or
input, 401 UNAUTHENTICATED for invalid/expired credentials, 403 FORBIDDEN for
scope, 404 NOT_FOUND, 405 METHOD_NOT_ALLOWED, 429 RATE_LIMITED + Retry-After,
503 ACCOUNT_UNVERIFIED/SERVICE_UNAVAILABLE/SNAPSHOT_UNAVAILABLE; generic 500
for unexpected errors. No distinction between wrong password/unknown user.
- POST /v1/auth/redeem {invite,username,password} -> 201
  {userId,accountId,recoveryCode}; login separately.
- POST /v1/auth/login {username,password} and POST /v1/auth/refresh
  {refreshToken} -> 200 {sessionId,deviceId,accessToken,refreshToken,
  accessExpiresAt,refreshExpiresAt,refreshAbsoluteExpiresAt} (UTC ISO).
- GET /v1/account (connection:manage:self bearer) -> 200 {userId,accountId,
  role,timezone,lifecycleStatus,connectionStatus,storageStatus,storageHealth
  (unverified, no academic DB opened)}.
- POST /v1/auth/logout (session:manage:self bearer, no body) -> {revoked:true}.
- POST /v1/auth/revoke-device {deviceId} (same scope) -> {revoked:true},
  404 for unknown/other-account device. Device ID selects revocation target
  only, never caller identity.
- GET /v1/status, /v1/courses, /v1/courses/:courseId,
  /v1/courses/:courseId/assignments reuse existing academic:read authorization,
  query bounds, CORE-2A DTOs, ordering, unpublished exclusion and
  account-bound revision. P1 serves only complete successful stored
  generations younger than 60s as cached, never reports live freshness;
  older/failed/missing generation -> 503. No upstream or stale fallback.
  Activities strict live-refresh route intentionally closed until P2.
  Status remains template/unverified runtime, not real monitoring.
  Client account query/body/path rejected by existing contract; extra
  account/role headers are ignored, not identity. Unknown routes closed.

## Verification and limits

Run node --test test/p1-foundation.test.js, full npm test and production
high-severity audit. Fixtures use real temporary SQLite and loopback HTTP;
process-local TCP/fetch guard, not runner-wide egress isolation. Existing
CORE-1/2A, AI, submission, import and migration tests unchanged. CI receipt
must identify actual tested tree and job result. Moderate advisories #19,
owner MFA, institutional permissions, real provider authorization,
operational/backup gates #17/#18/#20, physical mobile QA and HTTPS are not
resolved by synthetic tests. No public exposure or production readiness.

P2 H1 hardening: authenticated principal objects are immutable and carry an in-process WeakMap lease tied to the originating access digest. Rotation, expiry, revocation and authVersion changes invalidate retained principals. Cloned/forged objects do not carry a lease. No raw bearer is retained or persisted. Durable OAuth callback authority is separate.

Registry v2 and Canvas OAuth are documented separately in [P2](p2-vault-oauth.md). The v1 initializer/open path remains available only for the original synthetic P1 tests; explicit v2 migration is required before enabling P2.
