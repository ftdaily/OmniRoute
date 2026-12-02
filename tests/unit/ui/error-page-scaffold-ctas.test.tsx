// @vitest-environment jsdom
import React from "react";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import fs from "node:fs";
import path from "node:path";

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));

const { default: ErrorPageScaffold } = await import("@/shared/components/ErrorPageScaffold");

afterEach(() => cleanup());

// #18068: the two CTAs were hand-styled links (`px-6 py-3 rounded-lg bg-primary …`); they are
// kit buttons now, rendered as links through the client Button boundary.
describe("ErrorPageScaffold CTAs", () => {
  it("renders the primary and secondary actions as kit button links", () => {
    const { getByRole, getAllByRole, queryByRole } = render(
      <ErrorPageScaffold
        code="404"
        title="Not found"
        description="Gone"
        primaryAction={{ href: "/dashboard", label: "Dashboard" }}
        secondaryAction={{ href: "/status", label: "Status" }}
      />
    );
    expect(getByRole("main", { name: "Not found" })).toBeTruthy();
    expect(getAllByRole("link")).toHaveLength(2);
    expect(queryByRole("button")).toBeNull();
    const primary = getByRole("link", { name: "Dashboard" });
    const secondary = getByRole("link", { name: "Status" });
    expect(primary.getAttribute("href")).toBe("/dashboard");
    expect(secondary.getAttribute("href")).toBe("/status");
    expect(primary.className).toContain("ci-button--default");
    expect(primary.className).toContain("ci-button--size-lg");
    expect(secondary.className).toContain("ci-button--outline");
    expect(secondary.className).toContain("ci-button--size-lg");
    for (const link of [primary, secondary]) {
      expect(link.className).not.toMatch(/\b(bg-primary|px-6|py-3|rounded-lg)\b/);
    }
  });

  it("never calls kit buttonVariants() directly (server component renders Button asChild)", () => {
    // RSC error on /400../503: "Attempted to call buttonVariants() from the server
    // but buttonVariants is on the client" (#19388 scaffold called a "use client"
    // export from a server component). The scaffold now renders the kit <Button
    // asChild> boundary instead of calling buttonVariants() itself, so the source
    // must never reference buttonVariants directly.
    const sourcePath = path.resolve(
      import.meta.dirname,
      "../../../src/shared/components/ErrorPageScaffold.tsx"
    );
    const source = fs.readFileSync(sourcePath, "utf8");
    expect(source).not.toContain("buttonVariants");
  });

  it("falls back to the dashboard and status actions", () => {
    const { getByRole } = render(<ErrorPageScaffold code="500" title="Oops" description="x" />);
    expect(getByRole("link", { name: "goToDashboard" }).className).toContain("ci-button");
    expect(getByRole("link", { name: "checkSystemStatus" }).className).toContain("ci-button");
  });
});
