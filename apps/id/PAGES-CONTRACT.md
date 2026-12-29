# Sign-in, consent, and account page contract

The Worker serves `pages/sign-in.html`, `pages/consent.html`, `pages/device.html`,
`pages/signed-in.html`, and `pages/account.html` at `/sign-in`, `/consent`, `/device`,
`/signed-in`, and `/account`, respectively. GET and HEAD at `/` redirect to
`/account` with `Cache-Control: no-store`. GET and HEAD at `/robots.txt` return
`text/plain; charset=utf-8` crawler rules; other methods answer `405`. An absent
page returns plain text `501 page not built yet`.
Scripts and styles are served from the same origin. No third-party scripts,
analytics, external fonts, or tokens in browser storage are needed.

## Security headers

Every response the Worker returns carries these, whatever produced it: the pages,
their files, the API, the well-known metadata, redirects and errors.

| Header | Value |
| --- | --- |
| `Content-Security-Policy` | `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'` |
| `X-Content-Type-Options` | `nosniff` |
| `Strict-Transport-Security` | `max-age=31536000; includeSubDomains` (no preload) |
| `Referrer-Policy` | `no-referrer` |
| `X-Frame-Options` | `DENY` |

The pages also answer with `Cache-Control: no-store`. Status, body, `Location`
and every `Set-Cookie` pass through unchanged. The policy has no `unsafe-inline`
or `unsafe-eval`: the pages keep every script and style in their own files under
`pages/`, never inline, and their own `<meta>` policy may be stricter but never
looser. A page is served only at its own address. Direct `.html` paths such as
`/sign-in.html`, `/consent.html`, `/device.html`, `/signed-in.html`, and
`/account.html` answer 404.

## HTTP conventions

All paths below are relative to the identity service's origin. Use same-origin
fetch with `credentials: "include"`, `Accept: application/json`, and for POST
`Content-Type: application/json`. Cookies are HttpOnly; the page never reads them.
Use the browser's normal `Origin` header; never invent one. Request bodies and
responses are JSON unless stated otherwise. Never log challenges, codes, tokens,
cookies, or the provider's signed query.

Errors from authentication endpoints normally have `{code: string, message: string}`
and an HTTP 4xx status. OAuth errors can use `{error: string, error_description?: string}`.
An authorization decision can instead return HTTP 200 with
`{redirect: true, url: string}` where the URL carries an `error` parameter. Always
inspect both status and body. A 429 means wait before retrying; show the wait from
`X-Retry-After` in seconds. Network failures and unexpected responses need a retry
state. Never display raw HTML returned by a failed API call.

## Account and profile pictures

GET and HEAD `/account` serve the profile and **Ways in** cards with
`Cache-Control: no-store`.
The page reads `GET /api/auth/get-session` to show the signed-out view or the
account's display name and profile picture. The session reports `user.image` as
a URL on the configured ID origin or `null`. Without a picture the page shows
the first letter of the display name. The signed-out view links to
`/sign-in?return_to=/account`. Sign out below the cards calls
`POST /api/auth/sign-out`.

**Ways in** reads the signed-in account's keys from
`GET /api/auth/passkey/account/list`. It shows the count, names, backup status
and dates when known, and warns when there is a single key. A failed list can be
retried without blocking the profile or optional Google controls. A successful
addition marks the public row **New** for the current account view.

`GET /api/id/account/methods` requires a live session and returns
`{hasPasskey: boolean, passkeyCount: number, googleLinked: boolean, verifiedDomain: string | null}`.
The domain describes the current Google sign-in session. Account methods omit
email addresses, Google subjects and OAuth tokens.

When Google is enabled, the Ways in card shows Google availability or connection
status and the session's verified domain when present. **Connect Google** is
shown on an unlinked account signed in with a passkey. It calls
`POST /api/auth/google/link` with `{}` and
requires a passkey sign-in less than five minutes old. The response is `{url}`
for a new Google proof. The callback checks that the same passkey session is
still active and refuses a subject already linked to another account. Linking
preserves the current session and ID subject.
**Disconnect Google** is shown while Google is enabled and linked. It calls
`POST /api/auth/google/unlink` with `{}` and receives
`{status: true}` on success. It requires a passkey or Google sign-in less than
five minutes old. HTTP 409 `{code: "LAST_SIGN_IN_METHOD"}` means the person must
add a passkey before disconnecting. Both POSTs require the service's own `Origin`,
return 401 without a live session, and return 403 `{code: "SESSION_NOT_FRESH"}`
when a live session fails the method or freshness requirement. They answer 404
when Google is disabled. Google action and callback results appear in Genie's
status bubble. Profile picture feedback stays on the profile card.

