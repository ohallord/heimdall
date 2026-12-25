import { redirect } from "next/navigation";
import { ChannelsPanel } from "@/components/channels-panel";
import { MfaPanel } from "@/components/mfa-panel";
import { UsersPanel } from "@/components/users-panel";
import { AgentTokensPanel } from "@/components/agent-tokens-panel";
import { McpTokensPanel } from "@/components/mcp-tokens-panel";
import { OtelFilterForm } from "@/components/otel-filter-form";
import { OtelSpanSamplingForm } from "@/components/otel-span-sampling-form";
import { AlertSustainForm } from "@/components/alert-sustain-form";
import { EscalationForm } from "@/components/escalation-form";
import { MaintenancePanel } from "@/components/maintenance-panel";
import { getEscalationSetting } from "@/lib/alerts/escalation";
import { listMaintenanceWindows, maintenanceWindowView } from "@/lib/alerts/maintenance";
import { CustomRulesPanel } from "@/components/custom-rules-panel";
import { CUSTOM_METRICS, customRuleView } from "@/lib/alerts/custom-rules";
import { BootstrapWarning } from "@/components/bootstrap-warning";
import { describeChannel } from "@/lib/alerts/channel-config";
import { bootstrapStatus } from "@/lib/agents/bootstrap";
import { can } from "@/lib/rbac/permissions";
import { CriticalFindingsAlarmsForm } from "@/components/critical-findings-alarms-form";
import { HostThresholdForm } from "@/components/host-threshold-form";
import { IntegrationsForm } from "@/components/integrations-form";
import { MetricsRetentionForm } from "@/components/metrics-retention-form";
import { SecuritySyncSchedulePanel } from "@/components/security-sync-schedule-panel";
import { NotificationPrefsForm } from "@/components/notification-prefs-form";
import { getSession } from "@/lib/auth/session";
import {
  ensureBootstrapOrg,
  getOrCreateNotificationPrefs,
  isSetupComplete,
  listAgentTokens,
  listAlertChannels,
  listAlertRules,
  listUsersByOrg,
  listAgentsPersistent,
  listMcpTokens,
} from "@/lib/db/store";
import { ensureHostMetricRules } from "@/lib/metrics/ingest";
import {
  DEFAULT_RETENTION_DAYS,
  DEFAULT_TRACES_RETENTION_DAYS,
  getMetricsRetentionDays,
  getOtelMetricFilter,
  getOtelSpanSampling,
  getTracesRetentionDays,
} from "@/lib/metrics/retention";
import { DEFAULT_OTEL_SPAN_SAMPLING } from "@/lib/otel/sampling";
import { getDropTotals30d } from "@/lib/otel/ingest";
import { getSecuritySyncSchedule } from "@/lib/security/schedule";
import { getAlertSustainSeconds } from "@/lib/alerts/sustain-settings";
import { DEFAULT_FINDINGS_ALARM_MIN_SEVERITY, getMinSeverityForAlarms } from "@/lib/security/settings";

export const dynamic = "force-dynamic";

