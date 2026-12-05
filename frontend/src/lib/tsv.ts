// A field holding a tab, CR or LF is quoted the way Excel quotes cells it copies,
// and so is one starting with `"`, which a paste would otherwise read as an opening quote.
export function tsvField(value: string | null): string {
  if (value === null) return "";
  return /[\t\r\n]/.test(value) || value.startsWith('"') ? `"${value.replaceAll('"', '""')}"` : value;
}

export function toTsv(header: readonly string[], rows: readonly (readonly (string | null)[])[]): string {
  return [header, ...rows].map((fields) => fields.map(tsvField).join("\t")).join("\n");
}
