/** Server start hooks: retention purge (Phase 25), the rollup job (Phase 26B), the insecure bootstrap token warning (Phase 32), the security sync schedule, the agent offline check and the uptime check scheduler. */
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;

  // Phase 32: shout once if the hub accepts the dev default (or a short) bootstrap token.
  setTimeout(() => {
    import("@/lib/agents/bootstrap")
      .then(({ bootstrapStatus }) => bootstrapStatus())
      .then((s) => {
        if (s.weak) {
          console.warn(
            "[heimdall] SECURITY: the bootstrap token is the well-known dev default or shorter than 24 chars; " +
              "anyone can register agents. Rotate or disable it in Settings → Agents.",
          );
        }
      })
      .catch(() => {});
  }, 5_000).unref?.();

  // Scheduled GitHub/GitLab remote security sync (per-org cron, Dashboard → Settings).
  if (process.env.HEIMDALL_DISABLE_SECURITY_SYNC_JOB !== "1") {
    import("@/lib/security/schedule")
      .then(({ startSecuritySyncScheduler }) => startSecuritySyncScheduler())
      .catch((err) => console.error("[security-sync] scheduler failed to start", err));
  }

  // Durable notification outbox: retries failed sends and delivers what a restart left queued (Phase 33).
  if (process.env.HEIMDALL_DISABLE_OUTBOX_JOB !== "1") {
    import("@/lib/alerts/outbox")
      .then(({ startOutboxDispatcher }) => startOutboxDispatcher())
      .catch((err) => console.error("[outbox] dispatcher failed to start", err));
  }

  // "Agent offline" rule: a silent agent sends no samples, so it needs a timer.
  if (process.env.HEIMDALL_DISABLE_AGENT_OFFLINE_JOB !== "1") {
    import("@/lib/alerts/agent-offline")
      .then(({ startAgentOfflineScheduler }) => startAgentOfflineScheduler())
      .catch((err) => console.error("[agent-offline] scheduler failed to start", err));
  }

  // Synthetic uptime checks (http/tcp/tls), Dashboard → Uptime.
  if (process.env.HEIMDALL_DISABLE_UPTIME_JOB !== "1") {
    import("@/lib/uptime/monitor")
      .then(({ startUptimeScheduler }) => startUptimeScheduler())
      .catch((err) => console.error("[uptime] scheduler failed to start", err));
  }

  // Hourly/daily rollups (Phase 26B): bounded chunks, so a backlog converges over several runs.
  // purgeAllOrgs also rolls up first, so raw rows are never purged before they are rolled up.
  if (process.env.HEIMDALL_DISABLE_ROLLUP_JOB !== "1") {
    const rollup = () =>
      import("@/lib/rollups")
        .then(({ runAllRollups }) => runAllRollups())
        .catch((err) => console.error("rollup job failed", err));
    setInterval(rollup, 60 * 60 * 1000).unref?.();
    setTimeout(rollup, 45_000).unref?.();
  }

  // Predictive alarms: disk-fill forecast, hourly anomalies, HTTPS cert expiry (Phase 44).
  if (process.env.HEIMDALL_DISABLE_PREDICTIVE_JOB !== "1") {
    import("@/lib/alerts/predictive")
      .then(({ startPredictiveAlarmScheduler }) => startPredictiveAlarmScheduler())
      .catch((err) => console.error("[predictive] scheduler failed to start", err));
  }

  // Outbound dead man's switch heartbeat (Phase 47). Only started when HEIMDALL_HEARTBEAT_URL is set.
  // The URL is never logged; see apps/hub/src/lib/health/heartbeat.ts.
  if (process.env.HEIMDALL_HEARTBEAT_URL) {
    import("@/lib/health/heartbeat")
      .then(({ startHeartbeatScheduler }) => startHeartbeatScheduler())
      .catch((err) => console.error("[heartbeat] scheduler failed to start", err));
  }

  if (process.env.HEIMDALL_DISABLE_PURGE_JOB === "1") return;
  const { purgeAllOrgs } = await import("@/lib/metrics/retention");
  const run = () =>
    purgeAllOrgs().catch((err) => console.error("retention purge failed", err));
  setInterval(run, 6 * 60 * 60 * 1000).unref?.();
  setTimeout(run, 60_000).unref?.();
}
