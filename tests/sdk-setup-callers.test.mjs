import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));
const callers = {
  deploy: undefined,
  plan: "inputs.workspace-id != ''",
  "preview-cleanup": undefined,
  "preview-deploy": undefined,
};

for (const [name, condition] of Object.entries(callers)) {
  test(`${name}: the SDK setup step passes the credentials, the package manager and the working directory`, async () => {
    const action = parse(await readFile(path.join(repositoryRoot, name, "action.yaml"), "utf8"));
    const steps = action.runs.steps.filter((step) => /sdk-setup\.sh/.test(step.run ?? ""));
    assert.equal(steps.length, 1, `${name} must run the SDK setup once`);
    const [step] = steps;
    assert.deepEqual(step.env, {
      PLATFORM_CLIENT_ID: "${{ inputs.platform-client-id }}",
      PLATFORM_CLIENT_SECRET: "${{ inputs.platform-client-secret }}",
      PACKAGE_MANAGER: "${{ inputs.package-manager }}",
    });
    assert.equal(step["working-directory"], "${{ inputs.working-directory }}");
    assert.equal(step.run, 'bash "$GITHUB_ACTION_PATH/../_internal/lib/sdk-setup.sh"');
    assert.equal(step.if, condition);
  });
}