The optional `workspaceConnectionsUrl` config value enables the **Connect Workspace
apps** link beside Sign out independently of Google. The browser requires HTTPS
and a URL without embedded credentials, then opens it with `target="_blank"` and
`rel="noopener noreferrer"`.

The page accepts PNG, JPEG and WebP photos. It uploads files up to 256 KiB as
selected and shrinks larger photos in the browser before uploading. Selected
files over 25 MiB are refused before decoding.

- `PUT /api/id/avatar` takes raw image bytes with a matching `Content-Type` of
  `image/png`, `image/jpeg`, or `image/webp`. Files must be 1 to 262,144 bytes
  with dimensions from 1 to 4,096 pixels. Success returns HTTP 200 and
  `{picture: "<ID origin>/avatars/<opaque UUID>"}`. Each upload generates a new
  URL and replaces the previous record. Uploads discard non-image metadata and
  preserve only the EXIF orientation needed for display. Served bytes and size
  may differ from the upload.
- `DELETE /api/id/avatar` removes the picture and returns HTTP 200 with
  `{picture: null}`. Deleting an account also removes its picture record.

Both mutations require a valid session and check the origin of the browser
request. They return `Cache-Control: no-store`. Use 401 to return to the
signed-out view, 403 for a refused origin, 400 for empty or invalid image bytes,
413 for an oversized image, and 415 for an unsupported media type. Upload and
removal share a limit of 20 requests per account per 60 seconds. A 429 supplies
the wait in seconds in both `Retry-After` and `X-Retry-After`.

GET `/avatars/<id>` serves the picture publicly with its validated image media
type, `Content-Length`, `Content-Disposition: inline`, and
`Cross-Origin-Resource-Policy: cross-origin`. HEAD returns the same headers
without the body. The lowercase UUID contains no account identifier. Missing,
replaced, and removed pictures return 404 with `Cache-Control: no-store`.
Successful reads use `Cache-Control: public, max-age=31536000, immutable`. A
browser or relying party that already cached an old URL may retain its copy.

### Language

ID holds each person's language for every Automagik app: `en`, `pt-BR` or `es`
(BCP 47). `user.locale` in the session is the person's own choice, or `null` for
**Automatic**. `user.detectedLocale` is the language their browser asked for at the
last sign-in, or `null` when none was supported yet.

- `PUT /api/id/locale` takes `Content-Type: application/json` with
  `{"locale": "en" | "pt-BR" | "es" | null}` and nothing else. Success returns HTTP
  200 and `{locale}`, the stored choice. It requires a valid session, checks the
  origin of the browser request and returns `Cache-Control: no-store`. Refusals are
  `{code, message}`: 400 `INVALID_LOCALE` for any other value or body, 401
  `UNAUTHORIZED`, 403 `FORBIDDEN` for a refused origin, 405, and 429 `RATE_LIMITED`
  after 20 changes per account per 60 seconds, with the wait in `Retry-After` and
  `X-Retry-After`. Pictures have a separate limit.
- Detection runs when a browser sign-in (passkey, WhatsApp or Google) starts a
  session. It takes the first supported language of `Accept-Language` by quality: any
  `pt` is `pt-BR`, any `es` is `es`, any `en` is `en`. With no match the earlier value
  stays. It runs after the response, never changes the choice, and its failure is
  ignored. Only the matched tag is stored, never the header. Device codes, token
  refreshes and server-to-server grants detect nothing.

Relying parties with the OIDC `profile` scope receive `locale` beside `name` in the ID
token and through `GET /api/auth/oauth2/userinfo`, which also answers an explicit
`claims.userinfo.locale`. Its value is the choice, else the detected language. With
neither, the claim is omitted, never `null`. Tokens already issued do not change: a new
sign-in or the next refresh carries the new value, as for `name` and `picture`.
Discovery lists `locale` among the supported claims.

The account page's **Language** control sits in the profile card and offers Automatic,
English, Português and Español. Automatic names the detected language when there is
one, as in `Automatic (Português)`. A choice shows as pressed only once the service has
stored it, and feedback uses the profile card's status line. The page speaks the new
language at once.

All five pages speak these languages. A signed-in person sees the one they chose, or
their browser's when they chose none; with nobody signed in it is the browser's, and
English when the browser asks for none of the three. The Worker decides this for each
page answer and writes it on `<html lang>`; a failed lookup counts as no choice.
`/i18n.js` then puts the page's own text in that language, and `id.css` keeps a page
that is not in English unseen until it has (for at most four seconds, and never when
scripts are off). A page that learns who the person is after it loaded, as at sign-in,
changes to their language there.

