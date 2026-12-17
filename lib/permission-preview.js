// Only for display. Secret checks and authorization use the original request.
export function permissionPreview(input, fallback = "") {
  const raw = [input?.description, input?.command, input?.patch, input?.text, input]
    .find(value => typeof value === "string" && value.trim());
  const text = raw || (input && Object.keys(input).length ? JSON.stringify(input) : fallback);
  const chars = Array.from(text.trim().replace(/\s+/gu, " "));
  return chars.length > 100 ? chars.slice(0, 99).join("").trimEnd() + "…" : chars.join("");
}
