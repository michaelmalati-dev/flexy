// CSV downloads made in the browser from what is on screen. A number is cents
// and is written as dollars; text is written as it is, quoted when it must be.

/** The CSV text for rows. Text a spreadsheet would read as a formula (such as "=HYPERLINK(...)") is written as plain text. */
export function toCsv(rows: (string | number)[][]): string {
  const cell = (v: string | number) => {
    if (typeof v === "number") return (v / 100).toFixed(2);
    const t = /^[=+\-@\t\r]/.test(v) && !/^-?\d+(\.\d+)?$/.test(v) ? `'${v}` : v;
    return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
  };
  return rows.map((r) => r.map(cell).join(",")).join("\n");
}

/** Downloads rows as a CSV file named `name`. */
export function download(name: string, rows: (string | number)[][]) {
  const blob = new Blob([toCsv(rows)], { type: "text/csv" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  URL.revokeObjectURL(a.href);
}
