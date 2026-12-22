"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { SCOPE_GROUPS } from "@/lib/mcp/scopes";
import { ScrollTable } from "@/components/scroll-table";

const ALL_SCOPES = Object.keys(SCOPE_GROUPS) as Array<keyof typeof SCOPE_GROUPS>;

export type McpTokenView = {
  id: string;
  name: string;
  hint: string;
  scopes: string;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
};

async function call(url: string, init: RequestInit): Promise<Record<string, unknown>> {
  const res = await fetch(url, {
    ...init,
    headers: { "content-type": "application/json", ...(init.headers ?? {}) },
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    throw new Error(typeof data.error === "string" ? data.error : `request failed (${res.status})`);
  }
  return data;
}

function fmt(iso: string | null): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleString();
}

export function McpTokensPanel({
  tokens,
  envTokenActive,
  canWrite,
}: {
  tokens: McpTokenView[];
  envTokenActive: boolean;
  canWrite: boolean;
}) {
  const router = useRouter();
  const [showForm, setShowForm] = useState(false);
  const [name, setName] = useState("");
  const [selectedScopes, setSelectedScopes] = useState<string[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [minted, setMinted] = useState<{ token: string; name: string } | null>(null);
  const [copied, setCopied] = useState(false);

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

  const toggleScope = (scope: string) => {
    setSelectedScopes((prev) =>
      prev.includes(scope) ? prev.filter((s) => s !== scope) : [...prev, scope],
    );
  };

  const create = (e: React.FormEvent) => {
    e.preventDefault();
    if (selectedScopes.length === 0) {
      setError("Select at least one scope");
      return;
    }
    void run("create", async () => {
      const data = await call("/api/v1/mcp/tokens", {
        method: "POST",
        body: JSON.stringify({ name: name.trim(), scopes: selectedScopes }),
      });
      setMinted({ token: String(data.token), name: String(data.name) });
      setShowForm(false);
      setName("");
      setSelectedScopes([]);
    });
  };

  const revoke = (t: McpTokenView) => {
    if (!window.confirm(`Revoke MCP token "${t.name}"? Any client using it will get 401.`)) return;
    void run(`revoke:${t.id}`, async () => {
      await call(`/api/v1/mcp/tokens/${t.id}`, { method: "DELETE" });
    });
  };

  return (
    <section className="space-y-4">
      <div className="flex items-center justify-between">
        <h2 className="text-lg font-semibold">MCP tokens</h2>
        {canWrite && !showForm && !minted && (
          <button
            type="button"
            onClick={() => {
              setShowForm(true);
              setError(null);
            }}
            className="border border-border px-3 py-1.5 text-sm uppercase tracking-wider hover:border-signal"
          >
            Create token
          </button>
        )}
      </div>

      <p className="text-sm text-muted">
        Per-client named tokens for the <code>/mcp</code> endpoint. Each token has its own
        scope list and can be revoked individually.
      </p>

      {/* Copy-once panel shown after a token is minted */}
      {minted && (
        <div className="space-y-2 border border-signal p-4">
          <p className="text-sm font-medium">
            Token <span className="font-mono">{minted.name}</span> created — copy it now. It will
            not be shown again.
          </p>
          <div className="flex items-start gap-2">
            <code className="flex-1 break-all border border-border bg-background px-3 py-2 font-mono text-xs">
              {minted.token}
            </code>
            <button
              type="button"
              onClick={() => {
                void navigator.clipboard?.writeText(minted.token).then(() => {
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1500);
                });
              }}
              className="shrink-0 border border-border px-2 py-2 font-mono text-xs uppercase hover:border-signal"
            >
              {copied ? "Copied" : "Copy"}
            </button>
          </div>
          <button
            type="button"
            onClick={() => setMinted(null)}
            className="text-xs text-muted underline hover:text-foreground"
          >
            I have saved the token
          </button>
        </div>
      )}

      {/* Create-token form */}
      {showForm && (
        <form onSubmit={create} className="space-y-3 border border-border p-4">
          <div className="space-y-1">
            <label className="text-xs uppercase tracking-wider text-muted">Token name</label>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. home-assistant-yellow"
              required
              maxLength={80}
              className="w-full border border-border bg-background px-3 py-1.5 text-sm focus:border-signal focus:outline-none"
            />
          </div>
          <div className="space-y-1">
            <p className="text-xs uppercase tracking-wider text-muted">Scopes (select at least one)</p>
            <div className="flex flex-wrap gap-3">
              {ALL_SCOPES.map((scope) => (
                <label key={scope} className="flex items-center gap-1.5 text-sm">
                  <input
                    type="checkbox"
                    checked={selectedScopes.includes(scope)}
                    onChange={() => toggleScope(scope)}
                    className="accent-signal"
                  />
                  {scope}
                </label>
              ))}
            </div>
          </div>
          {error && <p className="text-xs text-red-500">{error}</p>}
          <div className="flex gap-2">
            <button
              type="submit"
              disabled={busy === "create"}
              className="border border-border px-3 py-1.5 text-sm uppercase tracking-wider hover:border-signal disabled:opacity-50"
            >
              {busy === "create" ? "Creating…" : "Create"}
            </button>
            <button
              type="button"
              onClick={() => {
                setShowForm(false);
                setError(null);
                setSelectedScopes([]);
              }}
              className="border border-border px-3 py-1.5 text-sm uppercase tracking-wider hover:border-signal"
            >
              Cancel
            </button>
          </div>
        </form>
      )}

      {error && !showForm && <p className="text-xs text-red-500">{error}</p>}

      {/* Token table */}
      <ScrollTable stickyFirstColumn>
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-border text-left text-xs uppercase tracking-wider text-muted">
              <th className="pb-2 pr-4">Name</th>
              <th className="pb-2 pr-4">Scopes</th>
              <th className="pb-2 pr-4">Hint</th>
              <th className="pb-2 pr-4">Created</th>
              <th className="pb-2 pr-4">Last used</th>
              <th className="pb-2 pr-4">Status</th>
              {canWrite && <th className="pb-2" />}
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {/* Read-only env-token row */}
            {envTokenActive && (
              <tr className="text-muted">
                <td className="py-2 pr-4 font-mono text-xs">from environment</td>
                <td className="py-2 pr-4 font-mono text-xs">
                  {process.env.HEIMDALL_MCP_TOKEN_SCOPES ?? "all"}
                </td>
                <td className="py-2 pr-4 font-mono text-xs">—</td>
                <td className="py-2 pr-4 text-xs">—</td>
                <td className="py-2 pr-4 text-xs">—</td>
                <td className="py-2 pr-4 text-xs">active (env)</td>
                {canWrite && <td />}
              </tr>
            )}
            {tokens.length === 0 && !envTokenActive && (
              <tr>
                <td colSpan={canWrite ? 7 : 6} className="py-4 text-center text-xs text-muted">
                  No tokens yet.
                </td>
              </tr>
            )}
            {tokens.map((t) => {
              const isRevoked = Boolean(t.revokedAt);
              return (
                <tr key={t.id} className={isRevoked ? "opacity-50" : ""}>
                  <td className="py-2 pr-4 font-mono text-xs">{t.name}</td>
                  <td className="py-2 pr-4 font-mono text-xs">{t.scopes}</td>
                  <td className="py-2 pr-4 font-mono text-xs">{t.hint}</td>
                  <td className="py-2 pr-4 text-xs">{fmt(t.createdAt)}</td>
                  <td className="py-2 pr-4 text-xs">{fmt(t.lastUsedAt)}</td>
                  <td className="py-2 pr-4 text-xs">{isRevoked ? "revoked" : "active"}</td>
                  {canWrite && (
                    <td className="py-2 text-right">
                      {!isRevoked && (
                        <button
                          type="button"
                          disabled={busy === `revoke:${t.id}`}
                          onClick={() => revoke(t)}
                          className="text-xs uppercase tracking-wider text-muted underline hover:text-red-500 disabled:opacity-50"
                        >
                          {busy === `revoke:${t.id}` ? "Revoking…" : "Revoke"}
                        </button>
                      )}
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </ScrollTable>
    </section>
  );
}
