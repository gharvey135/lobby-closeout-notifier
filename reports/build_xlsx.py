#!/usr/bin/env python3
"""
Turn reports/out/<friday>/report.json into report.xlsx, laid out the way the
Google Sheet should look: one tab, a table per section, currency formatted.

Uploading an .xlsx to Google Drive converts it to a Google Sheet.

Usage:  reports/.venv/bin/python reports/build_xlsx.py reports/out/2026-09-18
"""
import json
import sys
from pathlib import Path

from openpyxl import Workbook
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side

out = Path(sys.argv[1])
rep = json.loads((out / "report.json").read_text())
k = f"${rep['minimum'] // 1000}k" if rep["minimum"] >= 1000 else f"${rep['minimum']}"

wb = Workbook()
ws = wb.active
ws.title = "Minimums"
BOLD, FILL = Font(bold=True), PatternFill("solid", fgColor="EFEDF3")
LINE = Border(bottom=Side(style="thin", color="D9D6E0"))
H = ["Bottle Girl", "Table", "Guest", "Spend (Subtotal)", "Total Collected",
     "Order", "Check #", "Opened", "Closed"]
MONEY = {4, 5}
r = 1


def block(title, header, rows):
    global r
    ws.cell(r, 1, title).font = Font(bold=True, size=12)
    r += 1
    for i, h in enumerate(header, 1):
        c = ws.cell(r, i, h)
        c.font, c.fill, c.border = BOLD, FILL, LINE
        c.alignment = Alignment(horizontal="right" if i in MONEY else "left")
    r += 1
    for row in rows or [["(none)"]]:
        for i, v in enumerate(row, 1):
            c = ws.cell(r, i, v)
            c.border = LINE
            c.alignment = Alignment(vertical="top", wrap_text=True,
                                    horizontal="right" if i in MONEY else "left")
            if i in MONEY and isinstance(v, (int, float)):
                c.number_format = '"$"#,##0.00'
        r += 1
    r += 1


def cells(x, last):
    return [x["girl"], x["table"], x["guest"], x["spend"], x["collected"],
            x["order"], x["checks"], x["opened"], x["closed"], last]


ws.cell(r, 1, f"{rep['title']} (9 PM–3 AM, {k} minimum on Spend (Subtotal))").font = \
    Font(bold=True, size=14)
r += 2
for n in rep["nights"]:
    block(f"{n['title']} — {len(n['misses'])} of {len(n['counted'])} under {k}",
          H + ["Notes"], [cells(x, x["notes"]) for x in n["misses"]])
for n in rep["nights"]:
    block(f"Left out — {n['label']} (under {k}, excluded by the rules)",
          H + ["Reason"], [cells(x, x["reason"]) for x in n["leftOut"]])
MONEY = set()
block("By employee, both nights", ["Bottle Girl", f"Tables Under {k}"],
      [[e["girl"], e["misses"]] for e in rep["byEmployee"]])

for col, w in zip("ABCDEFGHIJ", [12, 14, 18, 17, 16, 46, 14, 11, 11, 34]):
    ws.column_dimensions[col].width = w
wb.save(out / "report.xlsx")
print(out / "report.xlsx")
