import { readReleaseFreeze } from "./release-guard.mjs";

// Diagnostic only. No mutation and never a substitute for the publish-time guards.
for (const environment of ["staging", "production"]) {
  try {
    const freeze = await readReleaseFreeze({
      repo: process.env.GITHUB_REPOSITORY,
      token: process.env.GH_TOKEN,
      environment,
    });
    const status = freeze === "false" ? "false" : freeze === "true" ? "true" : "unconfigured";
    console.log(`${environment} DEPLOYMENT_FREEZE=${status} checked ${new Date().toISOString()}`);
  } catch {
    console.log(`${environment} DEPLOYMENT_FREEZE=unavailable; no separate migration is authorized by this report`);
  }
}
