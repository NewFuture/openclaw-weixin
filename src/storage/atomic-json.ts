import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** Replace a JSON snapshot only after its complete contents have been written. */
export function writeJsonFileAtomic(filePath: string, value: unknown, indent = 2): void {
  const contents = JSON.stringify(value, null, indent);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  const fd = fs.openSync(tempPath, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(fd, contents, "utf-8");
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    try {
      fs.rmSync(tempPath, { force: true });
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "Failed to write and clean up JSON snapshot", { cause: error });
    }
    throw error;
  }
}
