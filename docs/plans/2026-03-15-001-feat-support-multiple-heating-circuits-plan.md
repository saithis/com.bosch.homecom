---
title: "feat: Support multiple heating circuits"
type: feat
status: completed
date: 2026-03-15
deepened: 2026-03-15
origin: docs/brainstorms/2026-03-15-multiple-heating-circuits-brainstorm.md
---

# feat: Support multiple heating circuits

## Enhancement Summary

**Deepened on:** 2026-03-15
**Research agents used:** architecture-strategist, code-simplicity-reviewer, Context7 (Homey SDK docs)

### Key Improvements
1. Consolidated from 6 phases to 3 focused phases
2. YAGNI: pre-define hc1+hc2 only (not generic hcN) — covers the actual use case
3. Added `setCapabilityOptions()` requirement (missing from original plan)
4. Clarified flow card approach: static `dropdown` for circuit argument
5. Safe migration order: add new capabilities first, copy values, then remove old ones
6. Documented breaking change for existing flows referencing flat HC capabilities

### New Considerations Discovered
- Removing flat capabilities (`measure_temperature`) breaks existing Homey flows referencing them
- `setCapabilityOptions()` is required after `addCapability()` for titles/units to display
- Capability listeners must be registered after migration completes, not before
- Bulk API endpoint could reduce HTTP calls but is out of scope for MVP

## Overview

Users with multiple heating circuits (e.g., in-floor heating + radiators) can currently only see and control the first circuit (hc1). This makes Homey flow automations unreliable since actions only affect hc1.

