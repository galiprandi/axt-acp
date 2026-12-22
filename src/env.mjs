export function envValue(env, current, legacy) {
  if (env[current] !== undefined) return env[current];
  return legacy ? env[legacy] : undefined;
}

export function booleanEnv(value, defaultValue) {
  if (value === undefined) return defaultValue;
  const normalized = String(value).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  return defaultValue;
}

export function splitShellArgs(value) {
  const args = [];
  let current = "";
  let quote = null;
  let escaped = false;
  let token = false;
  const push = () => {
    args.push(current);
    current = "";
    token = false;
  };
  for (const char of String(value ?? "")) {
    if (escaped) {
      current += char;
      escaped = false;
      token = true;
      continue;
    }
    if (char === "\\" && quote !== "'") {
      escaped = true;
      token = true;
      continue;
    }
    if (quote) {
      if (char === quote) quote = null;
      else current += char;
      token = true;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      token = true;
      continue;
    }
    if (/\s/.test(char)) {
      if (token) push();
      continue;
    }
    current += char;
    token = true;
  }
  if (escaped) current += "\\";
  if (quote) throw new Error(`unterminated ${quote === "'" ? "single" : "double"} quote`);
  if (token) push();
  return args;
}