Only what a person reads is translated. Codes, scopes, addresses, the prefilled
WhatsApp message, app and account names, and the name stored with a new passkey stay
as they are; the account page shows a passkey name it gave itself, such as
`Chrome on Mac`, in the page's language.

### Picture claim

Relying parties with the OIDC `profile` scope receive the picture URL as
`picture` in the ID token and through `GET /api/auth/oauth2/userinfo`. The
UserInfo response can also include it when requested explicitly with
`claims.userinfo.picture`. Responses omit the claim if the account has no
valid URL on the configured ID origin. Discovery lists `picture` among the
supported claims.

## Provider query and continuation

`loginPage` is `/sign-in`; `consentPage` is `/consent`. The provider redirects to
them with the original authorization parameters and signature metadata:

- `client_id`, `redirect_uri`, `response_type=code`, `scope` (space-separated).
- `state`, `nonce`, `code_challenge`, `code_challenge_method=S256` when supplied.
- Optional standard parameters such as `prompt`, `max_age`, `login_hint`,
  `resource` (which can repeat), `claims` (JSON), `ui_locales`, and `acr_values`.
- Provider metadata `exp`, `ba_iat`, `sig`, the repeated `ba_param`
  signed-parameter list, and optional `ba_pl` continuation metadata.
  Treat every unknown parameter as opaque and preserve it as received.

Set `oauth_query = window.location.search.slice(1)` once. Preserve the complete
query, including repeated parameters and signature metadata, without editing,
sorting or rebuilding it. The page never verifies a signature itself. Both pages
can request a verified client name with:

`POST /api/auth/oauth2/public-client-prelogin`

```json
{"client_id":"the client_id from the query","oauth_query":"the complete query without ?"}
```

Success is HTTP 200, with `{client_id, client_name?, client_uri?, logo_uri?,
contacts?, tos_uri?, policy_uri?}`. Only `client_id` and configured public metadata
are returned. Use `client_name` as text, falling back to `client_id`. Do not trust
a name or URL provided directly in the page query. Failed, expired or modified
queries must show an error and ask the user to restart from the product. Do not
load an untrusted logo or turn arbitrary metadata into HTML.

For sign-in requests, include `oauth_query` in the passkey verification POST body
or the WhatsApp or Google start body. The provider verifies it and resumes authorization when
the session cookie is set. A successful verification can therefore return
`{redirect: true, url: string}` instead of the ordinary credential/session result.
Navigate to that server-returned URL. This is required for `prompt=login` and
`max_age`: the provider recognizes that the new session satisfied fresh sign-in.

For `prompt=create`, first sign out an existing session, create the account
without `oauth_query` in its verification body, and then call:

`POST /api/auth/oauth2/continue` with `{oauth_query, created: true}`.

To continue an already signed-in session when fresh sign-in is not requested,
use `{oauth_query, selected: true}`. At least one continuation flag is required.

Success is `{redirect: true, url: string}`. Navigate to that URL; the server chooses
the next page or registered product callback. Never navigate directly to a
query's `redirect_uri`. A standalone sign-in without a provider query should show
the signed-in state and no invented destination.

## Sign-in page

On load, call `GET /api/id/config`. Response:
```ts
{ phoneEnabled: false, whatsappEnabled: boolean, googleEnabled: boolean,
  workspaceConnectionsUrl?: string }
```
Show each optional sign-in method only when its flag is true. With WhatsApp, the person
sends a prefilled message from the
returned link or QR code; the page collects no phone number or code. A config
failure leaves passkey sign-in available with the optional methods hidden.

Optionally call `GET /api/auth/get-session`. Response is `null` when signed out,
or `{session: {id, userId, expiresAt, ...}, user: {id, name, ...}}`. No email
is returned. Existing users can continue the provider flow or use
`POST /api/auth/sign-out` with `{}` (response `{success: true}`) to choose another
account. Treat session fields as data; never persist the returned token.

**Standalone return destinations.** For a return, the query must contain exactly
one `return_to` and no other parameters.

- The literal `/account` keeps the configured sign-in methods available. An
  existing session or a returning sign-in goes straight to `/account`. A
  standalone first-passkey signup shows its saved guidance and backup link.
- The literal `/device` can include one `?user_code=` suffix with 1 to 32 letters,
  digits or hyphens (URL-encoded as part of the return value). This flow offers
  passkeys only. An active or newly verified passkey session returns to that
  same-origin device path. Other sessions need a passkey sign-in first.

Invalid values, duplicate keys and extra parameters grant no return destination.

