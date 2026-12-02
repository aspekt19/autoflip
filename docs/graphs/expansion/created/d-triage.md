# Lemonless D_TRIAGE v1 (created in console)

- Graph id: `gr_8c5f837b83f44a51`
- Console URL: https://console.openserv.ai/graphs?graph=6b0f03d0e160a7cb115e3df9
- Prompt file: `docs/graphs/expansion/d-triage.txt`
- Status: **Retired.** Was the Preview id until 2 Dec 2026; replaced by D_TRIAGE v3 `gr_886fbf330091d4d2`. Not to be edited, regenerated, or run from the console.

## Why it should be retired once a working successor is on Preview

The generated v1 graph is unreliable internally and is a poor fit for a one-pass triage desk:

- It spent three steps per listing, so the client capped a run at 12 cars to stay under the 50-step limit.
- Early smokes answered "No cars were supplied" unless the same table was also sent as `listings` and `inventory`.
- Live Deal Radar (Preview `b4a192d`): the `radar_guard` row was stamped `server_error: Graph run failed. Please retry.` (HTTP 502) on this same graph id, while a later `radar_triage` call produced an empty review whose note said fair values were unknown (personal Radar then sent only this check's 20 listings as the comps pool, not a same-model top-up).

Successor D_TRIAGE v3 `gr_886fbf330091d4d2` (`created/d-triage-v3.md`) follows the F_TRIAGE v1 pattern, returned parseable `radar_triage` JSON in a direct API smoke, and is the Preview id. The separate `radar_guard` call was removed after a corrected-shape smoke still returned `block` on ordinary watches. Do not edit this v1 graph.
