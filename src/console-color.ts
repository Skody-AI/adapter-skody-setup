/** Explicit Compose arguments carry terminal preferences across runuser and Docker. */
export function runnerColorArgs(env = process.env, terminal = process.stdout.isTTY === true): string[] {
  // An explicit opt-out wins even when both variables are present. Avoid Node's
  // conflicting-variable warning by forwarding only the winning preference.
  if (env.NO_COLOR !== undefined) return ["--env", "NO_COLOR=1"];
  let level = terminal && env.TERM !== "dumb" ? "1" : "0";
  if (env.FORCE_COLOR !== undefined) {
    const value = env.FORCE_COLOR;
    level = value === "" || value === "true" ? "1" : /^[0-3]$/.test(value) ? value : "0";
  }
  return ["--env", `FORCE_COLOR=${level}`];
}