Offer **Use a passkey** and **Create a passkey**. The latter creates an account
through the authenticator, without a sign-up form, email or prior session.
**Can’t find your passkey?** starts closed and provides three local recovery tips.
The passkey screen opens the disclosure after a browser cancellation or abort, or
after `INVITATION_USED` from registration options, registration verification,
WhatsApp start or Google start. These results keep their sign-in feedback and
return focus to the action. Other failures preserve the disclosure state. Staff
recovery has its own prompt and ticket flow.

Authentication:

1. `GET /api/auth/passkey/generate-authenticate-options`, with no body. Response
   is WebAuthn `PublicKeyCredentialRequestOptionsJSON`: `{challenge, rpId,
   timeout?, userVerification, allowCredentials?, extensions?}`. With no session,
   `allowCredentials` is omitted or empty, enabling discoverable credentials.
2. Convert the JSON options' base64url byte fields to ArrayBuffers and call
   `navigator.credentials.get({publicKey})` from the explicit passkey action.
   These pages have no username field and do not start conditional mediation.
3. Serialize the credential with `credential.toJSON()` where supported, or the
   equivalent base64url WebAuthn JSON shape. `POST /api/auth/passkey/verify-authentication`
   with `{response: AuthenticationResponseJSON, oauth_query?: string}`. The normal
   response includes `{session: {...}, user: {id, name, ...}}` and sets the session
   cookie. A provider flow can instead return `{redirect: true, url}` as above.
4. Follow the server redirect or use the continuation rules above.

Account creation:

Sign-up is by invitation only. An invitation link carries an admission ticket in
the URL fragment, `#ticket=<ticket>`: either `/sign-in#ticket=…` or a product's
authorization URL with the fragment, which the provider's redirect to `/sign-in`
keeps. On load the sign-in page reads `ticket` from the fragment, keeps it in
memory only and removes the fragment with `history.replaceState`, leaving the
path and the provider query exactly as they were. The ticket is sent only in the
request header `X-Automagik-Admission: <ticket>`, never in a query or a body, and
is forgotten once an account exists. Without a ticket, **Create a passkey** says
that new accounts need an invitation and calls nothing.

**Create a passkey** always creates a fresh account. If a session is active, the
page signs out before requesting registration options. Both registration steps
ignore session identity while retaining the WebAuthn challenge cookie.

1. `GET /api/auth/passkey/generate-register-options`, no body, with the
   `X-Automagik-Admission` header. Optional query
   `authenticatorAttachment=platform` or `cross-platform`; omit for broad support.
   Without a valid, unused ticket the answer is HTTP 403 with
   `{code, message}`, and nothing is stored:
   - `INVITATION_REQUIRED`: no ticket was sent.
   - `INVITATION_INVALID`: the ticket failed a check (signature, issuer, audience,
     expiry, purpose), or the service has no admission key configured.
   - `INVITATION_USED`: the ticket already made an account, or it has started its
     ten ceremonies.
   A retry with the same unused ticket (after a cancelled prompt or a failed
   credential write) starts a fresh ceremony. The verification POST also returns
   `INVITATION_INVALID` if the ticket expires beyond its 30-second clock skew
   before the credential is saved.
   Response is `PublicKeyCredentialCreationOptionsJSON`: `{challenge, rp: {id,
   name}, user: {id, name, displayName}, pubKeyCredParams, timeout?,
   excludeCredentials?, authenticatorSelection, attestation?, extensions?}`.
   Discoverable credentials and user verification are required. Display names
   contain no internal email address.
2. Convert byte fields and call `navigator.credentials.create({publicKey})`.
3. `POST /api/auth/passkey/verify-registration` with
   `{response: RegistrationResponseJSON, createSession: true, name?: string,
   oauth_query?: string}`. Omit `oauth_query` for `prompt=create` as described above.
   The ceremony is already bound to its ticket. If a ticket header
   is sent, it must be valid for sign-up. If another
   ceremony on the same ticket finished first, the answer is HTTP 403
   `{code: "INVITATION_USED", message}`.
   Success includes the stored passkey's `{id, name?, credentialID, ...}`, plus
   `{session: {...}, user: {id, name, ...}}`; a session cookie is set. Never display
   or store the stored public key, session token or internal technical fields.
   A provider flow can instead return `{redirect: true, url}`.
4. After successful verification, the page reads the backup-state bit from the
   just-created credential's authenticator data when available. That determines
   the synced, this-device-only or unknown guidance. A product signup shows the
   guidance and account address for 4000 ms before following the server redirect
   or resuming the signed query. The progress bar is hidden with reduced motion
   and the pause still lasts 4000 ms. A standalone signup immediately shows the
   guidance and **Add a backup passkey**, linking to `/account#ways-in`. Returning
   passkey, WhatsApp and Google sign-ins continue without the pause.
   A cancelled or failed ceremony requires new options. Challenges are single use.
   Starting registration with a ticket creates
   one internal user row before successful verification, and every retry on that
   ticket reuses it; there is no signed-in session yet.

