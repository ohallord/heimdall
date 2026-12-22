"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { call } from "./settings-api";
import { ScrollTable } from "@/components/scroll-table";

export type UserView = {
  id: string;
  email: string;
  name: string;
  role: "admin" | "operator" | "viewer";
  mfaEnrolled: boolean;
  disabled: boolean;
};

const ROLES = ["admin", "operator", "viewer"] as const;

export function UsersPanel({ users, currentUserId }: { users: UserView[]; currentUserId: string }) {
  const router = useRouter();
  const [showForm, setShowForm] = useState(false);
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [role, setRole] = useState<(typeof ROLES)[number]>("viewer");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [invited, setInvited] = useState<{ email: string; password: string } | null>(null);

  async function run(key: string, fn: () => Promise<void>) {
    setBusy(key);
    setError(null);
    try {
      await fn();
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "failed");
    } finally {
      setBusy(null);
    }
  }

  const invite = (e: React.FormEvent) => {
    e.preventDefault();
    void run("invite", async () => {
      const data = await call("/api/v1/org/users", {
        method: "POST",
        body: JSON.stringify({ email: email.trim(), name: name.trim(), role }),
      });
      setInvited({ email: email.trim(), password: String(data.temporaryPassword) });
      setShowForm(false);
      setEmail("");
      setName("");
    });
  };

  const patch = (u: UserView, body: Record<string, unknown>, key: string) =>
    run(`${key}:${u.id}`, async () => {
      await call(`/api/v1/org/users/${u.id}`, { method: "PATCH", body: JSON.stringify(body) });
    });

  return (
    <section id="users" className="space-y-4 border border-border bg-surface p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold uppercase tracking-wide">Users</h2>
          <p className="mt-1 text-xs text-muted">
            Admins manage who can sign in. Role and disable changes sign the user out at once; the
            organization always keeps at least one enabled admin.
          </p>
        </div>
        <button
          type="button"
          onClick={() => {
            setShowForm((v) => !v);
            setInvited(null);
          }}
          className="border border-signal px-4 py-2 font-mono text-xs uppercase tracking-wide text-signal hover:bg-signal hover:text-white"
        >
          {showForm ? "Cancel" : "+ Invite a user"}
        </button>
      </div>

      {error ? <p className="text-sm text-danger">{error}</p> : null}

      {showForm ? (
        <form onSubmit={invite} className="flex flex-wrap items-end gap-4 border border-border p-4">
          <label className="flex flex-col gap-1">
            <span className="font-mono text-xs uppercase text-muted">Email</span>
            <input
              type="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className="w-64 border border-border bg-background px-3 py-2 text-base sm:text-sm"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="font-mono text-xs uppercase text-muted">Name</span>
            <input
              required
              maxLength={80}
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="w-48 border border-border bg-background px-3 py-2 text-base sm:text-sm"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="font-mono text-xs uppercase text-muted">Role</span>
            <select
              value={role}
              onChange={(e) => setRole(e.target.value as (typeof ROLES)[number])}
              className="border border-border bg-background px-3 py-2 text-base sm:text-sm"
            >
              {ROLES.map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </select>
          </label>
          <button
            type="submit"
            disabled={busy === "invite"}
            className="border border-signal bg-signal px-4 py-2 font-mono text-xs uppercase tracking-wide text-white disabled:opacity-50"
          >
            {busy === "invite" ? "Creating…" : "Create user"}
          </button>
        </form>
      ) : null}

      {invited ? (
        <div className="space-y-2 border border-signal p-4">
          <p className="text-sm font-semibold">Created {invited.email}</p>
          <p className="text-xs text-danger">
            Shown once. Give this one-time password to the user over a private channel; Heimdall
            stores only a hash.
          </p>
          <code className="block break-all border border-border bg-background px-3 py-2 font-mono text-xs">
            {invited.password}
          </code>
          <button
            type="button"
            onClick={() => setInvited(null)}
            className="font-mono text-xs uppercase text-muted hover:text-foreground"
          >
            Done
          </button>
        </div>
      ) : null}

      <ScrollTable stickyFirstColumn>
      <table className="w-full text-left text-sm">
        <thead className="border-b border-border font-mono text-xs uppercase text-muted">
          <tr>
            <th className="py-2 pr-3 font-medium">User</th>
            <th className="py-2 pr-3 font-medium">Role</th>
            <th className="py-2 pr-3 font-medium">MFA</th>
            <th className="py-2 pr-3 font-medium">Status</th>
            <th className="py-2 font-medium" />
          </tr>
        </thead>
        <tbody>
          {users.map((u) => (
            <tr key={u.id} className="border-b border-border last:border-0">
              <td className="py-2 pr-3">
                <div className="text-sm">{u.name}</div>
                <div className="font-mono text-xs text-muted">{u.email}</div>
              </td>
              <td className="py-2 pr-3">
                <select
                  value={u.role}
                  disabled={busy !== null}
                  aria-label={`Role for ${u.email}`}
                  onChange={(e) => void patch(u, { role: e.target.value }, "role")}
                  className="border border-border bg-background px-2 py-1 font-mono text-base sm:text-xs"
                >
                  {ROLES.map((r) => (
                    <option key={r} value={r}>
                      {r}
                    </option>
                  ))}
                </select>
              </td>
              <td className="py-2 pr-3 font-mono text-xs text-muted">{u.mfaEnrolled ? "on" : "off"}</td>
              <td className={`py-2 pr-3 font-mono text-xs ${u.disabled ? "text-muted" : "text-ok"}`}>
                {u.disabled ? "disabled" : "active"}
              </td>
              <td className="py-2 text-right whitespace-nowrap">
                {u.id === currentUserId ? (
                  <span className="font-mono text-xs text-muted">you</span>
                ) : (
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() => {
                      if (!u.disabled && !window.confirm(`Disable ${u.email}? They are signed out immediately.`)) return;
                      void patch(u, { disabled: !u.disabled }, "disable");
                    }}
                    className={`font-mono text-xs uppercase hover:underline disabled:opacity-50 ${
                      u.disabled ? "text-signal" : "text-danger"
                    }`}
                  >
                    {u.disabled ? "Enable" : "Disable"}
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      </ScrollTable>
    </section>
  );
}
