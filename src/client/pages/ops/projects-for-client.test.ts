import { describe, expect, it } from "vite-plus/test";
import type { GenericRow } from "../../lib/api";
import { projectsForClient } from "./projects";

describe("projectsForClient (time entry project list)", () => {
  const projects = [
    { sourceId: "p1", title: "Website", clientSourceId: "c1" },
    { sourceId: "p2", title: "App", clientSourceId: "c2" },
    { sourceId: "p3", title: "Imported", rawJson: { client_id: "c1" } },
    { sourceId: "p4", title: "Internal" },
  ] as unknown as GenericRow[];

  it("lists only the selected client's projects", () => {
    expect(projectsForClient(projects, "c1").map((p) => p.sourceId)).toEqual(["p1", "p3"]);
    expect(projectsForClient(projects, "c2").map((p) => p.sourceId)).toEqual(["p2"]);
  });

  it("lists every project until a client is picked", () => {
    expect(projectsForClient(projects, "")).toHaveLength(4);
  });
});