### Staff recovery

Staff issue a standalone `/sign-in#recover=<ticket>` link after verifying the
person separately. On load the page removes the fragment and keeps the ticket
only in memory. The recovery view takes precedence over any browser session.
It offers **Save a new passkey** and explains that saving signs the account out
on all devices. It opens the authenticator only after the person chooses that
action.

1. `GET /api/auth/passkey/recover/generate-register-options` with
   `X-Automagik-Admission: <ticket>` returns the same WebAuthn creation options as
   sign-up, with the account's existing credentials in `excludeCredentials`.
   Discoverable credentials and user verification are required.
2. Call `navigator.credentials.create({publicKey})`, then
   `POST /api/auth/passkey/recover/verify-registration` with
   `{response: RegistrationResponseJSON}` and the same admission header.
   Both requests ignore the browser's signed-in identity. The challenge is bound
   to the ticket and its subject. A recovery ticket cannot be used for sign-up.
3. Success is HTTP 200 `{status: true}`. The page forgets the ticket and offers
   **Continue with a passkey**. Saving the passkey revokes all of the account's
   sessions and refresh tokens across products in the same write. Existing
   passkeys stay registered. Recovery creates no session and returns no product
   redirect. Choosing **Continue with a passkey** signs out any remaining session
   in that browser so its authenticator can discover the recovered passkey.

Both routes return 403 with `RECOVERY_REQUIRED` for a missing ticket,
`RECOVERY_INVALID` for a malformed or expired ticket, wrong purpose or missing
account, and `RECOVERY_USED` for a claimed ticket. Unknown and deleted accounts
receive the same refusal as an invalid ticket. Invalid, expired and used links
end the flow with instructions to ask support for a new link if needed. A
cancelled prompt, verification failure, network or service error allows a
retry with fresh options. A 429 shows the retry wait. A browser without
WebAuthn asks the person to open the link in a browser that supports passkeys.

For browsers without the WebAuthn JSON conversion helpers, use the matching
Better Auth passkey client or a WebAuthn JSON adapter. Do not send a raw
`PublicKeyCredential` to JSON.stringify; its binary fields will be lost.

### Google sign-in

**Continue with Google** calls `POST /api/auth/sign-in/social` with `{}` or
`{oauth_query}` for an active signed authorization request. Send an available
invitation in `X-Automagik-Admission` only. Follow the returned `{url}` only to
Google's HTTPS authorization endpoint. Google redirects the browser to
`GET /api/auth/callback/google`. The Worker checks the single-use state against the
browser cookie, exchanges the code using S256 PKCE and verifies the ID token
before reading the subject or hosted domain. It resumes the signed authorization
request or redirects a standalone sign-in to `/account`. A `prompt=create` request
resumes only when the Google proof creates an account. A refused sign-in goes
back to `/sign-in` with a fixed error marker in the fragment. The browser displays
its own text and removes the fragment from the address. Both routes return 404
when Google is disabled.

WhatsApp inbound proof, only when `whatsappEnabled` is true:

1. `POST /api/auth/whatsapp/start` with `{oauth_query?: string}`. Preserve the
   signed provider query exactly as described above. No phone number or linking
   flag is accepted from the browser. When the page holds an invitation's ticket,
   send it in the `X-Automagik-Admission` header: it is used only if the number
   has no account yet. A ticket that fails a check answers HTTP 403
   `{code: "INVITATION_INVALID", message}`; an already recorded one,
   `{code: "INVITATION_USED", message}`. Without the header, start works as before. Success: `{url: string, code: string,
   expiresAt: number}`. The expiry is Unix time in milliseconds, five minutes
   after creation. A new Secure, HttpOnly, host-only SameSite=Lax challenge cookie
   binds this request to the browser. The URL is a WhatsApp link with the message
   prefilled. Show the code and an open-WhatsApp action; on desktop the designer
   can also show a QR code for the exact returned URL. The person must send the
   message themselves; no code is sent to them.
   For `prompt=create`, omit `oauth_query` here and call the documented
   `{created: true, oauth_query}` continuation after status becomes verified.
2. Poll `GET /api/auth/whatsapp/status` every two seconds, with credentials and
   no body or query parameters. Before proof, success is `{status: "pending"}`.
   After expiry, a missing cookie or an already used proof: `{status: "expired"}`.
   Stop polling on expiry, navigation away, or completion. A restart requires
   another start request and a new message; do not reuse an old link or code.
