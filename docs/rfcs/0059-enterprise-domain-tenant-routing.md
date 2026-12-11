# RFC 0059: Scalable domain-based enterprise tenant routing

| Field | Value |
|---|---|
| Status | Proposed |
| Milestone | none (ships outside the five milestones) |
| Lanes | independent ID Worker and control-plane deployments, desktop (3.N), CLI by product |
| Created | 2026-12-11 |

## Summary

Route people from a verified Google, Microsoft or GitHub enterprise domain to the right
workspace and inference gateway. Automagik ID issues the domain attestation. The enterprise
control plane verifies domain ownership and owns tenant routing, membership and isolation.
Each product registers one OIDC client and uses it across all tenants.

## Motivation

Web, Desktop and CLI users need to reach the same tenant without configuring workspace and
gateway URLs by hand. Per-tenant OIDC registrations and manual ID database edits make onboarding
and offboarding harder to keep consistent as the number of tenants grows.

## Design

### Plane A — Automagik ID

RFC 0032 Decided 6 governs this boundary. At `id.automagik.si`, identity and domain attestation
stay separate from product roles, memberships, tenant URLs, workspace topology and billing.
Evolve D1's `enterprise_domain` into one provider registry keyed by canonical exact domain.
Migrate existing Google rows in place, preserving enablement and Google admission. Normalize
domains to lowercase IDNA ASCII without a trailing dot, and reject malformed names and public
suffixes. Require Google Workspace's signed `hd` and `email_verified: true` with
`google_enabled = 1`, the Entra proof from RFC 0057, or the GitHub proof from RFC 0058.

Bind live and linked proof to the registry revision at verification. Recheck the enabled row,
provider binding and revision at authorization code and device code exchange. Passkey sign-in
uses bounded evidence from a successful provider link or sign-in and cannot renew it. Device
code approval requires a live Passkey session. Refresh grants carry no ceremony or domain
claims. Derive claims from trusted session, account and registry state and strip supplied values.

### Plane B — Enterprise control plane

The control plane owns the authoritative `org_domains(domain PK -> tenant_id)` mapping.
To activate a domain, a tenant administrator proves control with a short-lived,
tenant-bound DNS TXT challenge at `_automagik-verify.<domain>`. Verify provider pins and
custom endpoint ownership separately. One domain can belong to at most one active tenant.
Require a fresh challenge on transfer and periodically reconcile ownership. Advance the domain
policy version on ownership or provider-policy changes.

After verification, enqueue a versioned ID registry update in the same transaction as the
policy change. Authenticate the sync with RFC 0056 WAG. Retry idempotently and reconcile
against the acknowledged version. Keep onboarding pending until ID acknowledges the current
version. Disable routing as soon as the control plane commits the revocation, even while
ID sync is pending. Under healthy operation the ID projection updates in seconds, without
tenant-specific git edits, Wrangler commands or Worker redeployment.

### Resolution and enforcement

1. A product authenticates at ID with its single reviewed OIDC client. Initial client IDs
   are `automagik-cloud`, `automagik-desktop`, `alex-cli` and `workit-cli`. The client calls
   `GET /v1/tenant/resolve` with a human `at+jwt` bearer for the resolver audience. Verify
   the signature, pinned discovery issuer, exact audience, expiry, type and allowed product
   client before using any claims.
2. Resolve existing active memberships by indexed `(iss, sub)` first. This covers explicit
   invites, consultants and multi-tenant staff. Reevaluate current policy for seats tied to
   domain proof. Revoked principals cannot be seated again by the same domain.
3. For an eligible live or linked domain claim, do one indexed `org_domains(domain)` point
   lookup. Match the proof's provider against `allowed_idps` and its version against the
   current domain policy. For linked claims, reject future timestamps and require the
   evidence age to be within the tenant's window and ID's seven-day cap. Route or auto-seat
   according to `auto_seat_policy`. Use an idempotent membership write that rechecks active
   policy and the principal's revocation state in the write transaction.
4. Return the validated, deduplicated routes that the caller may use. A single result can
   bind the workspace and inference base URLs automatically. Multiple results go to the
   tenant selector. Passkey sessions with absent or expired proof can still resolve
   independent explicit memberships, subject to revocation.

Resolution performs constant domain work as the tenant count grows, plus work proportional
to the caller's memberships. A cold lookup uses the database index. Target under 2 ms p95
for the warm domain lookup at 10,000+ tenants, measured separately from network, signature
and membership costs. Edge-cache descriptors by domain and current policy version. Check
current authorization and revocation before serving them. Never cache personalized responses.

## Contracts introduced

- **ID registry.** `enterprise_domain(domain PK, enabled, google_enabled, microsoft_tid,
  github_org_id, github_org_login, github_email_ok, updated_at)`. The versioned sync keeps
  a monotonic revision and retains a disabled tombstone. Older updates cannot reactivate a
  domain. Existing Google rows keep their behavior during migration.
