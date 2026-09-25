// One-off: dump live ems_saint (full instance) to a timestamped gzip archive
// outside any git repo. Read-only against live — mongodump only.
import { execFileSync } from "child_process";
import { existsSync, mkdirSync, readFileSync } from "fs";
import { join } from "path";

const envText = readFileSync(new URL("../.env", import.meta.url), "utf8");
const liveLine = envText
  .split("\n")
  .find((line) => line.includes("103.205.64.78") && line.includes("MONGODB_URI="));

if (!liveLine) {
  console.error("Could not find the live MONGODB_URI (host 103.205.64.78) in .env");
  process.exit(1);
}

const liveUri = liveLine.replace(/^#*\s*MONGODB_URI=/, "").trim();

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

const outDir = "D:\\SAINT-HRMS-Backups";
mkdirSync(outDir, { recursive: true });

const ts = new Date().toISOString().replace(/[:T]/g, "-").slice(0, 16);
const archive = join(outDir, `ems_saint-${ts}.gz`);

console.log(`Dumping live (full instance, all DBs) -> ${archive}`);
execFileSync(mongodump, ["--uri", liveUri, "--gzip", `--archive=${archive}`], { stdio: "inherit" });
console.log("Done:", archive);
