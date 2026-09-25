// Refreshes the local dev copy of ems_saint (mongodb://localhost:27017/ems_saint)
// from the live prod DB, for use as a fallback when live is unreachable.
// See MongoDB Database Tools: mongodump (read-only against live) + mongorestore (--drop, local only).
import { execFileSync } from "child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

// Read .env directly since the live line may be commented out (inactive) right now.
const envText = readFileSync(new URL("../.env", import.meta.url), "utf8");
const liveLine = envText
  .split("\n")
  .find((line) => line.includes("103.205.64.78") && line.includes("MONGODB_URI="));

if (!liveLine) {
  console.error("Could not find the live MONGODB_URI (host 103.205.64.78) in .env — is it still there, even commented out?");
  process.exit(1);
}

const liveUri = liveLine.replace(/^#*\s*MONGODB_URI=/, "").trim();
const localUri = "mongodb://localhost:27017";

function resolveTool(name) {
  const fallback = `C:\\Program Files\\MongoDB\\Tools\\100\\bin\\${name}.exe`;
  try {
    execFileSync("where", [name], { stdio: "ignore" });
    return name;
  } catch {
    if (existsSync(fallback)) return fallback;
    console.error(`${name} not found on PATH or at ${fallback}`);
    process.exit(1);
  }
}

const mongodump = resolveTool("mongodump");
const mongorestore = resolveTool("mongorestore");

const dumpDir = mkdtempSync(join(tmpdir(), "digitalbrandai-hrms-db-sync-"));

try {
  console.log("Dumping live ems_saint (read-only)...");
  execFileSync(mongodump, ["--uri", liveUri, "--out", dumpDir], { stdio: "inherit" });

  console.log("Restoring into local ems_saint (--drop replaces existing local copy)...");
  execFileSync(
    mongorestore,
    ["--uri", localUri, "--nsInclude", "ems_saint.*", "--drop", dumpDir],
    { stdio: "inherit" }
  );

  console.log("Local dev copy refreshed: mongodb://localhost:27017/ems_saint");
} finally {
  rmSync(dumpDir, { recursive: true, force: true });
}
