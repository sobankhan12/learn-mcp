// Formatting shared by the widgets. Amounts are whole rupees (PKR), as the
// tools return them.

const pkr = new Intl.NumberFormat("en-PK", { style: "currency", currency: "PKR", maximumFractionDigits: 0 });
const count = new Intl.NumberFormat("en-PK");

export function formatPkr(amount: number): string {
  return pkr.format(amount);
}

export function formatCount(n: number): string {
  return count.format(n);
}

/** "2026-06-14" -> "14 Jun 2026". Read as UTC so the day never shifts with the viewer's time zone. */
export function formatDate(isoDate: string): string {
  const date = new Date(`${isoDate}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return isoDate;
  return date.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}

/** The text parts of a tool result, for when there is no structured content to draw. */
export function textOf(content: { type: string; text?: string }[] | undefined): string {
  return (content ?? [])
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
}
