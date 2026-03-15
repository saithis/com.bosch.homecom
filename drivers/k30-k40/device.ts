import { OAuth2Device } from 'homey-oauth2app';
import type { BoschHomeComOAuth2Client } from '../../lib/BoschHomeComOAuth2Client';
import { HomeComApi, AuthenticationError } from '../../lib/api/HomeComApi';
import { DEFAULT_POLL_INTERVAL, ENDPOINTS, getHcEndpoint } from '../../lib/utils/constants';
import { addDebugLogEntry, sanitizeErrorMessage } from '../../lib/utils/DebugLog';

// Sentinel value for "open sensor" (no sensor connected)
const OPEN_SENSOR_VALUE = -32768;

// Threshold for system pressure low alarm (bar)
const SYSTEM_PRESSURE_LOW_THRESHOLD = 1.0;

interface K30K40Driver {
  systemPressureLowTrigger: { trigger: (device: K30K40Device, tokens: Record<string, unknown>) => Promise<void> };
  temperatureChangedTrigger: { trigger: (device: K30K40Device, tokens: Record<string, unknown>, state: Record<string, unknown>) => Promise<void> };
  thermostatModeChangedTrigger: { trigger: (device: K30K40Device, tokens: Record<string, unknown>, state: Record<string, unknown>) => Promise<void> };
  heatCoolModeChangedTrigger: { trigger: (device: K30K40Device, tokens: Record<string, unknown>, state: Record<string, unknown>) => Promise<void> };
}

interface BoschHomeComApp {
  getDebugLogFn(): (level: 'info' | 'warn' | 'error', message: string) => void;
}

class K30K40Device extends OAuth2Device<BoschHomeComOAuth2Client> {
  public api!: HomeComApi;
  public gatewayId!: string;
  public heatingCircuits!: string[];
  private pollInterval: NodeJS.Timeout | null = null;
  private previousSystemPressure: number | null = null;
  private isSyncing: boolean = false;
  private isUpdatingFromSync: boolean = false;

  async onOAuth2Init(): Promise<void> {
    const app = this.homey.app as unknown as BoschHomeComApp;
    this.api = new HomeComApi(this.oAuth2Client, app.getDebugLogFn());
    this.gatewayId = this.getStoreValue('gatewayId') as string;
    this.heatingCircuits = (this.getStoreValue('heatingCircuits') as string[] | null) || ['hc1'];

    // === Migration: flat HC capabilities → .hc1 sub-channels ===
    await this.migrateHeatingCircuitCapabilities();

    // Add new capabilities if not present (for devices paired before this update)
    const newCapabilities = [
      'dhw_boost',
      'measure_temperature.supply',
      'measure_temperature.return',
      'modulation',
      'system_pressure',
      'heat_demand',
      'working_hours',
      'dhw_charge_remaining',
    ];
    for (const cap of newCapabilities) {
      if (!this.hasCapability(cap)) {
        await this.addCapability(cap).catch((err: Error) => {
          this.error(err);
          addDebugLogEntry(this.homey, 'warn', `[DEVICE] Failed to add capability "${cap}": ${err.message}`);
        });
      }
    }

    // Ensure per-circuit capabilities exist for all discovered circuits
    await this.ensureCircuitCapabilities();

    // Remove deprecated capabilities
    const deprecatedCapabilities = ['measure_humidity', 'alarm_generic.away'];
    for (const cap of deprecatedCapabilities) {
      if (this.hasCapability(cap)) {
        await this.removeCapability(cap).catch((err: Error) => {
          this.error(err);
          addDebugLogEntry(this.homey, 'warn', `[DEVICE] Failed to remove capability "${cap}": ${err.message}`);
        });
      }
    }

    // Register capability listeners for each heating circuit
    for (const circuitId of this.heatingCircuits) {
      const thermostatCap = `thermostat_mode.${circuitId}`;
      const targetTempCap = `target_temperature.${circuitId}`;
      if (this.hasCapability(thermostatCap)) {
        this.registerCapabilityListener<string>(thermostatCap, (value) => this.onThermostatModeChanged(value, circuitId));
      }
      if (this.hasCapability(targetTempCap)) {
        this.registerCapabilityListener<number>(targetTempCap, (value) => this.onTargetTemperatureChanged(value, circuitId));
      }
    }

    // Register DHW capability listeners
    this.registerCapabilityListener<string>('dhw_operation_mode', this.onDhwModeChanged.bind(this));
    this.registerCapabilityListener<number>('target_temperature.dhw', this.onDhwTemperatureChanged.bind(this));
    this.registerCapabilityListener<boolean>('dhw_boost', this.onDhwBoostChanged.bind(this));

    // Initial sync
    await this.syncDeviceState();

    // Start polling
    this.startPolling();
  }

