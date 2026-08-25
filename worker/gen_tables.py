#!/usr/bin/env python3
"""Regenerate worker/src/tables.js from table_mapping.json."""
import json, os
os.chdir(os.path.dirname(os.path.abspath(__file__)))
m = json.load(open('../table_mapping.json'))
tables = {g: v["toastName"] for g, v in m["tables"].items()}
out = ["// GENERATED from ../table_mapping.json - do not edit by hand.",
       "// Regenerate:  python3 gen_tables.py", "export const TABLES = {"]
for g, n in sorted(tables.items(), key=lambda kv: kv[1]):
    out.append(f'  "{g}": "{n}",')
out.append("};")
out.append(f'export const BOTTLE_RC = "{m["bottleServiceRevenueCenterGuid"]}";')
open('src/tables.js','w').write("\n".join(out) + "\n")
print(f"src/tables.js written with {len(tables)} tables")
