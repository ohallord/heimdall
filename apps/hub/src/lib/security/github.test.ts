import { describe, expect, it } from "vitest";
import {
  parseGitHubDependabotAlerts,
  syncGitHubAccount,
} from "./github";

describe("parseGitHubDependabotAlerts – org-mode resource prefix", () => {
  it("prefixes resource with repository.full_name when present", () => {
    const alert = {
      state: "open",
      security_advisory: { ghsa_id: "GHSA-1234-5678-9abc", severity: "high", summary: "vuln" },
      security_vulnerability: {},
      dependency: { manifest_path: "Cargo.lock", package: { name: "serde" } },
      repository: { full_name: "myorg/myrepo" },
    };
    const findings = parseGitHubDependabotAlerts([alert], "myorg");
    expect(findings).toHaveLength(1);
    expect(findings[0]!.resource).toBe("myorg/myrepo/Cargo.lock");
  });

  it("falls back to orgFallback prefix when repository is absent (personal per-repo path)", () => {
    const alert = {
      state: "open",
      security_advisory: { ghsa_id: "GHSA-aaaa-bbbb-cccc", severity: "medium", summary: "vuln2" },
      security_vulnerability: {},
      dependency: { manifest_path: "package.json", package: { name: "lodash" } },
    };
    const findings = parseGitHubDependabotAlerts([alert], "myorg/myrepo");
    expect(findings).toHaveLength(1);
    // No repository.full_name → orgFallback is NOT used as prefix when manifest_path is present
    // (personal-mode caller adds the prefix itself)
    expect(findings[0]!.resource).toBe("package.json");
  });
});

describe("syncGitHubAccount – disabled-repos aggregated notice", () => {
  it("emits one aggregated notice for repos with Dependabot disabled (403 disabled)", async () => {
    const repos = ["acme/alpha", "acme/beta", "acme/gamma"];
    const fetchImpl = async (url: string): Promise<Response> => {
      const u = url as string;
      // Org-level endpoints return 404 to trigger personal-mode walk
      if (u.includes("/orgs/")) {
        return new Response("not found", { status: 404 });
      }
      if (u.includes("/user/repos") || u.includes("/users/")) {
        // list repos
        return new Response(
          JSON.stringify(repos.map((r) => ({ full_name: r, archived: false, owner: { login: r.split("/")[0] } }))),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("/dependabot/alerts")) {
        // All repos have Dependabot disabled
        return new Response(
          JSON.stringify({ message: "Dependabot alerts are disabled for this repository" }),
          { status: 403 },
        );
      }
      if (u.includes("/code-scanning")) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };
    const result = await syncGitHubAccount({
      token: "ghs_test",
      name: "acme",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result.findings).toHaveLength(0);
    // Should have one aggregated notice, not 3 separate errors
    expect(result.warnings).toHaveLength(0);
    expect(result.notices).toHaveLength(1);
    expect(result.notices[0]).toMatch(/Dependabot alerts disabled on 3 repos/i);
    expect(result.notices[0]).toContain("acme/alpha");
    expect(result.notices[0]).toContain("acme/beta");
    expect(result.notices[0]).toContain("acme/gamma");
  });

  it("caps the repo list at 20 and shows 'and N more'", async () => {
    const repos = Array.from({ length: 25 }, (_, i) => `acme/repo${i}`);
    const fetchImpl = async (url: string): Promise<Response> => {
      const u = url as string;
      if (u.includes("/orgs/")) {
        return new Response("not found", { status: 404 });
      }
      if (u.includes("/user/repos") || u.includes("/users/")) {
        return new Response(
          JSON.stringify(repos.map((r) => ({ full_name: r, archived: false, owner: { login: "acme" } }))),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("/dependabot/alerts")) {
        return new Response(
          JSON.stringify({ message: "Dependabot alerts are disabled for this repository" }),
          { status: 403 },
        );
      }
      if (u.includes("/code-scanning")) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };
    const result = await syncGitHubAccount({
      token: "ghs_test",
      name: "acme",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result.notices).toHaveLength(1);
    expect(result.notices[0]).toMatch(/and 5 more/i);
  });

  it("404 on dependabot stays silent (no notice)", async () => {
    const repos = ["acme/norepo"];
    const fetchImpl = async (url: string): Promise<Response> => {
      const u = url as string;
      if (u.includes("/orgs/")) {
        return new Response("not found", { status: 404 });
      }
      if (u.includes("/user/repos") || u.includes("/users/")) {
        return new Response(
          JSON.stringify(repos.map((r) => ({ full_name: r, archived: false, owner: { login: "acme" } }))),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("/dependabot/alerts")) {
        return new Response("not found", { status: 404 });
      }
      if (u.includes("/code-scanning")) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };
    const result = await syncGitHubAccount({
      token: "ghs_test",
      name: "acme",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result.warnings).toHaveLength(0);
    expect(result.notices).toHaveLength(0);
  });
});
