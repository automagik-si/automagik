# RFC 0058: GitHub sign-in on Automagik ID

| Field | Value |
|---|---|
| Status | Proposed |
| Milestone | none (independent Worker deployment) |
| Lanes | none (independent Worker deployment) |
| Created | 2026-12-11 |

## Summary

Add optional GitHub sign-in to Automagik ID using GitHub's immutable numeric user ID.
An active member of a pinned GitHub organization can establish an enterprise domain.
A verified primary email can establish the domain only under a separate, explicitly
enabled policy. Account admission and Passkey lifecycle follow the Google model.

## Motivation

Some organizations manage access in GitHub. GitHub has no OIDC hosted-domain claim for
this sign-in flow, so ID needs a fresh organization-membership check. Organizations
that cannot use membership proof can opt into a weaker email policy per domain.

## Design

### Browser ceremony and provider permissions

- Enable only when both `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` are configured.
  Use a dedicated GitHub App for User-to-Server OAuth only, with zero repository or write
  permissions. Use only the read permissions required by the configured proof mode
  (`Members: read` for organization proof and `Email addresses: read` only when the
  email mode is deployed). Where app permissions apply to the entire registration,
  keep the default registration free of email access.
- A minimal OAuth App alternative requests `read:user` only, adding `read:org` for
  organization proof or `user:email` only for an explicitly enabled email verification
  flow. Inspect OAuth App grants and refuse scopes outside the configured identity set.
- Use authorization code with S256 PKCE and one-time state bound to a separate
  `__Host-automagik-id-github` browser proof cookie (`Path=/; HttpOnly; Secure;
  SameSite=Lax; Max-Age=300`, with no Domain attribute). Consume the matching, unexpired
  challenge atomically. Bind it to the intended proof mode, original OAuth request,
  admission context and initiating ID session where applicable.
- Exchange the code server-side against GitHub's fixed endpoint. Read
  `GET https://api.github.com/user` with a strict timeout and response-size cap,
  applied to the exchange and proof endpoints too. Validate a positive, exact numeric
  `id` and bind `account.accountId = String(user.id)` without rounding. Discard the
  access token and any other provider tokens when the callback ends, including on errors.

### Enterprise proof and link lifecycle

- **Tier 1.** Use the enabled `enterprise_domain` row's `github_org_id` and
  `github_org_login`. A domain selection may come from the initiating flow or the
  existing enterprise link. Treat it only as a lookup hint. Query
  `GET /user/memberships/orgs/{org}` at every sign-in or link and require
  `state === "active"`, the same user ID where returned, and the pinned numeric
  organization ID. The slug locates the organization. A rename requires a verified
  registry update, and a reused slug cannot pass the ID check. When SAML or Enterprise
  Managed Users (EMU) is required, enable proof only where the organization or enterprise
  enforces that policy and staged validation confirms it. GitHub organization roles
  confer no Automagik roles.
- **Tier 2.** Only an enabled row with `github_email_ok = 1` may select email proof.
  For that mode, read `GET /user/emails`. Require a single address with
  `primary === true && verified === true` and a canonical host that exactly matches the
  row. Reject consumer and public mail domains. Bound pagination and fail closed on
  incomplete or ambiguous data. Tier 1 failures never fall back to Tier 2 for an
  organization-bound domain.
- Only successful proof for an enabled row bypasses RFC 0032 Decided 9's admission
  ticket for a new account. Check the row and consume a required ticket in the same
  transaction as account creation. Persist the required proof mode and binding for an
  enterprise-bound GitHub link, independently of its cached domain attestation. Removal
  from its organization blocks the next GitHub sign-in and proof refresh. It cannot
  downgrade to identity-only sign-in. An identity-only link remains available to invited
  users and yields no enterprise claims.
- Use an explicit `/account` link action behind `requireFreshPasskeySession`. Recheck
  the initiating session and link uniqueness at the write. Require freshness at unlink
  and refuse atomically if it would remove the last usable method. A fresh GitHub session
  with its link intact can enroll the first Passkey, with the same guard at credential
  insertion. Update `verifiedDomain` and `domainVerifiedAt` on link and every verified
  GitHub callback, clearing both to `NULL` on proof failure before refusing any sign-in
  that requires it.

## Contracts introduced

- Opt-in routes under `/api/auth/github/{start,finish,link,unlink}` and callback
  `/api/auth/callback/github` follow the Google route allowlist and session rules.
  Provider ID `github` has unique `(providerId, accountId)` and `(providerId, userId)`
  keys. Usernames are mutable display data. ID never matches or merges accounts by
  email and never stores provider tokens, responses or raw emails in D1 or logs.
  Better Auth keeps its generated `<uuid>@id.invalid` placeholder.
- In the `https://id.automagik.si/` namespace, a live GitHub session emits
  `sign_in_method: "github"`. A valid Tier 1 or Tier 2 proof adds
  `verified_domain: "<domain>"` and `verified_domain_provider: "github"`.
  Only a Passkey ceremony sets `amr: ["webauthn"]`.
- A live Passkey session can carry `linked_verified_domain` and
  `linked_domain_verified_at` for up to seven days after the last successful
  provider check, while the link and domain policy remain valid. A Passkey ceremony
  or refresh grant cannot advance that timestamp. RFC 0059 defines provenance,
  device code handling and selection across enterprise links.

## Threat model

State and PKCE bind the callback to the browser and code. The immutable user ID prevents
a recycled username from inheriting access. A pinned organization ID and a fresh active
membership check exclude outside collaborators and pending invitations. Treat revoked
consent, SAML failures, API failures and ambiguous results as absent proof. A removed
member who uses a linked Passkey can still hold a recent attestation until it is cleared
or expires. The control plane can deny that principal immediately.

Tier 2 proves control of a mailbox at the provider's last verification, with no guarantee
of current employment or organization membership. Former staff can retain a verified
address after offboarding and obtain fresh proof until they lose that status. Operators
using Tier 2 must offboard through the control plane and can disable the domain policy.

## Deliveries

1. **Migration, provider plugin, routes and account UI (ID Worker).** Miniflare and
   Chromium cover ticket parity, immutable IDs, both proof modes, membership loss,
   unlink lockout, first Passkey and bounded claims. Security mutations remove state,
   PKCE, pinning and proof checks to show the tests fail. Disable GitHub to roll back,
   retaining links and using Passkey or staff recovery for accounts with no other method.
2. **GitHub App setup runbook and staged activation (ID Worker).** Update
   `apps/id/DEPLOY.md` with callback, permissions, optional SAML/EMU enforcement, secrets
   and rotation. Verify active, pending and removed members in a synthetic organization
   before production activation. Unset either provider setting to roll back activation.

## Open questions

- Which registration and proof mode should ship first? Recommend the dedicated GitHub
  App with Tier 1 only. Introduce Tier 2 as an explicit domain opt-in after testing scoped
  email permission and offboarding.
- Which membership counts when an enterprise can supply indirect membership? Recommend
  accepting active direct organization membership by default and requiring verified
  enterprise policy before enabling any indirect membership.

## Links

- [RFC 0032](0032-automagik-id.md), [RFC 0057](0057-id-microsoft-entra-sign-in.md), [RFC 0059](0059-enterprise-domain-tenant-routing.md)
- [Google sign-in precedent](../../apps/id/src/google.ts)
- [GitHub App user authorization](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app), [OAuth App scopes](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps)
- [Organization membership endpoint](https://docs.github.com/en/rest/orgs/members#get-an-organization-membership-for-the-authenticated-user), [email endpoint](https://docs.github.com/en/rest/users/emails#list-email-addresses-for-the-authenticated-user)
