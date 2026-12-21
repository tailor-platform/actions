import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// A gh that records its arguments, keeps the --input payload, and answers the pull request artifact PUT.
export async function artifactGh(context, { status = 0, stderr = "HTTP 422: Validation Failed", response = '{"number":7}' } = {}) {
  const bin = await mkdtemp(path.join(os.tmpdir(), "artifact-gh-"));
  context.after(() => rm(bin, { recursive: true, force: true }));
  const calls = path.join(bin, "calls");
  const payload = path.join(bin, "payload");
  const script =
    "#!/usr/bin/env bash\n" +
    `for arg in "$@"; do printf '%s\\n' "$arg"; done >> "${calls}"\necho --- >> "${calls}"\n` +
    `while [ $# -gt 0 ]; do if [ "$1" = --input ]; then cp "$2" "${payload}"; fi; shift; done\n` +
    `if [ ${status} -ne 0 ]; then printf '%s\\n' '${stderr}' >&2; exit ${status}; fi\n` +
    `printf '%s' '${response}'\n`;
  await writeFile(path.join(bin, "gh"), script);
  await chmod(path.join(bin, "gh"), 0o755);
  return {
    bin,
    script,
    async calls() {
      const recorded = await readFile(calls, "utf8").catch(() => "");
      return recorded.split("---\n").filter(Boolean).map((call) => call.split("\n").filter(Boolean));
    },
    async payload() {
      return JSON.parse(await readFile(payload, "utf8"));
    },
  };
}
