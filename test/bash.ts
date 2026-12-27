import { execFileSync } from "node:child_process";
import { join } from "node:path";

/** The bash that runs this repo's scripts. On Windows a bare "bash" can be WSL's, which can't see this process's local servers. */
export const BASH =
  process.platform === "win32"
    ? join(execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim(), "../../../bin/bash.exe")
    : "bash";
