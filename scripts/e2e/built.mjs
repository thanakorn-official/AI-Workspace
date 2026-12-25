// Where Cargo puts what it builds: src-tauri/target, unless the computer's settings say otherwise.
import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";

const RUST = resolve(import.meta.dirname, "..", "..", "src-tauri");
const { target_directory } = JSON.parse(execFileSync("cargo", ["metadata", "--no-deps", "--format-version", "1"], { cwd: RUST, encoding: "utf8", maxBuffer: 1 << 26 }));

export const built = (...path) => join(target_directory, ...path);
export const EXE = process.platform === "win32" ? ".exe" : "";
