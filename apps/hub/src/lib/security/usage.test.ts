import { describe, expect, it } from "vitest";
import { findingUsage, parseHostRuntime, type HostRuntime } from "./usage";

const runtime: HostRuntime = {
  kernelRelease: "7.0.0-56-generic",
  processes: ["/usr/local/bin/k3s", "k3s-server", "gitlab-runner", "a-very-long-bin"],
};

function kernel(packageName: string, packageVersion = "7.0.0-48.48") {
  return { packageName, packageVersion, resource: "host (ubuntu 26.04)" };
}

function binary(resource: string) {
  return { packageName: "stdlib", packageVersion: "v1.0.0", resource };
}

describe("findingUsage", () => {
  it("labels kernel packages by the booted release", () => {
    const label = (f: ReturnType<typeof kernel>) => findingUsage(f, "ubuntu", runtime);
    expect(label(kernel("linux-perf", "7.0.0-56.56"))).toBe("running");
    expect(label(kernel("linux-perf", "7.0.0-48.48"))).toBe("not_in_use");
    expect(label(kernel("linux-modules-7.0.0-56-generic"))).toBe("running");
    expect(label(kernel("linux-headers-7.0.0-56"))).toBe("running");
    expect(label(kernel("linux-image-unsigned-7.0.0-56-generic"))).toBe("running");
    expect(label(kernel("linux-modules-7.0.0-48-generic"))).toBe("not_in_use");
    expect(label(kernel("linux-modules-extra-7.0.0-48-generic"))).toBe("not_in_use");
    expect(label(kernel("linux-image-7.0.0-56-lowlatency"))).toBe("not_in_use");
  });

  it("leaves packages it cannot place unchecked", () => {
    expect(findingUsage(kernel("linux-libc-dev"), "ubuntu", runtime)).toBe("not_checked");
    expect(findingUsage(kernel("openssl"), "ubuntu", runtime)).toBe("not_checked");
    expect(findingUsage(kernel("linux-modules-7.0.0-48-generic"), "python-pkg", runtime)).toBe(
      "not_checked",
    );
    // A Debian version does not carry the kernel's ABI release.
    const debian = { kernelRelease: "6.1.0-18-amd64" };
    expect(findingUsage(kernel("linux-perf", "6.1.76-1"), "debian", debian)).toBe("not_checked");
    expect(findingUsage(kernel("linux-headers-6.1.0-18-common"), "debian", debian)).toBe("running");
  });

  it("labels Go binaries by whether a process is live", () => {
    const label = (resource: string) => findingUsage(binary(resource), "gobinary", runtime);
    expect(label("usr/local/bin/k3s")).toBe("running");
    expect(label("usr/bin/gitlab-runner")).toBe("running");
    expect(label("usr/bin/a-very-long-binary-name")).toBe("running");
    expect(label("usr/local/bin/sops")).toBe("on_demand");
    expect(label("usr/local/bin/gitlab")).toBe("on_demand");
  });

  it("knows k3s by the title of its server", () => {
    const only = { processes: ["k3s-server"] };
    expect(findingUsage(binary("usr/local/bin/k3s"), "gobinary", only)).toBe("running");
  });

  it("does not guess without runtime facts", () => {
    expect(findingUsage(binary("usr/local/bin/sops"), "gobinary", undefined)).toBe("not_checked");
    expect(findingUsage(kernel("linux-perf"), "ubuntu", undefined)).toBe("not_checked");
    const kernelOnly = { kernelRelease: "7.0.0-56-generic" };
    expect(findingUsage(binary("usr/local/bin/sops"), "gobinary", kernelOnly)).toBe("not_checked");
  });
});

describe("parseHostRuntime", () => {
  it("keeps well-formed facts and drops the rest", () => {
    expect(parseHostRuntime(undefined)).toBeUndefined();
    expect(parseHostRuntime("x")).toBeUndefined();
    expect(parseHostRuntime({ kernelRelease: 7, processes: "k3s" })).toEqual({});
    expect(
      parseHostRuntime({ kernelRelease: "r".repeat(200), processes: ["a", 1, "", "p".repeat(600)] }),
    ).toEqual({ processes: ["a"] });
  });

  it("treats an oversized process list as unknown", () => {
    expect(parseHostRuntime({ processes: Array(4001).fill("a") })).toEqual({});
  });
});