  /**
   * Migrate flat HC capabilities to .hc1 sub-channels (for devices paired before multi-circuit support)
   */
  private async migrateHeatingCircuitCapabilities(): Promise<void> {
    const migrations: Array<{ from: string; to: string }> = [
      { from: 'measure_temperature', to: 'measure_temperature.hc1' },
      { from: 'target_temperature', to: 'target_temperature.hc1' },
      { from: 'thermostat_mode', to: 'thermostat_mode.hc1' },
      { from: 'heat_cool_mode', to: 'heat_cool_mode.hc1' },
    ];

    for (const { from, to } of migrations) {
      if (this.hasCapability(from) && !this.hasCapability(to)) {
        // 1. Add new sub-channel
        await this.addCapability(to).catch((err: Error) => {
          this.error(err);
          addDebugLogEntry(this.homey, 'warn', `[DEVICE] Failed to add capability "${to}": ${err.message}`);
        });
        // 2. Copy current value
        const currentVal = this.getCapabilityValue(from);
        if (currentVal !== null && currentVal !== undefined) {
          await this.setCapabilityValue(to, currentVal).catch(this.error);
        }
        // 3. Remove old flat capability
        await this.removeCapability(from).catch((err: Error) => {
          this.error(err);
          addDebugLogEntry(this.homey, 'warn', `[DEVICE] Failed to remove capability "${from}": ${err.message}`);
        });
        this.log(`[MIGRATION] Migrated ${from} → ${to}`);
      }
    }

    // Store heatingCircuits if not set
    if (!this.getStoreValue('heatingCircuits')) {
      await this.setStoreValue('heatingCircuits', this.heatingCircuits);
    }
  }

  /**
   * Ensure sub-channel capabilities exist for all discovered heating circuits
   */
  private async ensureCircuitCapabilities(): Promise<void> {
    const perCircuitCapabilities = [
      'thermostat_mode',
      'target_temperature',
      'measure_temperature',
      'heat_cool_mode',
    ];

    for (const circuitId of this.heatingCircuits) {
      for (const baseCap of perCircuitCapabilities) {
        const cap = `${baseCap}.${circuitId}`;
        if (!this.hasCapability(cap)) {
          await this.addCapability(cap).catch((err: Error) => {
            this.error(err);
            addDebugLogEntry(this.homey, 'warn', `[DEVICE] Failed to add capability "${cap}": ${err.message}`);
          });
        }
      }
    }
  }

  async onOAuth2Deleted(): Promise<void> {
    this.stopPolling();
  }

  private startPolling(): void {
    const interval = (this.getSetting('poll_interval') as number) || DEFAULT_POLL_INTERVAL;
    this.pollInterval = setInterval(() => {
      this.syncDeviceState().catch(this.error);
    }, interval);
  }

  private stopPolling(): void {
    if (this.pollInterval) {
      clearInterval(this.pollInterval);
      this.pollInterval = null;
    }
  }

  /**
   * Check if a sensor value is valid (not an "open sensor" sentinel)
   */
  private isValidSensorValue(value: number | undefined): boolean {
    return value !== undefined && value !== OPEN_SENSOR_VALUE;
  }

