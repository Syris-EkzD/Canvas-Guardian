# P2 credential vault and Canvas OAuth (synthetic only)

Authority: #42, #23 D1–D8; exact accepted P1 base #41
3ebd29be53333ab2e47ff5face48a377206958a7. No deployment, public ingress,
production migration, actual institutional configuration, browser/provider
activity, new academic writes, notifications, AI/Telegram adaptation, mobile,
or scheduler.

## Protocol sources (verified 2026-11-30 PHT)

- [Canvas OAuth overview](https://developerdocs.instructure.com/services/canvas/oauth2/file.oauth)
- [OAuth endpoints](https://developerdocs.instructure.com/services/canvas/oauth2/file.oauth_endpoints)
- [Developer keys and scopes](https://developerdocs.instructure.com/services/canvas/oauth2/file.developer_keys)
- [Courses](https://developerdocs.instructure.com/services/canvas/resources/courses),
  [Assignments](https://developerdocs.instructure.com/services/canvas/resources/assignments),
  [Users/profile](https://developerdocs.instructure.com/services/canvas/resources/users)

Confidential server-side authorization-code flow; exact configured HTTPS
callback; state and code only in protocol URLs; server exchanges code with
client ID/secret and same redirect URI. Refresh sends grant_type=refresh_token,
client ID/secret, original redirect and refresh token; retain existing refresh
token if omitted. Validate Bearer token, expiry 1–3600 seconds, safe bounded
token strings, and actual /users/self/profile identity before activation.
Initial code response must include user ID, which is verified independently.
PKCE is not asserted for this standard confidential-client fixture: endpoint
docs do not establish support for the intended institutional key. Actual key
capabilities/approval and conformance remain separate gates. No PAT route.
OAuth revoke uses authenticated DELETE /login/oauth2/token; 2xx means endpoint
accepted the request, not proof of complete grant or remote session revocation.
No expire_sessions or forward_url following, no academic POST/PUT/DELETE.

## Explicit storage and trust boundary

initializeRegistry creates only registry v1. Close existing writers, explicitly
call migrateP2Registry(root) on a protected **disposable** registry and open
with openRegistry(root,{p2:{institutions,vault,...}}). Migration is an immediate
transaction from exact v1 catalog to v2 with exact schema/integrity/FK checks;
idempotent on v2. Existing P1 verified identity gets reserved in p2_bindings
with reauthorization required, not connected. P1 tables and account files
unchanged; no implicit migration at startup. v2 requires P2 options; v1 rejects
them. Account files keep user_version=1 and explicit existing CORE-2A schema
initializer; verify singleton identity, schema, settings and integrity on
resume/publication. Never silently recreate a ready missing file.
No new dependencies or production launcher. Existing legacy Core/Telegram
runtime remains separate and unchanged.

p2_credentials holds encrypted envelopes, p2_bindings holds centrally unique
origin/profile and stable binding ID, current Developer Key and credential
references/revisions, lifecycle status, operation revision and sync marker;
p2_attempts holds at most one attempt/account, digest, durable session identity,
configured institution/key/client ID/redirect, expected binding and operation
revision, expiry and encrypted staged reference. Account path derives from
trusted UUID; never from user input. Central transaction cannot atomically
commit across account SQLite file. Staged identity reservation persists on
abort to prevent history rebind. Existing P1 account row keeps verified
identity after disconnect; P2 overlay is authoritative for connected reads.

AES-256-GCM v1, 96-bit random nonce, 128-bit tag, key version, bounded canonical
base64url encoding. AAD binds envelope format and key version, system-origin
or owner/account scope, credential ID/type and revision. Resolver queries exact
metadata; decrypt/replace CAS only in server operation, not DTO. Key versions
provided as 32-byte Buffers in an in-process Map from trusted host boundary,
never DB/repo/env; tests use ephemeral keys only. No host key-loader,
production key rotation or backup executed; key-version re-encryption tested
synthetically. Wrong/missing key, corrupted metadata/tag or substitution denies
decryption. Cached academic reads require connected metadata and complete sync
but do not decrypt provider credentials; no network or key fallback.
Trusted local installDeveloperKey(institutionId,secret,expectedRevision=0)
stores per-origin system secret, CAS on replacement; no HTTP route or owner
access to other users' credentials. Key revision drift invalidates prior
attempts/bindings until reauthorization. Local operator catalog is immutable
per registry open: exact canonical HTTPS origin, public label/ID, unique
Developer Key ref/client ID, registered callback path. Fixed minimal read
scopes and endpoints; no user URL/redirect/key override.

## Authorization and state machine

H1 access lease uses immutable principal plus in-process WeakMap digest, never
raw bearer persistence. Every user operation rechecks the exact originating
lease before secret resolution, after provider awaits and before publication.
Session rotation/expiry/revoke, suspension, recovery and wrong scope deny.
OAuth callback is **separate durable authority** from a server-owned attempt:
32 random bytes, SHA-256 digest at rest, single-use claim in short transaction,
10-minute provisional TTL, user/account/device/session family/authVersion,
institution/origin/key revision/client ID/redirect, binding and operation rev.
Ordinary access expiry or rotation alone does not invalidate an attempt while
family active; family revocation, absolute/idle expiry, suspension, recovery,
cancellation, supersession or key drift do. No raw Guardian bearer stored.
No independent durable job principal or background scheduler implemented.
No browser cookie/redirect/deep link; callback returns only safe JSON no-store.
Callback strict state+code or state+error; duplicates/extra parameters denied.

Start supersedes old pending/exchanging attempts; active staged attempt must
resume or cancel (expired stage cleaned on next start). Claim pending ->
exchanging before network; denial -> denied; error -> failed, no automatic
retry of ambiguous code. Verify token response and upstream profile before
encrypted stage. Same origin/profile required for reconnect; central uniqueness
reserves identity across accounts and staging. Stage transaction commits
encrypted candidate and reservation. Account file initialization is explicit
and idempotent; verify existing schema/identity without overwrite; final
central transaction rechecks durable authority, key/operation/binding revision
and account schema, swaps encrypted credential, increments binding revision,
marks connected and requires sync. Interruption after stage or account schema
commit: same active family can resume with a current access lease; no re-exchange.
After successful publication but lost response, GET account, not replay.
Expired/revoked attempt cannot publish; current authenticated account can cancel,
delete staged ciphertext and reconnect same reserved identity. New starts
while exchanging fence old result. Old valid binding/credential preserved during
failed candidate validation or pending replacement; no claim of provider rollback.
If crash left exchanging, start a new authorization; consumed code never retried.
No destructive history purge. Trusted local encrypted orphan cleanup may be
required for damaged metadata; discard never deletes foreign scope.

Refresh: explicit self action, one in-process operation/account, disallow
overlap with sync. Persist refreshing before provider exchange; verify
profile, recheck access lease/operation/credential/binding/key revision before
CAS, increment revision, require new sync. Definite 400/401/403 or identity
mismatch -> reauthorization; ambiguous transport/invalid response/rotated
access -> uncertain; no blind retry. Failure bookkeeping can mark matching
refresh operation uncertain even after lease invalidation but never publishes
a credential. Crash in refreshing requires new authorization. Reconnect
fences prior refresh; disconnect cancels attempts and invalidates local
credentials/reads before remote revoke, keeps identity/history and reports
accepted/failed/uncertain/unavailable/not_attempted accurately. Provider may
have processed an in-flight exchange before disconnect; cannot guarantee
revocation of unobserved remote token. No real retention or purge policy frozen.

## Scoped transport and academic sync

Exact HTTPS origin, default port, hostname not literal IP, no redirects,
userinfo, fragment or credential/impersonation query parameters. Only
GET self profile, courses, course assignments; POST/DELETE OAuth token path
with no query. Opaque pagination cursors allowed; reuse Core Canvas path,
origin, Link, profile, row/page/body/time bounds and DTO normalization.
DNS resolver checks every result, conservative global IPv4/IPv6 allowlist
rejects private, loopback, link-local, metadata, mapped, transition and
special-use ranges. Native https.request pins lookup to selected approved IP,
no pooled agent, retains SNI/hostname certificate verification, checks actual
socket address, bounded request deadline and response body. DNS/connector
wiring tested via deterministic doubles, no real public socket/TLS handshake.
Trusted programmatic transport injection for fixtures only; not a user or
runtime configuration bypass. Process-local TCP/fetch guard on P2 fixtures,
not runner-wide egress firewall. npm registry/audit network is allowed.
Operational DNS/TLS/egress policy and benchmark are still gated.

Explicit authenticated academic:read sync opens verified account DB and checks
scope before secret resolution. Matching account credential only, no global
env token. Core loadSnapshot verifies actual profile and complete roster/
assignments; Core academic publisher commits generation CAS in account DB.
Recheck originating access lease, lifecycle and operation/credential/key
revision before/after transport awaits and publication. R1 durably clears
the previous success marker to required before an admitted sync opens storage
or decrypts credentials. Rejected scope, lease, metadata or concurrent requests
do not invalidate it; accepted operations cannot write to a superseding
binding. Central failure is committed under the same fence before best-effort
account-local failure bookkeeping, including preflight storage/vault errors.
401/403 or upstream profile mismatch marks reauthorization. A storage fault
alone does not require reconnect. Core generation CAS preserves previous complete
history. Central success is committed only after complete account publication
and current credential/operation checks. Interruption between the commits
leaves required; explicit recovery sync is necessary even after a prior success
(no cross-file atomicity claim). No schema migration for R1.
New connection/refresh requires full sync before academic reads. No historical
snapshot as connected after disconnect/expiry/uncertainty. P1 conservative
cache contract retained: successful complete generation <60s only, no stale
fallback after partial/failed sync; prior complete history remains stored.
Account metadata exposes required/success/failed/unavailable as last local
sync marker, not a live freshness guarantee. R1 derives connected eligibility
from the same approved catalog, verified binding and Developer Key/credential
metadata checks used by read/sync/refresh. Drift yields reauthorization and
unavailable; a success marker with mismatched binding revision yields required.
No status-time storage probe, vault decryption or provider request. A restored
catalog/key must be explicitly reauthorized when its revision differs. Reconnect
may discard an exact prior owned credential; mismatched old metadata is left
for trusted local orphan cleanup rather than deleting a potentially foreign row. CORE-2A DTO/pagination/revisions,
published-only history and read-only status reused; no activities route until
its strict live-refresh contract is adapted separately. Monitoring stopped
and Calendar disabled for fresh accounts, no consent changes. No academic
writes/archive activation/jobs/notification/AI effects.

## Loopback HTTP additions (v2 only)

Use existing startP1Api({registry,...}) programmatic entrypoint; loopback
only, existing bounded body/rate/error/no-store rules. No public launcher.
- GET /v1/account: existing fields plus connectionStatus overlay
  unconnected/staging/connected/auth_expired/refreshing/uncertain/
  reauthorization/disconnected and academicSyncStatus.
- GET /v1/canvas/institutions: self bearer, public metadata only.
- POST /v1/canvas/oauth/start {institutionId}: self bearer -> authorizationUrl,
  expiresAt (no tokens or secret).
- GET /v1/canvas/oauth/callback?state=...&code=... or &error=...:
  durable authority -> connected/syncRequired or denied; generic safe errors.
- POST /v1/canvas/oauth/resume, /oauth/cancel: empty body, self bearer.
- POST /v1/canvas/refresh, /disconnect: empty body, self bearer.
- POST /v1/canvas/sync: empty body, academic:read -> generation/syncStatus.
- GET /v1/status, /v1/courses, /v1/courses/:courseId,
  /v1/courses/:courseId/assignments: existing strict Core read contracts.
  No /v1/activities in this slice, no new Canvas academic write paths.
- Existing generic 400 INVALID_REQUEST, 401 UNAUTHENTICATED, 403 FORBIDDEN,
  409 VIEW_CHANGED (operation conflict), 502 UPSTREAM_INVALID/FAILED,
  503 ACCOUNT_UNVERIFIED/SERVICE_UNAVAILABLE/SNAPSHOT_UNAVAILABLE,
  504 UPSTREAM_TIMEOUT; sanitized envelope/no provider text.

## Remaining external gates

Synthetic provider fixtures prove protocol shape, isolation and persisted
effects only. No real HNU domain/Developer Key, PKCE conformance, TLS/public
callback, provider terms/academic policy, real credential loading, public
rate-capacity/MFA, off-device backup/recovery, host deployment, Android,
#17/#18/#19/#20 or subsequent P3+ authority. No merge/deployment approval.