- **Domain sync.** `PUT /api/internal/enterprise-domains/:domain` applies a complete provider
  policy. `DELETE` at the same path applies a versioned disable. Verify an RFC 0056
  `oauth-wag+jwt` token with exact sync audience, signature, type, class, issuer, expiry,
  registered control-plane workload issuer and subject. Require the domain-management scope.
  Reject human sessions, public callers and other workloads. Duplicate identical revisions
  succeed idempotently. Stale or conflicting revisions fail. Audit versions and outcomes.
- **ID claims.** All names below use the `https://id.automagik.si/` namespace. Existing
  principals and Google claim values stay stable. Other claims are additive.

  | Claim | Meaning |
  |---|---|
  | `sign_in_method` | `passkey`, `google`, `microsoft`, `github` or `whatsapp` for a live ceremony. |
  | `verified_domain` and `verified_domain_provider` | Exact domain and `google`, `microsoft` or `github` from live enterprise proof. |
  | `linked_verified_domain` and `linked_domain_verified_at` | One domain and proof time in Unix seconds for a live Passkey session, including `device_code`. |
  | `linked_verified_domain_provider` | Provider of the linked proof so the resolver can apply `allowed_idps` even when the sign-in method is `passkey`. |
  | `domain_policy_version` | Version captured at provider verification, with either domain claim. Required for automatic routing. |

- **Tenant descriptor.** `org_id`, `slug`, `workspace_url`, `llm_base_url`, `allowed_idps`,
  `min_linked_domain_age_sec`, `max_linked_domain_age_sec`, `auto_seat_policy` and
  `isolation_tier` (`shared`, `dedicated_microvm` or `byoc`). The minimum age defaults
  to zero. The maximum is at most seven days. A maximum of zero disables linked routing.
- **Resolver response.** `[{ tenant_id, slug, workspace_url, llm_base_url, role }]` with
  `Cache-Control: no-store`. Validate both URLs at configuration and use time. Require
  HTTPS and an allowlisted `*.automagik.si` hostname or an exact verified custom host for
  that tenant. Reject credentials in URLs and redirects to unapproved hosts. A caller with
  no routes receives an empty list. Invalid credentials fail authentication. Routing
  descriptors carry no bearer credentials and confer no gateway access by themselves.

## Threat model

- **False ownership and stale writes.** DNS TXT verification, unique active ownership,
  provider-specific pinning and versioned WAG sync prevent a domain from silently moving
  tenants. Retain tombstones through transfers and require new proof at the new revision.
- **Domain disable and per-user offboarding.** Deny domain-derived routing and seats as soon
  as the authoritative disable commits. Enforcement at workspace and API/inference
  gateways checks current authorization on each request and invalidates active tenant
  sessions on revocation. WAG sync disables enterprise sign-in or admission and linked
  domain issuance for that domain at the next ID token exchange after the sync applies.
  Removing a tenant member writes a revocation keyed by tenant and `(iss, sub)` so even
  an unexpired Passkey token cannot restore access. Independently granted memberships
  remain subject to their own product authorization. IdP suspension stops live enterprise
  sign-in once reflected by the provider. Without a product revocation, linked proof can
  last through the configured freshness window.
- **Cross-tenant use.** Derive role and isolation from product policy. The workspace and
  inference gateway verify tenant, audience and principal before handling requests.
  Send credentials only to the intended verified host and audience. Deny access when
  current authorization cannot be checked.

## Deliveries

1. **ID Worker.** Ship the unified registry, provider provenance claims and WAG domain
   sync. Test migration, replay and out-of-order sync, claim spoofing, conflicting links,
   and disable before token redemption. Roll back by disabling sync and new claims while
   preserving registry revisions and tombstones.
2. **Control plane.** Ship DNS TXT verification, the resolver and `allowed_idps` enforcement.
   Verify domain uniqueness, lookup latency at 10,000+ tenants, and denial at workspace
   and inference gateways after a disable or member revocation. Roll back by turning off
   domain routing and auto-seating. Keep revocations and explicit membership flows.
3. **Desktop and product CLIs.** Ship Desktop sign-in discovery and the tenant selector,
   plus automatic workspace and inference URL binding across clients. Test one tenant,
   multiple tenants and a revoked tenant end to end. Roll back discovery at the client
   while retaining existing explicit configuration and server-side enforcement.

## Open questions

- How should multiple linked providers be resolved? Recommend one freshest still-enabled
  proof after filtering for age, current policy and an intact link. Break a timestamp tie
  for the same domain by ascending provider ID. When equally fresh proofs name different
  domains, omit all linked-domain claims. Explicit memberships remain available.
- How fresh should linked proof be by default? Recommend allowing live enterprise proof
  by default and enabling linked routing per tenant, with a recommended one-day maximum
  when enabled. A dedicated or BYOC tenant can require live proof for domain-derived access.

## Links

- [RFC 0032](0032-automagik-id.md), [RFC 0056](0056-id-workload-identity-wag-idjag-wif.md), [RFC 0057](0057-id-microsoft-entra-sign-in.md), [RFC 0058](0058-id-github-sign-in.md)
- [OIDC client registry](../../apps/id/clients.json), [ID Worker deployment guide](../../apps/id/DEPLOY.md), [RFC 9068](https://www.rfc-editor.org/rfc/rfc9068)
