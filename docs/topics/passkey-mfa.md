---
title: Heimdall Monitoring passkey and TOTP multi-factor authentication
description: Protect the Heimdall Monitoring console with TOTP authenticators and WebAuthn passkeys, plus OIDC single sign-on. Self-hosted, with recovery codes.
---

# Passkeys, TOTP and single sign-on

Heimdall supports two second factors and OIDC single sign-on.

| Method | Use it for |
| --- | --- |
| **TOTP** | An authenticator app. The first admin enrolls it in the setup wizard and receives recovery codes. |
| **Passkeys (WebAuthn)** | Hardware keys and platform passkeys. |
| **OIDC SSO** | Keycloak, Authentik, Okta, Google, Entra ID and other identity providers. |

Keep the recovery codes. They are the way back in if you lose your device.

## Passkey settings

Passkeys are bound to the hub's hostname, so two settings must match the URL in the browser:

- `HEIMDALL_RP_ID`: the hostname, for example `heimdall.example.com`
- `HEIMDALL_ORIGIN`: the full origin, for example `https://heimdall.example.com`

If you change the hostname, users must enroll their passkeys again.

## Managing factors

Manage factors in **Settings → Your sign-in security** (authenticator app, passkeys, recovery codes). The same actions are available through the API:

- TOTP: `POST /api/v1/auth/mfa/totp/enroll` with `{"action":"start"}`, then confirm with a code.
- Passkeys: `POST /api/v1/auth/mfa/webauthn/register/options`, then `…/register/verify`.

Adding or replacing a factor needs a session that has already passed MFA.

## Single sign-on

Create a confidential client in your identity provider with the redirect URI `https://<hub>/api/v1/auth/oidc/callback`. Then add the issuer, client ID and secret under **Admin → Identity**.

## Troubleshooting

- **Passkey prompt fails:** `HEIMDALL_RP_ID` and `HEIMDALL_ORIGIN` must match the browser URL.
- **MFA or SSO broke after a restore:** `HEIMDALL_SECRET_KEY` changed. Restore the original key.
- **`429 rate_limited`:** wait for the `Retry-After` time.

More in [troubleshooting](../user-guide/troubleshooting.md) and the [security model](../design/security-model.md).