3. On proof, a standalone sign-in returns `{status: "verified", user: {id, name}}`
   and sets Better Auth's session cookie. With a signed provider query it normally
   returns `{redirect: true, url: string}` through the same provider hooks as
   passkey sign-in. Navigate only to this server-returned URL. The browser never
   receives a phone number to choose or an account-linking option. The verified
   sender determines the account, regardless of any existing browser session.
   A number with no account gets one only if the start request carried a valid,
   unused ticket. Otherwise the proof is spent, the challenge cookie is cleared,
   nothing is created and status answers `{status: "invitation_required"}` (no
   ticket was sent) or `{status: "invitation_used"}` (the ticket was used
   meanwhile). If the ticket has expired beyond its 30-second clock skew when
   the account is written, status answers 403 with `INVITATION_INVALID`. Stop
   polling and display the corresponding invitation message. A temporary user
   write failure leaves a live ticket available to start a fresh proof.
4. Treat 429 as a wait state, 403 as an invalid/cross-site request, and a signed
   query error as a request to restart from the product. A direct POST to status
   is not public and returns 404. Do not call `/api/omni/inbound` from a page;
   it is the authenticated server-to-server proof receiver.

The legacy `/api/auth/phone-number/send-otp`, `/api/auth/phone-number/verify` and
`/api/auth/sign-in/phone-number` endpoints always return 404. There is no phone
number input, code-to-browser delivery, resend-code action or linking flag in the
new flow. The pages use `whatsappEnabled`; `phoneEnabled` remains false for
compatibility with the retired outbound flow.

WhatsApp states: unavailable/hidden, starting, link and code ready, waiting for the
person's message, pending proof, expiry with restart, verified, redirecting,
rate-limited, invalid provider request and service/network error. Never promise
that opening WhatsApp or scanning a QR code completes sign-in: sending the
message is required. An invalid or unrecognized sender identifier gets no reply
and cannot complete proof.

Required visible states: loading/config, passkey offered, authenticator prompt
pending, passkey cancelled, sign-up needs an invitation, invitation used,
invitation not valid or expired, WhatsApp number needs an invitation,
passkey unavailable, passkey failed with retry, account created, signed in,
continuing to product, WhatsApp offered only when enabled, waiting for a message,
expired proof, restart wait, rate limited, service/network error,
invalid or expired provider request. The page conditionally offers Google sign-in
and has no email or password field.

## Session management

A signed-in person can see their own sessions and sign out of one or all of them.
All three routes need the session cookie; without one they return 401. A page
never receives a session token here: sessions are named by `id`.

`GET /api/auth/list-sessions` returns the caller's active sessions only:
`[{id, userId, expiresAt, createdAt, updatedAt, ipAddress?, userAgent?}, ...]`.
There is no `token` field. Compare `id` with `session.id` from
`GET /api/auth/get-session` to mark the current one. Listing needs a recent
sign-in: a session older than a day returns 403 with code `SESSION_NOT_FRESH`;
ask the person to sign in again.

`POST /api/auth/revoke-session` with `{id: string}` signs out that one session.
Success is `{status: true}`. A body without a string `id` returns 400 with code
`INVALID_SESSION_ID`; any other field, a `token` included, is ignored. The caller
is authenticated before the id is looked up, and the lookup is scoped to the
caller's sessions, so a signed-out request reads no session row. A session of
another person, or an unknown id, is left untouched and still answers
`{status: true}`, so the answer reveals nothing about other sessions.

`POST /api/auth/revoke-sessions` with `{}` signs out every session of the caller,
the current one included. Success is `{status: true}`; the page then shows the
signed-out state.

Signing out of other sessions while keeping the current one is not offered as a
separate route: revoke each listed session that is not the current one.

## Consent page

Require a session through `GET /api/auth/get-session`. If absent, show session
expired and a restart action; do not post consent automatically. Verify client
metadata using `public-client-prelogin` with the signed query before displaying
the client name and requested permissions. Show the space-separated `scope`
entries as individual permissions: `openid` identifies the person, `profile`
shares the display profile, `offline_access` requests continued access. Unknown
scopes must be shown as text, not silently hidden. If `claims` requests UserInfo
claims, show the requested claim names as well; this delivery offers no email scope.

Buttons **Allow** and **Deny** call `POST /api/auth/oauth2/consent`:

```json
{"accept":true,"oauth_query":"complete query without ?"}
```