  /**
   * Map K30/K40 operation mode to Homey thermostat_mode
   */
  private mapOperationModeToHomey(operationMode: string): string {
    const modeMap: Record<string, string> = {
      manual: 'heat',
      auto: 'auto',
      off: 'off',
    };
    return modeMap[operationMode] || 'auto';
  }

  /**
   * Map Homey thermostat_mode to K30/K40 operation mode
   */
  private mapHomeyModeToOperation(homeyMode: string): string {
    const modeMap: Record<string, string> = {
      heat: 'manual',
      auto: 'auto',
      off: 'manual',
    };
    return modeMap[homeyMode] || 'auto';
  }

  private ensureValidToken(): void {
    const token = this.oAuth2Client.getToken();
    if (!token?.access_token) {
      this.log('[AUTH] No access token available');
      addDebugLogEntry(this.homey, 'error', '[AUTH] No access token available');
      throw new AuthenticationError('No access token available');
    }

    if (!token.refresh_token) {
      this.log('[AUTH] WARNING: No refresh token available — cannot refresh when expired');
      addDebugLogEntry(this.homey, 'warn', '[AUTH] No refresh token available — cannot refresh when expired');
    }
  }

  private async syncDeviceState(): Promise<void> {
    if (this.isSyncing) {
      this.log(`[SYNC] syncDeviceState SKIPPED (already syncing)`);
      return;
    }

    this.isSyncing = true;
    this.isUpdatingFromSync = true;
    this.log(`[SYNC] syncDeviceState STARTED (isUpdatingFromSync=true)`);
    try {
      this.ensureValidToken();
      const data = await this.api.getK40Data(this.gatewayId, this.heatingCircuits);
      this.log(`[SYNC] Got data from API: dhwCircuits=${!!data.dhwCircuits}, heatingCircuits=${data.heatingCircuits?.length || 0}`);
      const driver = this.driver as unknown as K30K40Driver;

      // Update heating circuit data for each circuit
      for (let i = 0; i < this.heatingCircuits.length; i++) {
        const circuitId = this.heatingCircuits[i];
        const hc = data.heatingCircuits?.[i];
        if (!hc) continue;

        if (this.isValidSensorValue(hc.roomTemperature?.value)) {
          const prevTemp = this.getCapabilityValue(`measure_temperature.${circuitId}`);
          await this.setCapabilityValue(`measure_temperature.${circuitId}`, hc.roomTemperature!.value).catch(this.error);
          if (prevTemp !== hc.roomTemperature!.value) {
            driver.temperatureChangedTrigger.trigger(this, { temperature: hc.roomTemperature!.value }, { circuitId }).catch(this.error);
          }
        }

        if (hc.heatCoolMode?.value) {
          const prevMode = this.getCapabilityValue(`heat_cool_mode.${circuitId}`);
          await this.setCapabilityValue(`heat_cool_mode.${circuitId}`, hc.heatCoolMode.value).catch(this.error);
          if (prevMode !== hc.heatCoolMode.value) {
            driver.heatCoolModeChangedTrigger.trigger(this, { mode: hc.heatCoolMode.value }, { circuitId }).catch(this.error);
          }
        }

        if (hc.currentRoomSetpoint?.value !== undefined) {
          await this.setCapabilityValue(`target_temperature.${circuitId}`, hc.currentRoomSetpoint.value).catch(this.error);
        } else if (hc.manualRoomSetpoint?.value !== undefined) {
          await this.setCapabilityValue(`target_temperature.${circuitId}`, hc.manualRoomSetpoint.value).catch(this.error);
        }

        if (hc.operationMode?.value) {
          const homeyMode = this.mapOperationModeToHomey(hc.operationMode.value);
          const prevMode = this.getCapabilityValue(`thermostat_mode.${circuitId}`);
          await this.setCapabilityValue(`thermostat_mode.${circuitId}`, homeyMode).catch(this.error);
          if (prevMode !== homeyMode) {
            driver.thermostatModeChangedTrigger.trigger(this, { mode: homeyMode }, { circuitId }).catch(this.error);
          }
        }
      }

      // Update DHW data
      if (data.dhwCircuits?.[0]) {
        const dhw = data.dhwCircuits[0];

        if (dhw.operationMode?.value) {
          await this.setCapabilityValue('dhw_operation_mode', dhw.operationMode.value).catch(this.error);
        }

        if (dhw.actualTemp?.value !== undefined) {
          await this.setCapabilityValue('measure_temperature.dhw', dhw.actualTemp.value).catch(this.error);
        }

        if (dhw.temperatureLevelEco?.value !== undefined) {
          await this.setCapabilityValue('target_temperature.dhw', dhw.temperatureLevelEco.value).catch(this.error);
        } else if (dhw.currentSetpoint?.value !== undefined) {
          await this.setCapabilityValue('target_temperature.dhw', dhw.currentSetpoint.value).catch(this.error);
        }

        if (dhw.charge?.value !== undefined) {
          const isCharging = dhw.charge.value === 'start';
          await this.setCapabilityValue('dhw_boost', isCharging).catch(this.error);
        }

        if (dhw.remainingChargeTime?.value !== undefined) {
          await this.setCapabilityValue('dhw_charge_remaining', dhw.remainingChargeTime.value).catch(this.error);
        }
      }

      // Update system modes
      if (data.systemModes?.outdoorTemperature?.value !== undefined) {
        await this.setCapabilityValue('measure_temperature.outdoor', data.systemModes.outdoorTemperature.value).catch(this.error);
      }

      // Update heat source data
      if (data.heatSources?.[0]) {
        const hs = data.heatSources[0];

        if (hs.actualSupply?.value !== undefined) {
          await this.setCapabilityValue('measure_temperature.supply', hs.actualSupply.value).catch(this.error);
        }

        if (hs.actualReturn?.value !== undefined) {
          await this.setCapabilityValue('measure_temperature.return', hs.actualReturn.value).catch(this.error);
        }

        if (hs.modulation?.value !== undefined) {
          await this.setCapabilityValue('modulation', hs.modulation.value).catch(this.error);
        }

        if (hs.systemPressure?.value !== undefined) {
          const newValue = hs.systemPressure.value;
          await this.setCapabilityValue('system_pressure', newValue).catch(this.error);
          // Check for low pressure alarm (special threshold trigger - keep manual)
          if (this.previousSystemPressure !== null &&
              this.previousSystemPressure >= SYSTEM_PRESSURE_LOW_THRESHOLD &&
              newValue < SYSTEM_PRESSURE_LOW_THRESHOLD) {
            await driver.systemPressureLowTrigger.trigger(this, { pressure: newValue }).catch(this.error);
          }
          this.previousSystemPressure = newValue;
        }

        const heatDemandRaw = hs.heatDemand as unknown as { values?: string[] } | undefined;
        if (heatDemandRaw?.values !== undefined) {
          const isActive = heatDemandRaw.values.length > 0 && heatDemandRaw.values[0] !== '';
          await this.setCapabilityValue('heat_demand', isActive).catch(this.error);
        }

        if (hs.workingTime?.value !== undefined) {
          const hours = Math.round(hs.workingTime.value / 3600);
          await this.setCapabilityValue('working_hours', hours).catch(this.error);
        }
      }

      await this.setAvailable();
      this.log(`[SYNC] syncDeviceState COMPLETED`);
    } catch (error) {
      this.error('[SYNC] Failed to sync device state:', error);

      if (error instanceof AuthenticationError) {
        this.error('[SYNC] Authentication error — marking device unavailable');
        addDebugLogEntry(this.homey, 'error', '[SYNC] Authentication error — device marked unavailable');
        await this.setUnavailable('Authentication expired. Use the repair option to re-login.').catch(this.error);
      } else {
        const msg = error instanceof Error ? error.message : String(error);
        addDebugLogEntry(this.homey, 'warn', `[SYNC] Sync failed: ${sanitizeErrorMessage(msg)}`);
      }
    } finally {
      this.isUpdatingFromSync = false;
      this.isSyncing = false;
      this.log(`[SYNC] syncDeviceState FINISHED (isUpdatingFromSync=false)`);
    }
  }

