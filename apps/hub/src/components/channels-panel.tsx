"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { call } from "./settings-api";
import { ScrollTable } from "@/components/scroll-table";

export type ChannelView = {
  id: string;
  kind: string;
  enabled: boolean;
  summary: string;
};

type Field = {
  key: string;
  label: string;
  secret?: boolean;
  optional?: boolean;
  type?: "number" | "bool";
  /** Fixed choices, shown as a select. */
  options?: { value: string; label: string }[];
  hint?: string;
};

/** Fields each channel kind accepts; mirrors lib/alerts/channel-config.ts. */
export const CHANNEL_FIELDS: Record<string, Field[]> = {
  slack: [{ key: "url", label: "Webhook URL", secret: true }],
  discord: [{ key: "url", label: "Webhook URL", secret: true }],
  ntfy: [
    { key: "topic", label: "Topic" },
    { key: "serverUrl", label: "Server URL (default ntfy.sh)", optional: true },
    { key: "token", label: "Access token", secret: true, optional: true },
  ],
  webhook: [
    { key: "url", label: "URL", secret: true },
    { key: "secret", label: "Signing secret", secret: true, optional: true },
    {
      key: "reviewers",
      label: "AI alert review",
      optional: true,
      hint: "Only for an alert-triage receiver. The backup runs when the primary fails. Grok is skipped until it is set up there.",
      options: [
        { value: "default", label: "Use the receiver's setting" },
        { value: "claude,grok", label: "Claude, Grok as backup" },
        { value: "grok,claude", label: "Grok, Claude as backup" },
        { value: "claude", label: "Claude only" },
        { value: "grok", label: "Grok only" },
      ],
    },
  ],
  pushover: [
    { key: "appToken", label: "App token", secret: true },
    { key: "userKey", label: "User key", secret: true },
  ],
  telegram: [
    { key: "botToken", label: "Bot token", secret: true },
    { key: "chatId", label: "Chat id" },
  ],
  pagerduty: [{ key: "routingKey", label: "Routing key", secret: true }],
  smtp: [
    { key: "host", label: "Host" },
    { key: "port", label: "Port", type: "number" },
    { key: "secure", label: "TLS", type: "bool", optional: true },
    { key: "user", label: "Username", optional: true },
    { key: "pass", label: "Password", secret: true, optional: true },
    { key: "from", label: "From" },
    { key: "to", label: "To" },
  ],
  sms: [
    { key: "accountSid", label: "Account SID" },
    { key: "authToken", label: "Auth token", secret: true },
    { key: "from", label: "From number" },
    { key: "to", label: "To number" },
  ],
};

export const CHANNEL_LABELS: Record<string, string> = {
  slack: "Slack",
  discord: "Discord",
  ntfy: "ntfy",
  webhook: "Webhook",
  pushover: "Pushover",
  telegram: "Telegram",
  pagerduty: "PagerDuty",
  smtp: "Email (SMTP)",
  sms: "SMS (Twilio-compatible)",
};

/** Build the PUT body config: blank fields are left out so stored secrets are kept on edit. */
export function buildConfig(kind: string, values: Record<string, string | boolean>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of CHANNEL_FIELDS[kind] ?? []) {
    const v = values[f.key];
    if (f.type === "bool") {
      if (typeof v === "boolean") out[f.key] = v;
    } else if (typeof v === "string" && v.trim() !== "") {
      out[f.key] = f.type === "number" ? Number(v) : v.trim();
    }
  }
  return out;
}