GitHub Issue: [#9](https://github.com/gldrenthe89/com.bosch.homecom/issues/9)

## Problem Statement / Motivation

The Bosch API supports multiple heating circuits (`hc1`, `hc2`, etc.) but the app hardcodes everything to `hc1`:
- All endpoint paths in `constants.ts` contain literal `hc1`
- `getK40Data()` creates single-element arrays and populates only index `[0]`
- `syncDeviceState()` reads only `heatingCircuits[0]`
- Write operations target hardcoded `hc1` endpoints

An `HC_LIST` endpoint (`/resource/heatingCircuits`) exists in constants but is never called. The `K40DeviceData` model already supports arrays (`heatingCircuits?: HeatingCircuit[]`).

## Proposed Solution

Use **sub-channel capabilities** on the existing single device to expose multiple heating circuits. Pre-define capabilities for hc1 and hc2 (covers the reported use case). Each circuit gets its own set of capabilities suffixed with the circuit ID (e.g., `measure_temperature.hc1`, `measure_temperature.hc2`). (see brainstorm: docs/brainstorms/2026-03-15-multiple-heating-circuits-brainstorm.md)

### High-Level Approach

1. **Parameterize HC endpoints** — Replace hardcoded `hc1` with a function accepting `circuitId`
2. **Discover circuits during pairing** — Call `HC_LIST` endpoint, store discovered circuit IDs in device store
3. **Register per-circuit sub-channel capabilities** — Pre-defined for hc1 and hc2, added/removed based on discovered circuits
4. **Update flow cards** — Add static "Circuit" `dropdown` argument to HC-related flow actions/triggers/conditions
5. **Migrate existing devices** — Add new `.hc1` sub-channels, copy values, remove old flat capabilities

### Research Insights

**Best Practices (from Homey SDK docs):**
- Check `hasCapability()` before calling `addCapability()` — do not call on every init
- Call `setCapabilityOptions()` after `addCapability()` to set title, units, min/max for each sub-channel
- Use `dropdown` type (not `autocomplete`) for flow card circuit argument since values are static (hc1, hc2)
- `removeCapability()` can break existing flows — this is a known Homey SDK limitation

**YAGNI Decision:** Pre-define hc1 and hc2 only. Bosch K30/K40 heat pumps commonly support 1-2 heating circuits. If hc3/hc4 are ever needed, they can be added later with the same pattern.

## Technical Considerations

### Sub-Channel Capability Pattern

The app already uses sub-channels successfully: `target_temperature.dhw`, `measure_temperature.outdoor`, `measure_temperature.supply`, `measure_temperature.return`. The same pattern extends to heating circuits:

| Current Capability | Becomes (per circuit) |
|---|---|
| `measure_temperature` | `measure_temperature.hc1`, `measure_temperature.hc2` |
| `target_temperature` | `target_temperature.hc1`, `target_temperature.hc2` |
| `thermostat_mode` | `thermostat_mode.hc1`, `thermostat_mode.hc2` |
| `heat_cool_mode` | `heat_cool_mode.hc1`, `heat_cool_mode.hc2` |

Shared capabilities remain unchanged: `measure_temperature.outdoor`, `measure_temperature.supply`, `measure_temperature.return`, `modulation`, `system_pressure`, `heat_demand`, `working_hours`.

DHW capabilities remain unchanged: `dhw_operation_mode`, `target_temperature.dhw`, `measure_temperature.dhw`, `dhw_boost`, `dhw_charge_remaining`.

### Capability Registration & Options

After each `addCapability('measure_temperature.hc1')`, call `setCapabilityOptions()` to set display properties:

```typescript
await this.addCapability('measure_temperature.hc1');
await this.setCapabilityOptions('measure_temperature.hc1', {
  title: { en: 'Temperature HC1' },
});
await this.addCapability('measure_temperature.hc2');
await this.setCapabilityOptions('measure_temperature.hc2', {
  title: { en: 'Temperature HC2' },
});
```

Without `setCapabilityOptions()`, dynamically added sub-channels display with no title, no units, and no icon.

### HC_LIST Discovery (Pairing Time Only)

Query `HC_LIST` (`/resource/heatingCircuits`) **once during pairing** and store the result in `device.store.heatingCircuits` (e.g., `['hc1', 'hc2']`). At sync time, iterate stored circuit IDs — no runtime discovery, no fallback logic during polling.

**Fallback during pairing only**: If HC_LIST returns 404/error, default to `['hc1']`.

The exact response format of `/resource/heatingCircuits` is unknown. Implementation must handle common Bosch API response patterns and extract circuit IDs.

### Flow Card Design

Flow action/trigger/condition cards that target a heating circuit get a **"Circuit" `dropdown` argument** with static values:

```json
{
  "type": "dropdown",
  "name": "circuit",
  "title": { "en": "Heating Circuit" },
  "values": [
    { "id": "hc1", "title": { "en": "Circuit 1" } },
    { "id": "hc2", "title": { "en": "Circuit 2" } }
  ]
}
```

**Run listeners** read `args.circuit` to determine which endpoint to call. The `registerRunListener` pattern from SDK v3 (registered in the driver's `onInit()`) passes `args` through to the device method.

**Breaking change:** Adding a required `circuit` argument to existing flow cards invalidates existing flows using those cards. Users with existing flows will need to re-create them. This should be documented in the changelog.

### Migration Strategy

The codebase already has a working `addCapability`/`removeCapability` migration pattern in `onOAuth2Init()` (used for `dhw_boost`, `measure_temperature.supply`, etc.). Extend this same pattern:

**Safe migration order — add first, copy value, then remove:**

```typescript
// In onOAuth2Init(), after existing migration block:
if (this.hasCapability('measure_temperature') && !this.hasCapability('measure_temperature.hc1')) {
  // 1. Add new sub-channel
  await this.addCapability('measure_temperature.hc1');
  await this.setCapabilityOptions('measure_temperature.hc1', {
    title: { en: 'Temperature HC1' },
  });
  // 2. Copy current value
  const currentVal = this.getCapabilityValue('measure_temperature');
  if (currentVal !== null) {
    await this.setCapabilityValue('measure_temperature.hc1', currentVal);
  }
  // 3. Remove old flat capability
  await this.removeCapability('measure_temperature');
}
// Repeat for target_temperature, thermostat_mode, heat_cool_mode
```

**Migration is idempotent:** Checks `hasCapability()` before acting. If interrupted, next init retries cleanly. Store `circuitIds` in device store as migration-complete indicator.

**Important ordering:** Migration must complete before `registerCapabilityListener()` calls and before `syncDeviceState()` starts, because listeners must target the migrated sub-channel names.

### API Call Impact

Fetching data for N circuits means N sets of HC endpoint calls per sync cycle. For 2 circuits at 60s intervals, this roughly doubles the HC-related API calls (~6 extra calls). Shared data (DHW, heat sources, system) is fetched once regardless.

**Future optimization (out of scope):** The existing `bulk()` method in HomeComApi could fetch all circuit data in a single HTTP round-trip.

## System-Wide Impact

- **Interaction graph**: `onOAuth2Init()` runs migration -> reads circuit list from store -> registers sub-channel capability listeners -> starts polling. `syncDeviceState()` iterates circuits and maps data to sub-channel capabilities. Flow card handlers read `args.circuit` to determine which endpoint to call.
- **Error propagation**: If a specific circuit returns API errors, only that circuit's capabilities show stale data. Other circuits and shared data continue updating.
- **State lifecycle risks**: `addCapability()`/`removeCapability()` are safe to retry (check `hasCapability()` first). If migration is interrupted, next init retries.
- **API surface parity**: Flow cards gain a circuit dropdown argument — this is additive but **breaks existing flows** that reference the old argument-less cards.

### Edge Cases

- **Single-circuit system**: HC_LIST returns only `['hc1']` → only hc1 sub-channels are added. Works identically to current behavior except capabilities have `.hc1` suffix.
- **HC_LIST returns empty/error during pairing**: Fall back to `['hc1']`.
- **Circuit removed from boiler after pairing**: The stored circuit's capabilities remain but show stale data. User must re-pair to update circuit list. Acceptable for MVP.
- **Existing device with no `heatingCircuits` in store**: Migration sets `heatingCircuits: ['hc1']` and remaps flat capabilities.

## Acceptance Criteria

### Functional Requirements

- [x] During pairing, discover available heating circuits via `HC_LIST` and store in device store
- [x] Register per-circuit sub-channel capabilities (`measure_temperature.hc1`, etc.) with proper `capabilityOptions` (titles)
- [x] Each circuit's capabilities read from and write to the correct API endpoints
- [x] Flow action cards (set temperature, set mode) have a "Circuit" dropdown argument
- [x] Flow trigger cards (temperature changed, mode changed) have a "Circuit" dropdown argument
- [x] Flow condition cards have a "Circuit" dropdown argument where applicable
- [x] If `HC_LIST` is unavailable during pairing, fall back to `['hc1']`
- [x] Existing devices migrate: flat HC capabilities → `.hc1` sub-channels (add first, copy value, then remove)
- [x] Shared capabilities (outdoor temp, supply/return, modulation, pressure, heat demand, working hours) remain unchanged
- [x] DHW capabilities remain unchanged (hardcoded dhw1)

### Non-Functional Requirements

- [x] Migration is idempotent — safe to retry on interrupted init
- [x] Endpoint parameterization is clean and centralized
- [ ] Breaking change documented in changelog: existing HC flows need re-creation

## Implementation Plan

### Phase 1: API + Data Layer

**Foundation — everything else depends on this.**

**Files:**
- `lib/utils/constants.ts` — Add function `getHcEndpoint(circuitId: string, property: string): string` returning `/resource/heatingCircuits/${circuitId}/${property}`. Keep existing `ENDPOINTS.HC_*` constants calling `getHcEndpoint('hc1', ...)` for backward compatibility during transition.
- `lib/api/HomeComApi.ts` — Add `getHeatingCircuitList(gatewayId: string): Promise<string[]>` method that calls `HC_LIST` and extracts circuit IDs. Update `getK40Data()` to accept `circuitId` parameter. Update `setHcRoomSetpoint()` to accept `circuitId`.
- `lib/api/models/index.ts` — Add type for HC_LIST response if needed.

### Phase 2: Device + Capabilities + Migration

**Per-circuit capabilities, sync, write operations, and migration — all in one phase because they're inseparable.**

**Files:**
- `drivers/k30-k40/driver.compose.json` — Add sub-channel capability definitions for `.hc1` and `.hc2` variants with `capabilitiesOptions` (titles, units).
- `.homeycompose/capabilities/` — Define new sub-channel capability entries if needed by Homey Compose.
- `drivers/k30-k40/device.ts`:
  - In `onOAuth2Init()`: Run migration (add `.hc1` sub-channels, copy values, remove flat capabilities). Read `heatingCircuits` from store (default `['hc1']`). For each stored circuit, ensure sub-channel capabilities exist via `addCapability()` + `setCapabilityOptions()`. Register capability listeners for sub-channel names. **Order: migration → capability registration → listener registration → start polling.**
  - In `syncDeviceState()`: Iterate stored circuit IDs. For each circuit, map API data to sub-channel capabilities (`measure_temperature.${circuitId}`, etc.).
  - In `onThermostatModeChanged()` and `onTargetTemperatureChanged()`: Parse circuit ID from the capability sub-channel name (e.g., `thermostat_mode.hc1` → `hc1`) and pass to parameterized API methods.
- `drivers/k30-k40/driver.ts` — In `list_devices` pairing handler: call `getHeatingCircuitList()` per gateway. Store discovered circuit IDs in device store as `heatingCircuits`.

### Phase 3: Flow Cards

**Add circuit dropdown to HC-related flow triggers, actions, and conditions.**

**Files:**
- `drivers/k30-k40/driver.compose.json` — Add `circuit` dropdown argument (type: `dropdown`, values: hc1/hc2) to HC-related flow card definitions.
- `drivers/k30-k40/driver.ts` — Update `registerRunListener` callbacks to read `args.circuit` and pass to device methods. Update trigger card `trigger()` calls to include circuit in state for filtering.

## Dependencies & Risks

| Risk | Impact | Mitigation |
|---|---|---|
| Unknown HC_LIST response format | Blocks circuit discovery | Flexible parsing + fallback to `['hc1']`. Test against real Bosch API. |
| Existing flows break on upgrade | Users must re-create HC flows | Document clearly in changelog. Migration preserves device data, not flow cards. |
| `setCapabilityOptions()` missing | Sub-channels display without titles | Explicit in implementation plan — call after every `addCapability()`. |
| Migration interrupted mid-way | Inconsistent capability state | Idempotent migration checks `hasCapability()` before acting. |
| API rate limits with 2x HC calls | Potential throttling | Accept for MVP. Future: use `bulk()` endpoint. |

## Future Considerations

- **hc3/hc4 support** — Same pattern, add when a user actually needs it
- **DHW multi-circuit support** — Same sub-channel pattern via `DHW_LIST`
- **Bulk API endpoint** — `HomeComApi.bulk()` exists but is unused; could fetch all circuit data in one call
- **Circuit hot-detection** — Periodically re-check HC_LIST to discover added/removed circuits without re-pairing
- **Shared polling cache** — Single poll per gateway to avoid API call multiplication

## Sources & References

- **Origin brainstorm:** [docs/brainstorms/2026-03-15-multiple-heating-circuits-brainstorm.md](docs/brainstorms/2026-03-15-multiple-heating-circuits-brainstorm.md) — Key decisions: single device with sub-channels, dropdown argument on flow cards, dynamic capability registration
- GitHub Issue: [#9 - Support multiple heating circuits](https://github.com/gldrenthe89/com.bosch.homecom/issues/9)
- Key files: `lib/utils/constants.ts`, `lib/api/HomeComApi.ts`, `drivers/k30-k40/device.ts`, `drivers/k30-k40/driver.ts`
- Homey SDK v3 docs: `addCapability()`, `removeCapability()`, `setCapabilityOptions()` — [Breaking Changes Guide](https://apps.developer.homey.app/guides/how-to-breaking-changes)
- Homey SDK v3 docs: Flow card arguments, `dropdown` type, `registerRunListener` — [Flow Arguments](https://apps.developer.homey.app/the-basics/flow/arguments)
- Homey SDK v3 docs: Sub-capabilities — [Capabilities: Sub-capabilities](https://apps.developer.homey.app/the-basics/devices/capabilities#sub-capabilities-using-the-same-capability-more-than-once)
- `HC_LIST` endpoint: `/resource/heatingCircuits` (defined in constants but never called)