  private async onThermostatModeChanged(value: string, circuitId: string = 'hc1'): Promise<void> {
    if (this.isUpdatingFromSync) {
      return;
    }

    try {
      let success = false;
      const operationModeEndpoint = getHcEndpoint(circuitId, 'operationMode');
      const manualSetpointEndpoint = getHcEndpoint(circuitId, 'manualRoomSetpoint');
      if (value === 'off') {
        success = await this.api.setEndpoint(this.gatewayId, operationModeEndpoint, 'manual');
        if (success) {
          success = await this.api.setEndpoint(this.gatewayId, manualSetpointEndpoint, 5);
        }
      } else if (value === 'heat') {
        success = await this.api.setEndpoint(this.gatewayId, operationModeEndpoint, 'manual');
      } else if (value === 'auto') {
        success = await this.api.setEndpoint(this.gatewayId, operationModeEndpoint, 'auto');
      }

      if (!success) {
        throw new Error(`Failed to set thermostat mode to ${value} for ${circuitId}`);
      }
    } catch (error) {
      if (error instanceof AuthenticationError) {
        addDebugLogEntry(this.homey, 'error', `[DEVICE] Set thermostat mode failed for ${circuitId}: authentication expired`);
        await this.setUnavailable('Authentication expired. Use the repair option to re-login.').catch(this.error);
      } else {
        addDebugLogEntry(this.homey, 'warn', `[DEVICE] Set thermostat mode to "${value}" for ${circuitId} failed`);
      }
      throw error;
    }

    await this.syncDeviceState();
  }

