import path from "node:path";

/**
 * Where `files.local_path` points on disk (Node CLI scripts only).
 *
 * New rows store a storage key relative to `<importDir>/files` (for example
 * `blobs/expense-attachment-1.pdf` or an upload key), the same key the server's
 * file storage uses, so the import directory (`<FRESHBOS_DATA_DIR>/freshbooks`) can be moved. Older rows hold either
 * an absolute path or a path relative to the working directory that starts with
 * `data/`; those still resolve the way they always did.
 */
export function storedFilesRoot(importDir: string): string {
  return path.resolve(importDir, "files");
}

export function resolveStoredFilePath(importDir: string, localPath: string): string {
  if (path.isAbsolute(localPath)) return localPath;
  if (localPath.startsWith("data/") || localPath.startsWith("data\\"))
    return path.resolve(process.cwd(), localPath);
  return path.resolve(storedFilesRoot(importDir), localPath);
}
