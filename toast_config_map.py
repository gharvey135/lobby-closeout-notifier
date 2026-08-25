#!/usr/bin/env python3
"""
Step 1: pull Toast config and build the table-service discriminator map.

Reads:  TOAST_HOST, TOAST_CLIENT_ID, TOAST_CLIENT_SECRET, TOAST_RESTAURANT_GUID
Writes: toast_config_map.json  (table GUID -> {name, serviceArea, revenueCenter})
Prints: a joined table of every configured table with its area + revenue center.

Requires scope: config:read
"""
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request

HOST = os.environ["TOAST_HOST"]              # e.g. ws-api.toasttab.com
RX = os.environ["TOAST_RESTAURANT_GUID"]
CLIENT_ID = os.environ["TOAST_CLIENT_ID"]

# Secret comes from a chmod-600 file, never from a command line or shell history.
_secret_file = os.path.expanduser(
    os.environ.get("TOAST_CLIENT_SECRET_FILE", "~/.toast-tablelist/client_secret"))
if os.path.exists(_secret_file):
    with open(_secret_file) as _f:
        CLIENT_SECRET = _f.read().strip()
else:
    CLIENT_SECRET = os.environ["TOAST_CLIENT_SECRET"]


def login():
    body = json.dumps({
        "clientId": CLIENT_ID,
        "clientSecret": CLIENT_SECRET,
        "userAccessType": "TOAST_MACHINE_CLIENT",
    }).encode()
    req = urllib.request.Request(
        f"https://{HOST}/authentication/v1/authentication/login",
        data=body,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=30) as r:
        payload = json.load(r)
    return payload["token"]["accessToken"]


def get_all(token, path):
    """GET a config endpoint, following Toast-Next-Page-Token pagination."""
    out, page_token = [], None
    while True:
        url = f"https://{HOST}{path}"
        if page_token:
            url += f"?pageToken={urllib.parse.quote(page_token)}"
        req = urllib.request.Request(url, headers={
            "Authorization": f"Bearer {token}",
            "Toast-Restaurant-External-ID": RX,
        })
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                out.extend(json.load(r))
                page_token = r.headers.get("Toast-Next-Page-Token")
        except urllib.error.HTTPError as e:
            sys.exit(f"HTTP {e.code} on {path}: {e.read().decode()[:400]}")
        if not page_token:
            return out


def main():
    token = login()
    rcs = {x["guid"]: x for x in get_all(token, "/config/v2/revenueCenters")}
    sas = {x["guid"]: x for x in get_all(token, "/config/v2/serviceAreas")}
    tables = get_all(token, "/config/v2/tables")

    print(f"\n=== REVENUE CENTERS ({len(rcs)}) ===")
    for g, rc in sorted(rcs.items(), key=lambda kv: kv[1].get("name") or ""):
        print(f"  {g}  {rc.get('name')!r}  {rc.get('description') or ''}")

    print(f"\n=== SERVICE AREAS ({len(sas)}) ===")
    for g, sa in sorted(sas.items(), key=lambda kv: kv[1].get("name") or ""):
        rc = rcs.get((sa.get("revenueCenter") or {}).get("guid"), {})
        print(f"  {g}  {sa.get('name')!r}  -> RC {rc.get('name')!r}")

    print(f"\n=== TABLES ({len(tables)}) ===")
    print(f"  {'TABLE NAME':<20} {'SERVICE AREA':<24} {'REVENUE CENTER':<24} GUID")
    out = {}
    for t in sorted(tables, key=lambda x: x.get("name") or ""):
        sa = sas.get((t.get("serviceArea") or {}).get("guid"), {})
        # a table's RC may be set directly, else inherited from its service area
        rc_guid = ((t.get("revenueCenter") or {}).get("guid")
                   or (sa.get("revenueCenter") or {}).get("guid"))
        rc = rcs.get(rc_guid, {})
        print(f"  {str(t.get('name')):<20} {str(sa.get('name')):<24} "
              f"{str(rc.get('name')):<24} {t['guid']}")
        out[t["guid"]] = {
            "name": t.get("name"),
            "serviceAreaGuid": sa.get("guid"),
            "serviceAreaName": sa.get("name"),
            "revenueCenterGuid": rc_guid,
            "revenueCenterName": rc.get("name"),
        }

    with open("toast_config_map.json", "w") as f:
        json.dump({"tables": out,
                   "revenueCenters": rcs,
                   "serviceAreas": sas}, f, indent=2)
    print(f"\nWrote toast_config_map.json ({len(out)} tables)")


if __name__ == "__main__":
    main()
