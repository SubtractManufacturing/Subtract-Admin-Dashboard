// Offline only. No database client, CLI authentication or network calls.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { convertLegacy } from "../app/lib/organizations/transfer-legacy.server";
import {
  digest,
  encrypt,
  requireCondition,
} from "../app/lib/organizations/transfer-format.server";

function open(bytes: Buffer): unknown {
  const script = `$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security
 $data=[Convert]::FromBase64String([Console]::In.ReadToEnd())
 [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect($data,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser))`;
  const plain = execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    {
      windowsHide: true,
      input: bytes.toString("base64"),
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  return JSON.parse(
    Buffer.from(plain.toString().trim(), "base64").toString("utf8"),
  );
}
try {
  const [dir, out] = process.argv.slice(2);
  requireCondition(
    process.platform === "win32" &&
      dir &&
      out?.endsWith(".cutover") &&
      path.isAbsolute(out) &&
      !path
        .resolve(out)
        .toLowerCase()
        .startsWith(process.cwd().toLowerCase() + path.sep),
  );
  const bytes = readFileSync(path.join(dir, "review.dpapi"));
  const bundle = convertLegacy(
    open(bytes),
    open(readFileSync(path.join(dir, "transfer-plan.dpapi"))),
    digest(bytes),
  );
  const file = encrypt(bundle);
  writeFileSync(out, file, { flag: "wx", mode: 0o600 });
  console.log(
    "Encrypted review file created. Records %d, held %d.",
    bundle.rows.length,
    bundle.rows.filter((r) => r.status === "hold").length,
  );
} catch {
  console.error(
    "Conversion failed. Check the original Windows account, paired files, transfer key and unused absolute .cutover output path outside the checkout.",
  );
  process.exitCode = 1;
}