  private async onTargetTemperatureChanged(value: number, circuitId: string = 'hc1'): Promise<void> {
    if (this.isUpdatingFromSync) {
      return;
    }

    try {
      const success = await this.api.setHcRoomSetpoint(this.gatewayId, value, circuitId);
      if (!success) {
        throw new Error(`Failed to set target temperature to ${value} for ${circuitId}`);
      }
    } catch (error) {
      if (error instanceof AuthenticationError) {
        addDebugLogEntry(this.homey, 'error', `[DEVICE] Set target temperature failed for ${circuitId}: authentication expired`);
        await this.setUnavailable('Authentication expired. Use the repair option to re-login.').catch(this.error);
      } else {
        addDebugLogEntry(this.homey, 'warn', `[DEVICE] Set target temperature to ${value} for ${circuitId} failed`);
      }
      throw error;
    }
    await this.syncDeviceState();
  }

  private async onDhwModeChanged(value: string): Promise<void> {
    if (this.isUpdatingFromSync) {
      return;
    }

    try {
      const success = await this.api.setDhwOperationMode(this.gatewayId, value);
      if (!success) {
        throw new Error(`Failed to set DHW mode to ${value}`);
      }
    } catch (error) {
      if (error instanceof AuthenticationError) {
        addDebugLogEntry(this.homey, 'error', '[DEVICE] Set DHW mode failed: authentication expired');
        await this.setUnavailable('Authentication expired. Use the repair option to re-login.').catch(this.error);
      } else {
        addDebugLogEntry(this.homey, 'warn', `[DEVICE] Set DHW mode to "${value}" failed`);
      }
      throw error;
    }
    await this.syncDeviceState();

    const actualValue = this.getCapabilityValue('dhw_operation_mode');
    if (actualValue !== value) {
      throw new Error(`Failed to set DHW mode to ${value}`);
    }
  }

  private async onDhwTemperatureChanged(value: number): Promise<void> {
    if (this.isUpdatingFromSync) {
      return;
    }

    try {
      const success = await this.api.setDhwTemperatureLevel(this.gatewayId, 'eco', value);
      if (!success) {
        throw new Error(`Failed to set DHW temperature to ${value}`);
      }
    } catch (error) {
      if (error instanceof AuthenticationError) {
        addDebugLogEntry(this.homey, 'error', '[DEVICE] Set DHW temperature failed: authentication expired');
        await this.setUnavailable('Authentication expired. Use the repair option to re-login.').catch(this.error);
      } else {
        addDebugLogEntry(this.homey, 'warn', `[DEVICE] Set DHW temperature to ${value} failed`);
      }
      throw error;
    }
    await this.syncDeviceState();
  }