For denial, set `accept: false`. Optional `scope` is a space-separated accepted
subset; omission accepts all requested scopes. Optional `claims` selects accepted
claims; omit it when accepting all shown claims. Success for both decisions is
`{redirect: true, url: string}`. Navigate to the server-returned URL. Consent-page
queries in this version contain the signed authorization request, not an issued
authorization code. Never invent a `code` body field from an older plugin example.

First-party clients can bypass this page because their seeded `skipConsent`
flag is true. Third-party clients keep it false; explicit `prompt=consent` can
also cause a prompt. Required states: validating request/session, client name and
scopes ready, allow/deny pending, continued, session expired, signature/expiry
failure, permission error, rate limit and network error. Never consent on load.

## Passkeys on an existing account

A signed-in person can add and list passkeys on the account page. Rename and
delete are API-only. These routes act on the current account. The separate
**Create a passkey** flow keeps ignoring the existing session.

**Fresh sign-in.** Adding and deleting need a session created by a passkey
ceremony less than five minutes ago. An enabled, linked Google sign-in session
less than five minutes old can enroll the first passkey. Adding further passkeys
and deleting any passkey require a fresh passkey sign-in. HTTP 403
`{code: "SESSION_NOT_FRESH"}` means the current session cannot make the change.
`get-session` reports `session.signInMethod` (`"passkey"`, `"whatsapp"`,
`"google"` or `null`) and the original `session.createdAt`. Listing and renaming
need only a session.

The account page asks the person to confirm with an existing passkey when they
have keys but their session method or age requires a fresh proof. It uses a
20-second margin before the five-minute cutoff. Confirmation uses the sign-in
options and verification endpoints above with the returned credential scope and
without an OAuth query. The page checks the verified user ID before enrollment.
A different user gets a reload for their account and no enrollment request.
With zero keys, an enabled, linked Google session can enroll throughout the
full freshness window. An expired Google session with no keys is asked to sign
in again. If age is unavailable, the server determines freshness. A WhatsApp
session with no keys sees the empty state without an Add control.

Without a session, every route here answers HTTP 401 `{code: "UNAUTHORIZED"}`.

Adding a passkey:

1. `GET /api/auth/passkey/add/generate-register-options` with no body. The account
   page sends no OAuth query. Response is the same
   `PublicKeyCredentialCreationOptionsJSON`, for the signed-in account:
   `excludeCredentials` lists the account's existing passkeys so an authenticator
   is not enrolled twice.
2. Convert byte fields and call `navigator.credentials.create({publicKey})`.
3. `POST /api/auth/passkey/add/verify-registration` with
   `{response: RegistrationResponseJSON, name?: string}`. The ceremony is bound to
   the session that started it: verifying under another session is refused (401).
   The account page sends neither an OAuth query nor `createSession`. The current
   session stays. Success is HTTP 200 with the new passkey as listed below. A
   failed or cancelled ceremony needs new options. Both Add steps can return
   `SESSION_NOT_FRESH`. The page offers confirmation when there is an existing key
   and sign-in again when there is only an old Google session. A ceremony rate
   limit disables both Add controls until the retry countdown finishes.

Listing via `GET /api/auth/passkey/account/list` returns an array ordered by
creation time and then ID. Rows are
`{id: string, name: string | null, createdAt: string | null, deviceType:
"singleDevice" | "multiDevice", backedUp: boolean}`. The date is ISO 8601 when
known, and older rows can have a null date or name. The page formats the local
day and uses **Passkey** as the default name. The public service row ID
identifies a row across refreshes and names it for rename or delete. The
credential ID, public key, counter, transports and authenticator model stay
on the service.

Renaming: `POST /api/auth/passkey/account/rename` with `{id, name}`; the name is
trimmed and must be 1 to 64 characters. Success is `{passkey: {...}}` as listed.

Deleting: `POST /api/auth/passkey/account/delete` with `{id}`, behind a fresh
sign-in. Success is `{status: true}`. Deleting the account's last passkey is
allowed only when WhatsApp sign-in is enabled and the account has a verified
phone number usable for WhatsApp sign-in. Otherwise the service returns HTTP
409 `{code: "LAST_PASSKEY"}`. The person must add another passkey first. A Google
link alone does not satisfy the delete guard. Google's unlink guard separately
returns `LAST_SIGN_IN_METHOD`.

A missing ID and another person's ID both answer HTTP 404
`{code: "PASSKEY_NOT_FOUND", message: "Passkey not found"}`, byte for byte the same.
A malformed body is HTTP 400 `{code: "INVALID_REQUEST"}`.

## Connect a device

