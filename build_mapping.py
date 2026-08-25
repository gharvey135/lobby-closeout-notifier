#!/usr/bin/env python3
"""
Step 2: build the Toast table -> Tablelist table mapping.

Reads  toast_config_map.json  (produced by toast_config_map.py)
Writes table_mapping.json     (consumed by the webhook service)

Re-run this after any Toast floor-plan change + publish.
"""
import json
import sys

BOTTLE_RC = "c3070c99-f1a4-4a69-ab28-c10fc635638e"   # 'Bottle' revenue center

# Toast table name -> Tablelist table name.
# Identity unless listed here.
NAME_OVERRIDES = {
    "S1": "P1",
    "S2": "P2",
}

# Toast tables that exist on the floor plan but are NOT bookable in Tablelist.
# Orders on these are real bottle-service orders but have no reservation to sync to.
EXCLUDE_NAMES = {
    "dance": "dance floor, not a bookable table",
    "DJ": "renamed duplicate of DJ4; not bookable",
}

# Tablelist tables with no Toast equivalent - reservations here can never sync.
KNOWN_UNMAPPED_TABLELIST = ["P3", "P4", "P5", "P6"]


def main():
    cfg = json.load(open("toast_config_map.json"))
    tables = cfg["tables"]

    mapping, excluded, problems = {}, {}, []

    by_name = {}
    for guid, t in tables.items():
        by_name.setdefault(t["name"], []).append(guid)

    for guid, t in sorted(tables.items(), key=lambda kv: kv[1]["name"]):
        name = t["name"]

        if t["revenueCenterGuid"] != BOTTLE_RC:
            continue

        if name in EXCLUDE_NAMES:
            excluded[guid] = {"toastName": name, "reason": EXCLUDE_NAMES[name]}
            continue

        if len(by_name[name]) > 1:
            problems.append(
                f"Toast name {name!r} maps to {len(by_name[name])} GUIDs - "
                f"cannot disambiguate. Rename in Toast Web and PUBLISH.")
            continue

        mapping[guid] = {
            "toastName": name,
            "tablelistName": NAME_OVERRIDES.get(name, name),
        }

    out = {
        "bottleServiceRevenueCenterGuid": BOTTLE_RC,
        "tables": mapping,
        "excluded": excluded,
        "tablelistTablesWithNoToastTable": KNOWN_UNMAPPED_TABLELIST,
    }
    json.dump(out, open("table_mapping.json", "w"), indent=2)

    print(f"Mapped   : {len(mapping)} tables")
    for guid, m in sorted(mapping.items(), key=lambda kv: kv[1]["toastName"]):
        arrow = "" if m["toastName"] == m["tablelistName"] else "  <-- renamed"
        print(f"   Toast {m['toastName']:<6} ->  Tablelist {m['tablelistName']:<6}{arrow}")

    print(f"\nExcluded : {len(excluded)}")
    for guid, e in excluded.items():
        print(f"   {e['toastName']:<6} ({e['reason']})")

    print(f"\nTablelist tables with no Toast table: "
          f"{', '.join(KNOWN_UNMAPPED_TABLELIST)}")

    if problems:
        print("\n*** UNRESOLVED ***")
        for p in problems:
            print("   " + p)
        print("\ntable_mapping.json written, but it is INCOMPLETE.")
        sys.exit(1)

    print("\ntable_mapping.json written cleanly.")


if __name__ == "__main__":
    main()