  private async onDhwBoostChanged(value: boolean): Promise<void> {
    if (this.isUpdatingFromSync) {
      return;
    }

    try {
      if (value) {
        await this.startDhwCharge();
      } else {
        await this.stopDhwCharge();
      }
    } catch (error) {
      if (error instanceof AuthenticationError) {
        addDebugLogEntry(this.homey, 'error', '[DEVICE] DHW boost toggle failed: authentication expired');
        await this.setUnavailable('Authentication expired. Use the repair option to re-login.').catch(this.error);
      } else {
        addDebugLogEntry(this.homey, 'warn', `[DEVICE] DHW boost ${value ? 'start' : 'stop'} failed`);
      }
      throw error;
    }
    await this.syncDeviceState();
  }

  async startDhwCharge(durationMinutes?: number): Promise<void> {
    this.log(`[API] startDhwCharge called with duration=${durationMinutes}`);
    if (durationMinutes !== undefined) {
      await this.api.setEndpoint(this.gatewayId, ENDPOINTS.DHW_CHARGE_DURATION, durationMinutes);
    }

    const success = await this.api.setEndpoint(this.gatewayId, ENDPOINTS.DHW_CHARGE, 'start');
    if (!success) {
      throw new Error('Failed to start DHW charge');
    }
    this.log(`[API] startDhwCharge SUCCESS`);
  }

  async stopDhwCharge(): Promise<void> {
    this.log(`[API] stopDhwCharge called`);
    const success = await this.api.setEndpoint(this.gatewayId, ENDPOINTS.DHW_CHARGE, 'stop');
    if (!success) {
      throw new Error('Failed to stop DHW charge');
    }
    this.log(`[API] stopDhwCharge SUCCESS`);
  }

  async startDhwChargeWithSettings(durationMinutes: number, temperature: number): Promise<void> {
    const durationSuccess = await this.api.setEndpoint(this.gatewayId, ENDPOINTS.DHW_CHARGE_DURATION, durationMinutes);
    if (!durationSuccess) {
      throw new Error('Failed to set charge duration');
    }

    const tempSuccess = await this.api.setEndpoint(this.gatewayId, ENDPOINTS.DHW_CHARGE_SETPOINT, temperature);
    if (!tempSuccess) {
      throw new Error('Failed to set charge temperature');
    }

    const chargeSuccess = await this.api.setEndpoint(this.gatewayId, ENDPOINTS.DHW_CHARGE, 'start');
    if (!chargeSuccess) {
      throw new Error('Failed to start DHW charge');
    }
  }

  async onSettings({
    newSettings,
  }: {
    oldSettings: Record<string, unknown>;
    newSettings: Record<string, unknown>;
    changedKeys: string[];
  }): Promise<void> {
    if (newSettings.poll_interval) {
      this.stopPolling();
      this.startPolling();
    }
  }

  /**
   * Trigger a capability listener programmatically (for flow actions)
   */
  async triggerHcCapabilityAction(capability: string, value: unknown, circuitId?: string): Promise<void> {
    if (capability === 'thermostat_mode') {
      await this.onThermostatModeChanged(value as string, circuitId || 'hc1');
    } else if (capability === 'target_temperature') {
      await this.onTargetTemperatureChanged(value as number, circuitId || 'hc1');
    } else if (capability === 'dhw_operation_mode') {
      await this.onDhwModeChanged(value as string);
    } else if (capability === 'target_temperature.dhw') {
      await this.onDhwTemperatureChanged(value as number);
    } else if (capability === 'dhw_boost') {
      await this.onDhwBoostChanged(value as boolean);
    }
  }
}

module.exports = K30K40Device;
