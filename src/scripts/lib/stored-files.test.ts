import path from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { resolveStoredFilePath } from "./stored-files";

describe("stored file paths", () => {
  const dataDir = "/srv/freshbos-data";

  it("resolves storage keys under <dataDir>/files", () => {
    expect(resolveStoredFilePath(dataDir, "blobs/expense-attachment-1.pdf")).toBe(
      "/srv/freshbos-data/files/blobs/expense-attachment-1.pdf",
    );
    expect(resolveStoredFilePath(dataDir, "uploads/abc.png")).toBe(
      "/srv/freshbos-data/files/uploads/abc.png",
    );
  });

  it("keeps legacy absolute and cwd-relative data/ paths readable", () => {
    expect(resolveStoredFilePath(dataDir, "/old/place/x.pdf")).toBe("/old/place/x.pdf");
    expect(resolveStoredFilePath(dataDir, "data/freshbooks/files/blobs/x.pdf")).toBe(
      path.resolve(process.cwd(), "data/freshbooks/files/blobs/x.pdf"),
    );
  });
});
