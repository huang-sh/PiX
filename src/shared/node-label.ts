export function validateNodeLabel(value: unknown): string {
  if (typeof value !== "string") throw new Error("label must be a string");
  const label = value.trim();
  if (label.length > 200 || /[\r\n\x00-\x1f\x7f]/.test(label))
    throw new Error("Use a single-line label of at most 200 characters");
  return label;
}
