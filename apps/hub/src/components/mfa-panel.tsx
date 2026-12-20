"use client";

import { useCallback, useEffect, useState } from "react";
import { createPasskey, passkeysSupported } from "@/lib/mfa/webauthn-client";
import { call } from "./settings-api";

type Status = {
  mfaEnrolled: boolean;
  totp: boolean;
  passkeys: Array<{ id: string; createdAt: string }>;
  recoveryCodesRemaining: number;
};

export function MfaPanel() {
  const [status, setStatus] = useState<Status | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [totp, setTotp] = useState<{ secret: string; uri: string } | null>(null);
  const [token, setToken] = useState("");
  const [codes, setCodes] = useState<string[] | null>(null);

  const load = useCallback(async () => {
    try {
      setStatus((await call("/api/v1/auth/mfa/status")) as unknown as Status);
    } catch (err) {
      setError(err instanceof Error ? err.message : "failed to load");
    }
  }, []);

  useEffect(() => {
    void call("/api/v1/auth/mfa/status")
      .then((d) => setStatus(d as unknown as Status))
      .catch((err) => setError(err instanceof Error ? err.message : "failed to load"));
  }, []);

  async function run(key: string, fn: () => Promise<void>) {
    setBusy(key);
    setError(null);
    try {
      await fn();
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "failed");
    } finally {
      setBusy(null);
    }
  }

  const startTotp = () =>
    run("totp-start", async () => {
      const d = await call("/api/v1/auth/mfa/totp/enroll", { method: "POST", body: JSON.stringify({ action: "start" }) });
      setTotp({ secret: String(d.secret), uri: String(d.uri) });
      setCodes(null);
    });

  const confirmTotp = (e: React.FormEvent) => {
    e.preventDefault();
    void run("totp-confirm", async () => {
      const d = await call("/api/v1/auth/mfa/totp/enroll", {
        method: "POST",
        body: JSON.stringify({ action: "confirm", token: token.trim() }),
      });
      setCodes(d.recoveryCodes as string[]);
      setTotp(null);
      setToken("");
    });
  };

  const addPasskey = () =>
    run("passkey-add", async () => {
      const options = await call("/api/v1/auth/mfa/webauthn/register/options", { method: "POST", body: "{}" });
      const attestation = await createPasskey(options);
      const d = await call("/api/v1/auth/mfa/webauthn/register/verify", { method: "POST", body: JSON.stringify(attestation) });
      setCodes(d.recoveryCodes as string[]);
    });

  const removePasskey = (id: string) => {
    if (!window.confirm("Remove this passkey?")) return;
    void run(`passkey-del:${id}`, async () => {
      await call(`/api/v1/auth/mfa/webauthn/${id}`, { method: "DELETE" });
    });
  };

  const regenerate = () => {
    if (!window.confirm("Replace all recovery codes? The old ones stop working.")) return;
    void run("recovery", async () => {
      const d = await call("/api/v1/auth/mfa/recovery", { method: "POST", body: "{}" });
      setCodes(d.recoveryCodes as string[]);
    });
  };

  return (
    <section id="mfa" className="space-y-4 border border-border bg-surface p-4">
      <div>
        <h2 className="text-sm font-semibold uppercase tracking-wide">Your sign-in security</h2>
        <p className="mt-1 text-xs text-muted">
          Admins must pass a second step at sign-in: an authenticator code, a passkey, or a
          single-use recovery code. Adding or replacing a factor issues a fresh set of recovery codes.
        </p>
      </div>
      {error ? <p className="text-sm text-danger">{error}</p> : null}

      {codes ? (
        <div className="space-y-2 border border-signal p-4">
          <p className="text-sm font-semibold">Recovery codes</p>
          <p className="text-xs text-danger">Shown once. Store them somewhere safe; each works one time.</p>
          <code className="block whitespace-pre-wrap border border-border bg-background px-3 py-2 font-mono text-xs">
            {codes.join("\n")}
          </code>
          <button
            type="button"
            onClick={() => setCodes(null)}
            className="font-mono text-xs uppercase text-muted hover:text-foreground"
          >
            Done
          </button>
        </div>
      ) : null}

      <div className="space-y-2">
        <h3 className="text-sm font-semibold">Authenticator app (TOTP)</h3>
        <p className="font-mono text-xs text-muted">{status?.totp ? "Enrolled" : "Not enrolled"}</p>
        {totp ? (
          <form onSubmit={confirmTotp} className="space-y-2 border border-border p-3">
            <p className="text-xs text-muted">
              Add this key to your authenticator app, then enter the 6-digit code it shows.
            </p>
            <code className="block break-all border border-border bg-background px-3 py-2 font-mono text-xs">{totp.secret}</code>
            <a href={totp.uri} className="block break-all font-mono text-xs text-signal hover:underline">
              Open in authenticator
            </a>
            <div className="flex gap-2">
              <input
                value={token}
                onChange={(e) => setToken(e.target.value)}
                placeholder="000000"
                inputMode="numeric"
                autoComplete="one-time-code"
                required
                className="w-32 border border-border bg-background px-3 py-2 font-mono text-sm"
              />
              <button
                type="submit"
                disabled={busy !== null}
                className="border border-signal bg-signal px-4 py-2 font-mono text-xs uppercase text-white disabled:opacity-50"
              >
                Confirm
              </button>
            </div>
          </form>
        ) : (
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => void startTotp()}
            className="border border-signal px-3 py-1.5 font-mono text-xs uppercase text-signal hover:bg-signal hover:text-white disabled:opacity-50"
          >
            {status?.totp ? "Replace authenticator" : "Set up authenticator"}
          </button>
        )}
      </div>

      <div className="space-y-2 border-t border-border pt-4">
        <h3 className="text-sm font-semibold">Passkeys</h3>
        {status?.passkeys.length ? (
          <ul className="space-y-1">
            {status.passkeys.map((p, i) => (
              <li key={p.id} className="flex items-center justify-between font-mono text-xs">
                <span>
                  Passkey {i + 1} · added {p.createdAt.slice(0, 10)}
                </span>
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => removePasskey(p.id)}
                  className="uppercase text-danger hover:underline disabled:opacity-50"
                >
                  Remove
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="font-mono text-xs text-muted">None registered</p>
        )}
        {passkeysSupported() ? (
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => void addPasskey()}
            className="border border-signal px-3 py-1.5 font-mono text-xs uppercase text-signal hover:bg-signal hover:text-white disabled:opacity-50"
          >
            Add a passkey
          </button>
        ) : (
          <p className="text-xs text-muted">This browser does not support passkeys (they also need HTTPS).</p>
        )}
      </div>

      <div className="space-y-2 border-t border-border pt-4">
        <h3 className="text-sm font-semibold">Recovery codes</h3>
        <p className="font-mono text-xs text-muted">
          {status?.mfaEnrolled ? `${status.recoveryCodesRemaining} unused` : "Enrol a factor first"}
        </p>
        {status?.mfaEnrolled ? (
          <button
            type="button"
            disabled={busy !== null}
            onClick={regenerate}
            className="border border-border px-3 py-1.5 font-mono text-xs uppercase hover:border-signal disabled:opacity-50"
          >
            Regenerate codes
          </button>
        ) : null}
      </div>
    </section>
  );
}
