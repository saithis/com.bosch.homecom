---
title: Support multiple heating circuits
date: 2026-03-15
origin: https://github.com/gldrenthe89/com.bosch.homecom/issues/9
---

# Support Multiple Heating Circuits

## What We're Building

Support for multiple heating circuits (hc1, hc2, etc.) on a single Homey device. Currently everything is hardcoded to hc1. Users with multiple circuits (e.g., in-floor heating + radiators) can only see/control the first one, breaking flow automations.

## Why This Approach

**Single device with sub-channel capabilities** — not one device per circuit.

Reasons:
- No migration headache — existing device stays, gains new capabilities
- Shared gateway data (outdoor temp, pressure, etc.) lives naturally on one device
- No API call multiplication from multiple devices polling independently
- Simpler for users — one device per heat pump in the UI
- DHW stays where it is, no architectural split needed

## Key Decisions

1. **One device per gateway** — Multiple circuits are sub-channels on the same device (e.g., `measure_temperature.hc1`, `target_temperature.hc2`)
2. **Dropdown argument on flow cards** — Flow actions like "set temperature" and "set mode" get a "Circuit" dropdown argument (HC1, HC2, etc.) so users pick which circuit the action applies to
3. **Dynamic capability registration** — Discover circuits via `HC_LIST` endpoint during pairing, then register sub-channel capabilities per discovered circuit
4. **Fallback to hc1** — If HC_LIST fails (older firmware), default to current behavior with just hc1
5. **DHW stays as-is** — Keep DHW hardcoded to dhw1 for now, separate concern for later
6. **Typical usage** — Flows for control, UI card for reading data and occasional manual changes

## Open Questions

None — approach is clear.

## Scope Boundaries

- **In scope:** Multiple heating circuit read/write via sub-channels, flow card dropdown for circuit selection, migration for existing devices
- **Out of scope:** DHW multi-circuit, shared polling cache optimization, bulk API endpoint usage, circuit hot-detection
