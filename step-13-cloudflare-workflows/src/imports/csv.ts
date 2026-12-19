/**
 * A small CSV reader for bulk_import_orders (step 12). It handles what a
 * spreadsheet export produces: commas, quoted fields ("Faisal Cash & Carry,
 * Ltd"), doubled quotes inside them ("5"" pipe"), CRLF or LF line ends, a
 * UTF-8 byte order mark and blank lines. Nothing more, so no dependency is
 * needed and every rule is tested (test/imports-csv.test.ts).
 */

export interface CsvRow {
  /** The line number in the file (1 = the header), for messages to the user. */
  line: number;
  fields: string[];
}

export type CsvResult = { ok: true; rows: CsvRow[] } | { ok: false; problem: string };

/**
 * Splits CSV text into rows of fields. Blank lines are skipped (their line
 * numbers still count). A quote left open is the one structural error.
 */
export function parseCsv(text: string): CsvResult {
  const source = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const rows: CsvRow[] = [];
  let fields: string[] = [];
  let field = "";
  let inQuotes = false;
  let line = 1;
  let rowStart = 1;
  // Whether the current row has any content yet (a blank line has none).
  let rowHasContent = false;

  const endRow = () => {
    fields.push(field);
    if (rowHasContent) rows.push({ line: rowStart, fields });
    fields = [];
    field = "";
    rowHasContent = false;
  };

  for (let i = 0; i < source.length; i++) {
    const ch = source[i] as string;
    if (inQuotes) {
      if (ch === '"') {
        if (source[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        if (ch === "\n") line++;
        field += ch;
      }
      continue;
    }
    if (ch === '"' && field.length === 0) {
      inQuotes = true;
      rowHasContent = true;
    } else if (ch === ",") {
      fields.push(field);
      field = "";
      rowHasContent = true;
    } else if (ch === "\r" && source[i + 1] === "\n") {
      // CRLF: the \n ends the row on the next turn.
    } else if (ch === "\n" || ch === "\r") {
      endRow();
      line++;
      rowStart = line;
    } else {
      field += ch;
      if (ch.trim() !== "") rowHasContent = true;
    }
  }
  if (inQuotes) return { ok: false, problem: `A quoted field that starts on line ${rowStart} is never closed. Check for a missing '"'.` };
  endRow();
  return { ok: true, rows };
}