A CLI or other input-constrained client uses the RFC 8628 device grant. It asks
`POST /api/auth/device/code` (form or JSON: `client_id`, `scope`, optional repeated
`resource`) for `{device_code, user_code, verification_uri, verification_uri_complete,
expires_in, interval}`, shows the person the code and `verification_uri`
(`/device` on this service) or opens `verification_uri_complete`
(`/device?user_code=XXXXXXXX`), and polls `POST /api/auth/oauth2/token` with
`grant_type=urn:ietf:params:oauth:grant-type:device_code`. Only a reviewed, enabled
client registered for that grant gets a code; anything else is `invalid_client`. A
request that names an account (`user_id`, even empty) is 400
`{error: "invalid_request"}`: a code belongs to whoever claims it on the device page.
Codes last ten minutes; the interval is five seconds, and a client that polls sooner
gets `slow_down`. The provider's own `/api/auth/device`, `/api/auth/device/approve`,
`/api/auth/device/deny` and first-party `/api/auth/device/token` routes are not
offered (404): a code is answered only on the device page, and never becomes a
browser session. Every `/api/auth/device*` and `/api/id/device/*` answer carries
`Cache-Control: no-store`.

The device page needs a passkey session. On load it calls
`GET /api/auth/get-session`; without a session, or with one whose
`session.signInMethod` is not `"passkey"`, it goes to
`/sign-in?return_to=<this page and its code>` as described above. It never answers
a code on load.

Its three calls are same-origin JSON POSTs with `{user_code}` (at most 64
characters; longer is 400 `{error: "invalid_request"}`). Each refuses another origin
(403), any method but POST (405), no session (401 `{error: "unauthorized"}`) and a
session it cannot read (503, the code unchanged). Each is one conditional write on a
pending, unexpired code that also checks the session, so of two answers to one code
only one succeeds. When the write changes nothing the answer says why: an unknown
code is 400 `{error: "invalid_grant"}`, an expired one 400
`{error: "expired_token"}`, one already answered 409 `{error: "invalid_grant"}`,
one of another account 409 `{error: "access_denied"}`, and a session that ended
meanwhile 401.

1. The page shows the code from `?user_code=`, normalized to capitals in two halves
   (`ABCD-EFGH`), in one text field, and **Continue**. A code shorter than four
   letters or digits is not sent.
2. **Continue** calls `POST /api/id/device/claim` with the code without separators.
   It needs a passkey session (403 `{error: "access_denied"}` for a WhatsApp or
   older one), claims a pending code nobody claimed yet, or this account already
   did, and answers `{user_code, account: {name}, client_id, scope, client_name?,
   resource?, resource_names?}`. `account` is the account that claimed the code, by
   its display name only (`name` is a string or null; never an ID or an email): the
   browser's session may have changed in another tab since the page loaded.
   `client_name` and `resource_names` are the service's reviewed names for the client
   and its resources.
3. The page shows who claimed the code, from the claim's `account` (`Signed in as
   <name>`, or `Signed in with Automagik ID` while the account has only its
   placeholder name), never the account the page loaded with, the code, what
   the client asks for (the scopes as on the consent page, and `Use <resource name>`
   for each resource), **Allow** and **Cancel**.
4. **Allow** calls `POST /api/id/device/approve`, **Cancel**
   `POST /api/id/device/deny`, on a code this account claimed. Success is
   `{success: true}`. Approval needs a live passkey session (403
   `{error: "access_denied"}` otherwise); cancelling, any live session of the
   account. Approval records the approving session on the code. When the client
   redeems it, the provider reads that session from the code it consumed, and the
   tokens carry `amr: ["webauthn"]` and the `https://id.automagik.si/sign_in_method`
   claim `"passkey"` only while that passkey session of the account still exists. Ending
   that session before the client redeems the code, or a staff recovery of the
   account, deletes the code. After **Allow** the page says *You’re signed in to
   <client> — you can close this tab and return to your terminal.*

Required states: loading, signing in first, code entry, code too short, wrong
code, request ready, allow/cancel pending, allowed, cancelled, expired code, code
already answered, code of another account, rate limit and network error.

## Signed in

A native app that finished a loopback sign-in (RFC 8252, `http://127.0.0.1:<port>/callback`)
can send the browser to `/signed-in?app=<client_id>`. The page calls
`GET /api/id/app?client_id=<client_id>` only when `app` is lower-case letters, digits
and hyphens. The answer is `{client_id, client_name}` for a reviewed native client in
`clients.json`, and 404 for anything else. The page names the app only from that
answer and never shows the address's own text. It also calls
`GET /api/auth/get-session` to show `Signed in as <name>` when the account has a name
of its own, and says *You can close this tab and return to your terminal.*
