// Build the server-only secret map. Publication is owned by the qualified Worker deploy.
export function copilotReleaseSecrets(env) {
  const provider = env.COPILOT_PROVIDER || "openai";
  if (!["openai", "meta"].includes(provider)) throw new Error("Unsupported copilot provider.");
  const keyName = provider === "meta" ? "META_API_KEY" : "OPENAI_API_KEY";
  const key = env[keyName];
  const model = env.COPILOT_MODEL || (provider === "openai" ? "gpt-4o-mini" : "muse-spark-1.3");
  const base = env.COPILOT_ANALYTICS_URL;
  if (!key || !base) throw new Error("Production copilot credentials/configuration missing.");
  let url;
  try { url = new URL(base); } catch { throw new Error("Invalid trusted analytics URL."); }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash)
    throw new Error("Trusted analytics URL must be HTTPS without credentials or query parameters.");
  const fallback = env.COPILOT_FALLBACK_PROVIDER || "";
  const fallbackSecrets = {};
  if (fallback && fallback !== provider) {
    if (!["meta", "openai"].includes(fallback)) throw new Error("Unsupported fallback provider.");
    const fallbackKey = fallback === "meta" ? "META_API_KEY" : "OPENAI_API_KEY";
    if (!env[fallbackKey]) throw new Error("Configured fallback credential missing.");
    Object.assign(fallbackSecrets, { [fallbackKey]: env[fallbackKey] });
  }
  return { ...fallbackSecrets, [keyName]: key,
    COPILOT_FALLBACK_PROVIDER: fallback,
    COPILOT_FALLBACK_MODEL: env.COPILOT_FALLBACK_MODEL || (fallback === "meta" ? "muse-spark-1.3" : "gpt-4o-mini"),
    COPILOT_PROVIDER: provider, COPILOT_ANALYTICS_URL: base,
    COPILOT_ENABLED: "true", COPILOT_MODEL: model };
}
