import { validateChangeReference, validateExpectedReleaseSha } from "./release-guard.mjs";
validateChangeReference(process.env.CHANGE_REFERENCE);
validateExpectedReleaseSha(process.env.EXPECTED_RELEASE_SHA, process.env.GITHUB_SHA);
console.log(
  "Release reference format passed. Live release policy is checked again before publication.",
);