export function ChannelsPanel({
  channels,
  canManage,
  canTest,
}: {
  channels: ChannelView[];
  canManage: boolean;
  canTest: boolean;
}) {
  const router = useRouter();
  const [editing, setEditing] = useState<string | null>(null);
  const [values, setValues] = useState<Record<string, string | boolean>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const existing = new Set(channels.map((c) => c.kind));
  const addable = Object.keys(CHANNEL_FIELDS).filter((k) => !existing.has(k));

  async function run(key: string, fn: () => Promise<void>) {
    setBusy(key);
    setError(null);
    setNotice(null);
    try {
      await fn();
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "failed");
    } finally {
      setBusy(null);
    }
  }

  const save = (e: React.FormEvent) => {
    e.preventDefault();
    if (!editing) return;
    void run("save", async () => {
      await call(`/api/v1/org/channels/${editing}`, {
        method: "PUT",
        body: JSON.stringify({ config: buildConfig(editing, values) }),
      });
      setNotice(`${CHANNEL_LABELS[editing] ?? editing} saved.`);
      setEditing(null);
      setValues({});
    });
  };

  const toggle = (c: ChannelView) =>
    run(`toggle:${c.kind}`, async () => {
      await call(`/api/v1/org/channels/${c.kind}`, { method: "PUT", body: JSON.stringify({ enabled: !c.enabled }) });
    });

  const remove = (c: ChannelView) => {
    if (!window.confirm(`Delete the ${CHANNEL_LABELS[c.kind] ?? c.kind} channel? Alerts stop going there.`)) return;
    void run(`delete:${c.kind}`, async () => {
      await call(`/api/v1/org/channels/${c.kind}`, { method: "DELETE" });
    });
  };

  const test = (c: ChannelView) =>
    run(`test:${c.kind}`, async () => {
      const data = await call("/api/v1/alerts/test", {
        method: "POST",
        body: JSON.stringify({ channel: c.kind, dryRun: false }),
      });
      const results = (data.results as Array<{ ok: boolean; channel: string; detail?: string }> | undefined) ?? [];
      if (data.fired === false) throw new Error("no alert rule matched the test sample");
      const r = results[0];
      if (!r) throw new Error("channel did not run (is it enabled?)");
      if (!r.ok) throw new Error(`test failed: ${r.detail ?? "unknown error"}`);
      setNotice(`Test alert sent to ${CHANNEL_LABELS[c.kind] ?? c.kind}. Check the destination.`);
    });

  const startEdit = (kind: string) => {
    setEditing(kind);
    setValues({});
    setError(null);
    setNotice(null);
  };

  return (
    <section id="channels" className="space-y-4 border border-border bg-surface p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold uppercase tracking-wide">Alert channels</h2>
          <p className="mt-1 text-xs text-muted">
            Where alerts are delivered. Secrets are stored encrypted and never shown again; leave a
            field blank when editing to keep its current value.
          </p>
        </div>
        {canManage && addable.length > 0 ? (
          <select
            aria-label="Add a channel"
            value=""
            onChange={(e) => e.target.value && startEdit(e.target.value)}
            className="border border-signal bg-background px-3 py-2 font-mono text-base sm:text-xs uppercase text-signal"
          >
            <option value="">+ Add a channel</option>
            {addable.map((k) => (
              <option key={k} value={k}>
                {CHANNEL_LABELS[k] ?? k}
              </option>
            ))}
          </select>
        ) : null}
      </div>

      {error ? <p className="text-sm text-danger">{error}</p> : null}
      {notice ? <p className="text-sm text-ok">{notice}</p> : null}

      {editing ? (
        <form onSubmit={save} className="space-y-3 border border-border p-4">
          <p className="text-sm font-semibold">
            {existing.has(editing) ? "Edit" : "Add"} {CHANNEL_LABELS[editing] ?? editing}
          </p>
          <div className="flex flex-wrap gap-4">
            {(CHANNEL_FIELDS[editing] ?? []).map((f) =>
              f.type === "bool" ? (
                <label key={f.key} className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={values[f.key] === true}
                    onChange={(e) => setValues({ ...values, [f.key]: e.target.checked })}
                  />
                  {f.label}
                </label>
              ) : f.options ? (
                <label key={f.key} className="flex w-64 flex-col gap-1">
                  <span className="font-mono text-xs uppercase text-muted">{f.label}</span>
                  <select
                    value={String(values[f.key] ?? "")}
                    onChange={(e) => setValues({ ...values, [f.key]: e.target.value })}
                    className="w-full border border-border bg-background px-3 py-2 font-mono text-base sm:text-sm"
                  >
                    <option value="">{existing.has(editing) ? "unchanged" : "not set"}</option>
                    {f.options.map((o) => (
                      <option key={o.value} value={o.value}>
                        {o.label}
                      </option>
                    ))}
                  </select>
                  {f.hint ? <span className="text-xs text-muted">{f.hint}</span> : null}
                </label>
              ) : (
                <label key={f.key} className="flex flex-col gap-1">
                  <span className="font-mono text-xs uppercase text-muted">{f.label}</span>
                  <input
                    type={f.secret ? "password" : f.type === "number" ? "number" : "text"}
                    autoComplete="off"
                    required={!f.optional && !existing.has(editing)}
                    value={String(values[f.key] ?? "")}
                    placeholder={existing.has(editing) ? "unchanged" : ""}
                    onChange={(e) => setValues({ ...values, [f.key]: e.target.value })}
                    className="w-64 border border-border bg-background px-3 py-2 font-mono text-base sm:text-sm"
                  />
                </label>
              ),
            )}
          </div>
          <div className="flex gap-2">
            <button
              type="submit"
              disabled={busy === "save"}
              className="border border-signal bg-signal px-4 py-2 font-mono text-xs uppercase tracking-wide text-white disabled:opacity-50"
            >
              {busy === "save" ? "Saving…" : "Save channel"}
            </button>
            <button
              type="button"
              onClick={() => setEditing(null)}
              className="border border-border px-4 py-2 font-mono text-xs uppercase hover:border-signal"
            >
              Cancel
            </button>
          </div>
        </form>
      ) : null}

      {channels.length === 0 ? (
        <p className="text-xs text-muted">No channels yet. Add one to receive alerts.</p>
      ) : (
        <ScrollTable stickyFirstColumn>
        <table className="w-full text-left text-sm">
          <thead className="border-b border-border font-mono text-xs uppercase text-muted">
            <tr>
              <th className="py-2 pr-3 font-medium">Channel</th>
              <th className="py-2 pr-3 font-medium">Destination</th>
              <th className="py-2 pr-3 font-medium">Status</th>
              <th className="py-2 font-medium" />
            </tr>
          </thead>
          <tbody>
            {channels.map((c) => (
              <tr key={c.id} className="border-b border-border last:border-0">
                <td className="py-2 pr-3 text-sm">{CHANNEL_LABELS[c.kind] ?? c.kind}</td>
                <td className="py-2 pr-3 font-mono text-xs text-muted">{c.summary}</td>
                <td className={`py-2 pr-3 font-mono text-xs ${c.enabled ? "text-ok" : "text-muted"}`}>
                  {c.enabled ? "enabled" : "disabled"}
                </td>
                <td className="py-2 text-right whitespace-nowrap">
                  {canTest && c.enabled ? (
                    <button
                      type="button"
                      disabled={busy !== null}
                      onClick={() => void test(c)}
                      className="mr-2 font-mono text-xs uppercase text-signal hover:underline disabled:opacity-50"
                    >
                      {busy === `test:${c.kind}` ? "Sending…" : "Test alert"}
                    </button>
                  ) : null}
                  {canManage && CHANNEL_FIELDS[c.kind] ? (
                    <>
                      <button
                        type="button"
                        disabled={busy !== null}
                        onClick={() => startEdit(c.kind)}
                        className="mr-2 font-mono text-xs uppercase text-signal hover:underline disabled:opacity-50"
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        disabled={busy !== null}
                        onClick={() => void toggle(c)}
                        className="mr-2 font-mono text-xs uppercase hover:underline disabled:opacity-50"
                      >
                        {c.enabled ? "Disable" : "Enable"}
                      </button>
                      <button
                        type="button"
                        disabled={busy !== null}
                        onClick={() => remove(c)}
                        className="font-mono text-xs uppercase text-danger hover:underline disabled:opacity-50"
                      >
                        Delete
                      </button>
                    </>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        </ScrollTable>
      )}
    </section>
  );
}
