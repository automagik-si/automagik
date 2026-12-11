# RFC 0057: Microsoft Entra ID sign-in on Automagik ID

| Field | Value |
|---|---|
| Status | Proposed |
| Milestone | none (independent Worker deployment) |
| Lanes | none (independent Worker deployment) |
| Created | 2026-12-11 |

## Summary

Add optional Microsoft Entra ID sign-in to Automagik ID with the same account, admission and
Passkey rules as Google Workspace. An Entra directory member can establish an enterprise
domain only when a signed token proves it and the enabled domain row pins that directory.
Products continue to receive the same Automagik ID principal.

## Motivation

People using Entra as their workforce directory need to use that identity to sign in and
onboard without a separate invite per employee. Tenant-bound proof lets ID offer that
exception while preserving RFC 0032's invite gate and identity-only boundary.

## Design

### Browser ceremony and token validation

- Enable the provider only when both `MICROSOFT_CLIENT_ID` and `MICROSOFT_CLIENT_SECRET` are
  configured. Use authorization code with S256 PKCE, a random nonce and one-time state. Bind
  state to a separate browser proof in the `__Host-automagik-id-microsoft` cookie
  (`Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=300`, with no Domain attribute).
  Atomically consume the unexpired challenge on callback. Bind it to its purpose, the
  original OAuth request and any admission context or initiating ID session.
- Request only `openid profile email`. The Worker exchanges the code against Microsoft's
  configured HTTPS endpoint with the original redirect URI and verifier. The registration
  grants neither `offline_access` nor `User.Read` or any other Microsoft Graph scope. The
  Worker makes zero Graph calls.
- Require an RS256 ID token signed by Microsoft's OIDC JWKS. Validate the signing key's
  issuer scope, the single registered client `aud`, `exp`, the saved `nonce`, and the exact
  issuer `https://login.microsoftonline.com/{tid}/v2.0`. Require UUIDs for `tid` and `oid`
  and enforce `nbf` when present. Use fixed Microsoft metadata and JWKS origins. Discard all
  provider tokens after verification, including on failure.

### Domain proof and account changes

- Bind `account.accountId` to the canonical `${tid}:${oid}`. A returning subject can
  sign in to its own ID account. A new account needs the single-use admission ticket from
  RFC 0032 Decided 9 unless the callback establishes an enabled enterprise domain. Check
  the row and consume the ticket, when required, atomically with account creation.
- Reject the consumer tenant `9188040d-6c67-4c5b-b112-36a304b66dad` for domain proof.
  Reject B2B guests for domain proof when `acct` is present and `acct !== 0`, or when
  `idp` is present and differs from `iss`. Require the signed Boolean `xms_edov === true`,
  plus a valid host from the signed `email` claim. Compare the canonical host exactly to
  an enabled `enterprise_domain` row whose `microsoft_tid` equals the signed `tid`.
  Provisioning verifies the pin against the tenant-specific issuer returned by
  `https://login.microsoftonline.com/<domain>/v2.0/.well-known/openid-configuration`.
  Missing or mismatched proof leaves the ticket gate in force for new accounts.
- Link only by explicit action on `/account` behind `requireFreshPasskeySession`. Recheck
  the initiating session, freshness and link uniqueness at the write. Require a fresh
  session for unlink and atomically refuse to disconnect the last usable sign-in method.
  A fresh Microsoft session with its link intact can enroll the first Passkey. Enforce
  the same authorization at credential insertion, including concurrent enrollments.
- On link and every successful Microsoft identity verification, set the account's
  `verifiedDomain` and `domainVerifiedAt` from current proof, or clear both to `NULL`
  when proof drops. Update the domain evidence before minting tokens. A successful
  identity-only sign-in can continue under RFC 0032 rules without enterprise claims.

## Contracts introduced

- The opt-in routes mirror Google's begin, finish and account actions under
  `/api/auth/microsoft/{start,finish,link,unlink}` and callback `/api/auth/callback/microsoft`.
  Mount only the allowlisted methods. Existing Google, Passkey and ticket routes keep their
  contracts.
- Provider ID `microsoft` uses the Google migration's provider-scoped uniqueness
  semantics for `(providerId, accountId)` and `(providerId, userId)`. Account linking never
  matches or merges emails. Each user keeps Better Auth's generated `<uuid>@id.invalid`
  placeholder. Neither D1 nor logs store raw address data, tokens or provider responses.
- Use the `https://id.automagik.si/` namespace. A live Microsoft sign-in emits
  `sign_in_method: "microsoft"`. With current proof, it also emits
  `verified_domain: "<domain>"` and `verified_domain_provider: "microsoft"`. Only
  Passkey ceremonies emit `amr: ["webauthn"]`.
- A live Passkey session, including one approving a device code, can inherit
  `linked_verified_domain` and `linked_domain_verified_at` for at most seven days from
  provider verification, while the link and domain pin remain valid. Passkey activity
  cannot advance that timestamp. Apply RFC 0059's provider provenance and selection rules
  when multiple enterprise links exist. Refresh grants carry no ceremony or domain claims.

## Threat model

One-time browser-bound state, S256 PKCE, a nonce and exact token validation protect the
callback against replay and account substitution. Pinning the directory and requiring
signed domain proof prevents same-suffix accounts in unrelated tenants, consumer accounts
and external guests from minting enterprise claims. Email changes cannot transfer an ID
account. A linked Passkey can outlive a directory suspension until the proof ages out.
The product controls that window and can deny the principal immediately under RFC 0059.

## Deliveries

1. **Migration, provider plugin, routes and account UI (ID Worker).** Miniflare and Chromium
   cover tickets, signed proofs, linking, first Passkey, unlink races, claim clearing and
   linked expiry. Security mutations must break tests when state, issuer, tenant pin, guest
   or uniqueness checks are removed. Roll back by disabling the provider, retaining account
   rows and arranging recovery for users with Microsoft as their sole method.
2. **Azure App Registration runbook and staged activation (ID Worker).** Update
   `apps/id/DEPLOY.md` with the redirect, claims, identity-only permissions, secret placement
   and rotation. Prove the claim shapes and ticket path with a synthetic workforce tenant
   before production activation. Unset either provider setting to roll back activation
   and retain Passkey or staff recovery access.

## Open questions

- Should the initial registration accept personal Microsoft accounts for invited sign-in?
  Recommend starting with workforce tenants and evaluating personal accounts separately.
  A consumer token can never supply enterprise proof.
- What if an Entra configuration omits enterprise claims expected by ID? Recommend using
  the normal ticket gate and reporting the missing proof without logging token payloads.
  Keep invite-free admission disabled until the staged claim checks pass.

## Links

- [RFC 0032](0032-automagik-id.md), [RFC 0059](0059-enterprise-domain-tenant-routing.md)
- [Google sign-in precedent](../../apps/id/src/google.ts), [Google domain migration](../../apps/id/migrations/0010_google_enterprise_domain.sql)
- [Microsoft ID token claims](https://learn.microsoft.com/en-us/entra/identity-platform/id-token-claims-reference), [optional claims](https://learn.microsoft.com/en-us/entra/identity-platform/optional-claims-reference), [multitenant issuer and signing-key validation](https://learn.microsoft.com/en-us/entra/identity-platform/access-tokens)
