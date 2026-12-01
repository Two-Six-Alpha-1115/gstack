---
name: odnr-utica-wells
description: Ohio ODNR horizontal Utica wells and live permits for a set of counties (status, operator, wellhead/heel/toe).
host: gis.ohiodnr.gov
trusted: false
source: agent
version: 1.0.0
args:
  - name: counties
    description: Required. Comma list of Ohio county names, e.g. CARROLL,HARRISON.
  - name: view
    description: all (default) | permits | summary.
  - name: formation
    description: utica (default, Utica_Shale=1) | all.
triggers:
  - scrape odnr utica wells
  - odnr well and permit data
  - utica permits ohio
  - ohio horizontal wells by county
  - utica core well status
---

# ODNR Utica wells and permits

Pulls every horizontal Utica/Point Pleasant well ODNR lists for a set of Ohio
counties from the Division of Oil & Gas public well service
(`gis.ohiodnr.gov/.../Oilgas_Wells_public/MapServer/4`, the layer behind the
Oil & Gas Well Locator). Returns a county-by-status summary, the live permit
pipeline (Well Permitted, Drilling, Well Drilled), and the full well list with
API number, operator, status, township, formation, and wellhead / heel / toe /
bottom-hole coordinates.

## Usage

```
$ $B skill run odnr-utica-wells --arg counties=CARROLL,HARRISON
{
  "source": "https://gis.ohiodnr.gov/.../Oilgas_Wells_public/MapServer/4",
  "pulledAt": "2026-12-01T05:10:00.000Z",
  "counties": ["CARROLL", "HARRISON"],
  "formation": "utica",
  "summary": { "wells": 1434, "permitPipeline": 81, "byCounty": { "CARROLL": { "Producing": 610, "Well Permitted": 27, ... }, ... } },
  "permitApis": ["34019228560000", ...],
  "wells": [ { "api": "34019228560000", "name": "Kiko 10H", "operator": "INR OHIO LLC",
               "status": "Well Permitted", "county": "CARROLL", "township": "WASHINGTON",
               "formation": "UTICASHALE", "wellhead": [40.643142, -81.073485],
               "heel": [...], "toe": [...], "bottomHole": [...] }, ... ]
}

$ $B skill run odnr-utica-wells --arg counties=CARROLL --arg view=permits
$ $B skill run odnr-utica-wells --arg counties=BELMONT,MONROE --arg view=summary
```

`view=all` is about 700KB for ~2,500 wells. `view=permits` returns
the summary plus full rows for the permit pipeline only (much smaller);
`view=summary` returns just the counts. The skill runner caps output at 1MB,
so for larger county sets use one of the smaller views; the script fails with
a clear message rather than truncating.

## Limits

- No permit issue dates. The public layer carries current status but not the
  permit date; ODNR's weekly Horizontal Shale Workbook (.xlsx) has dates and
  is a separate source.
- Status is ODNR's. Both "Expired Permit" and "Permit Expired" appear in the
  data and are kept as-is; neither counts as a live permit.
- No production volumes. Those come from ODNR's quarterly production files.