export default async function SettingsPage() {
  if (!(await isSetupComplete())) redirect("/setup");
  const session = await getSession();
  if (!session.isLoggedIn) redirect("/login");
  if (session.role === "admin" && !session.mfaVerified) redirect("/mfa/enroll");

  const prefs = await getOrCreateNotificationPrefs({
    userId: session.userId!,
    orgId: session.orgId!,
  });

  if (session.orgId) {
    await ensureHostMetricRules(session.orgId);
  }
  const allRules = session.orgId ? await listAlertRules(session.orgId) : [];
  const hostRules = allRules
    .filter(
      (r) =>
        (r.kind ?? "builtin") === "builtin" &&
        ["cpu_percent", "mem_percent", "disk_percent"].includes(r.metric),
    )
    .map((r) => ({
      id: r.id,
      name: r.name,
      metric: r.metric,
      warnThreshold: r.warn_threshold,
      alarmThreshold: r.alarm_threshold ?? r.threshold,
      sustainSeconds: r.sustain_seconds ?? null,
    }));

  const canEditThresholds = session.role === "admin" || session.role === "operator";
  const canWriteIntegrations = session.role === "admin";
  const retentionDays = session.orgId
    ? await getMetricsRetentionDays(session.orgId)
    : DEFAULT_RETENTION_DAYS;
  const tracesRetentionDays = session.orgId
    ? await getTracesRetentionDays(session.orgId)
    : DEFAULT_TRACES_RETENTION_DAYS;
  const canWriteAgents = Boolean(session.role && can(session.role, "agents:write"));
  const canWriteMcp = Boolean(session.role && can(session.role, "settings:write"));
  const tokenRows = session.orgId ? await listAgentTokens(session.orgId) : [];
  const mcpTokenRows = canWriteMcp && session.orgId ? await listMcpTokens(session.orgId) : [];
  const bootstrap = await bootstrapStatus();
  const canManageBootstrap =
    session.role === "admin" && (await ensureBootstrapOrg()).id === session.orgId;
  const findingsAlarmMinSeverity = session.orgId
    ? await getMinSeverityForAlarms(session.orgId)
    : DEFAULT_FINDINGS_ALARM_MIN_SEVERITY;
  const alertSustainSeconds = session.orgId
    ? await getAlertSustainSeconds(session.orgId)
    : 120;
  const otelFilterEnabled = session.orgId
    ? (await getOtelMetricFilter(session.orgId)).enabled
    : true;
  const otelSampling = session.orgId
    ? await getOtelSpanSampling(session.orgId)
    : DEFAULT_OTEL_SPAN_SAMPLING;
  const otelDrops = session.orgId ? await getDropTotals30d(session.orgId) : [];
  const securitySyncSchedule = session.orgId
    ? await getSecuritySyncSchedule(session.orgId)
    : null;
  const canManageUsers = Boolean(session.role && can(session.role, "users:invite"));
  const canManageChannels = Boolean(session.role && can(session.role, "settings:write"));
  const canTestChannels = Boolean(session.role && can(session.role, "alerts:write"));
  const userRows = canManageUsers && session.orgId ? await listUsersByOrg(session.orgId) : [];
  const channelRows = session.orgId ? await listAlertChannels(session.orgId) : [];
  const channelViews = channelRows.map((c) => {
    let cfg: Record<string, unknown> = {};
    try {
      cfg = JSON.parse(c.config_json) as Record<string, unknown>;
    } catch {
      // unreadable config shows an empty summary
    }
    return { id: c.id, kind: c.kind, enabled: c.enabled, summary: describeChannel(c.kind, cfg) };
  });
  const escalation = session.orgId
    ? await getEscalationSetting(session.orgId)
    : { channelId: null, delayMinutes: 15 };
  const maintenanceWindows = session.orgId
    ? (await listMaintenanceWindows(session.orgId)).map(maintenanceWindowView)
    : [];
  const maintenanceHosts = session.orgId
    ? [...new Set((await listAgentsPersistent(session.orgId)).map((a) => a.hostname))].sort()
    : [];
  const canEditSchedule = Boolean(session.role && can(session.role, "settings:write"));

  return (
    <main className="mx-auto flex w-full max-w-6xl flex-col gap-10 px-6 py-10">
      <header className="border-b border-border pb-6">
        <p className="font-mono text-xs uppercase tracking-[0.2em] text-signal">
          Settings
        </p>
        <h1 className="mt-2 text-3xl font-semibold tracking-tight">
          Notifications & thresholds
        </h1>
        <p className="mt-2 text-sm text-muted">
          Per-user channel preferences, quiet hours, host warn/alarm bands,
          metric history retention, critical findings → Alarms, the scheduled
          GitHub / GitLab security sync, and UniFi /
          OTEL / runtime integration tokens. Critical alerts still fire during
          quiet hours.
        </p>
      </header>

      <BootstrapWarning role={session.role} />

      <AgentTokensPanel
        canWrite={canWriteAgents}
        bootstrap={{ ...bootstrap, canManage: canManageBootstrap }}
        tokens={tokenRows.map((t) => ({
          id: t.id,
          name: t.name,
          hint: t.token_hint,
          createdAt: new Date(t.created_at).toISOString(),
          expiresAt: t.expires_at ? new Date(t.expires_at).toISOString() : null,
          maxUses: t.max_uses,
          useCount: t.use_count,
          revokedAt: t.revoked_at ? new Date(t.revoked_at).toISOString() : null,
        }))}
      />

      <McpTokensPanel
        canWrite={canWriteMcp}
        envTokenActive={Boolean(process.env.HEIMDALL_MCP_TOKEN)}
        tokens={mcpTokenRows.map((t) => ({
          id: t.id,
          name: t.name,
          hint: t.token_hint,
          scopes: t.scopes,
          createdAt: new Date(t.created_at).toISOString(),
          lastUsedAt: t.last_used_at ? new Date(t.last_used_at).toISOString() : null,
          revokedAt: t.revoked_at ? new Date(t.revoked_at).toISOString() : null,
        }))}
      />

      {canManageUsers ? (
        <UsersPanel
          currentUserId={session.userId!}
          users={userRows.map((u) => ({
            id: u.id,
            email: u.email,
            name: u.name,
            role: u.role,
            mfaEnrolled: u.mfa_enrolled,
            disabled: Boolean(u.disabled_at),
          }))}
        />
      ) : null}

      <ChannelsPanel channels={channelViews} canManage={canManageChannels} canTest={canTestChannels} />

      {session.role === "admin" ? <MfaPanel /> : null}

      {canEditThresholds ? (
        <HostThresholdForm initial={hostRules} />
      ) : (
        <p className="text-sm text-muted">
          Host threshold editing requires operator or admin role.
        </p>
      )}

      <MetricsRetentionForm
        initialDays={retentionDays}
        initialTracesDays={tracesRetentionDays}
        canEdit={Boolean(session.role && can(session.role, "settings:write"))}
      />

      <AlertSustainForm initialSeconds={alertSustainSeconds} canEdit={canEditThresholds} />

      <EscalationForm
        initialChannelId={escalation.channelId}
        initialDelayMinutes={escalation.delayMinutes}
        channels={channelViews.filter((c) => c.enabled).map((c) => ({ id: c.id, label: `${c.kind} ${c.summary}`.trim() }))}
        canEdit={canEditThresholds}
      />

      <MaintenancePanel
        initial={maintenanceWindows}
        hosts={maintenanceHosts}
        canWrite={Boolean(session.role && can(session.role, "alerts:write"))}
      />

      <CustomRulesPanel
        initial={allRules
          .filter((r) => r.kind === "custom_metric" || r.kind === "custom_log")
          .map((r) => {
            const v = customRuleView(r);
            return { ...v, kind: v.kind === "log" ? ("log" as const) : ("metric" as const) };
          })}
        metrics={CUSTOM_METRICS}
        channels={channelRows.map((c) => ({ id: c.id, kind: c.kind }))}
        canWrite={Boolean(session.role && can(session.role, "alerts:write"))}
      />

      <OtelFilterForm
        initialEnabled={otelFilterEnabled}
        drops={otelDrops}
        canEdit={canEditThresholds}
      />

      <OtelSpanSamplingForm
        initial={otelSampling}
        drops={otelDrops}
        canEdit={canEditThresholds}
      />

      <CriticalFindingsAlarmsForm
        initialMinSeverity={findingsAlarmMinSeverity}
        canEdit={canEditThresholds}
      />

      {securitySyncSchedule ? (
        <SecuritySyncSchedulePanel initial={securitySyncSchedule} canEdit={canEditSchedule} />
      ) : null}

      <IntegrationsForm canWrite={canWriteIntegrations} />

      <NotificationPrefsForm
        initial={{
          notifySmtp: prefs.notify_smtp,
          notifySlack: prefs.notify_slack,
          notifyDiscord: prefs.notify_discord,
          notifySms: prefs.notify_sms,
          smsPhone: prefs.sms_phone ?? "",
          quietHoursEnabled: prefs.quiet_hours_enabled,
          quietStart: prefs.quiet_start,
          quietEnd: prefs.quiet_end,
          timezone: prefs.timezone,
        }}
      />
    </main>
  );
}
