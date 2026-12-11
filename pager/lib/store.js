/**
 * What a device keeps across restarts: the agent it last selected and the
 * alerts it has not acknowledged, one owner-only JSON file per device under
 * the plugin's state directory. Each change is written whole, through a
 * temporary file and a rename, so a crash leaves the old file or the new
 * one and never half of either.
 *
 * Alerts carry an agent's message, which the agent's session holds anyway.
 * Audio and transcripts are never written here.
 *
 * `stateDirectory` is the host's `PluginStateDirectory`, asked per write
 * (`prepare()` creates it owner-only and answers its path). Without one
 * (`stratus run`) the state lives in memory and says so once.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const isAlert = (value) => typeof value === 'object' && value !== null
  && typeof value.alertId === 'string' && typeof value.agentId === 'string'
  && typeof value.title === 'string' && typeof value.body === 'string'
  && typeof value.at === 'string';

export const createDeviceStore = ({ stateDirectory, queueLimit, warn = () => {} }) => {
  const dir = () => (stateDirectory ? join(stateDirectory.prepare(), 'devices') : undefined);
  const states = new Map();
  const chains = new Map();
  let warnedMemory = false;

  const pathFor = (deviceId) => join(dir(), `${deviceId}.json`);

  const load = async (deviceId) => {
    const known = states.get(deviceId);
    if (known) return known;
    let state = { activeAgentId: undefined, alerts: [] };
    if (stateDirectory) {
      try {
        const raw = JSON.parse(await readFile(pathFor(deviceId), 'utf8'));
        state = {
          activeAgentId: typeof raw.activeAgentId === 'string' ? raw.activeAgentId : undefined,
          alerts: Array.isArray(raw.alerts) ? raw.alerts.filter(isAlert) : [],
        };
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          warn(`pager: ${deviceId}'s saved state could not be read, so it starts empty: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    } else if (!warnedMemory) {
      warnedMemory = true;
      warn('pager: this host gives the plugin no state directory, so queued alerts last only until it stops.');
    }
    states.set(deviceId, state);
    return state;
  };

  const save = async (deviceId, state) => {
    if (!stateDirectory) return;
    await mkdir(dir(), { recursive: true, mode: 0o700 });
    const target = pathFor(deviceId);
    const temporary = `${target}.${process.pid}.tmp`;
    await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, target);
  };

  /** Runs `change(state)` for one device, one change at a time, and saves what it left. */
  const update = (deviceId, change) => {
    const previous = chains.get(deviceId) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(async () => {
      const state = await load(deviceId);
      const result = change(state);
      await save(deviceId, state);
      return result;
    });
    chains.set(deviceId, next);
    return next;
  };

  return {
    /** The device's saved state; read-only by convention. */
    get: (deviceId) => (chains.get(deviceId) ?? Promise.resolve()).catch(() => {}).then(() => load(deviceId)),
    setActiveAgent: (deviceId, agentId) => update(deviceId, (state) => {
      state.activeAgentId = agentId;
    }),
    /**
     * Queues an alert, oldest dropped past the limit. Resolves with the
     * alerts dropped to make room.
     */
    enqueue: (deviceId, alert) => update(deviceId, (state) => {
      state.alerts.push(alert);
      const over = Math.max(0, state.alerts.length - queueLimit);
      return over > 0 ? state.alerts.splice(0, over) : [];
    }),
    /** Drops an acknowledged alert. Resolves true when it was queued. */
    acknowledge: (deviceId, alertId) => update(deviceId, (state) => {
      const before = state.alerts.length;
      state.alerts = state.alerts.filter((alert) => alert.alertId !== alertId);
      return state.alerts.length !== before;
    }),
    /** Waits for every pending write. */
    settle: () => Promise.allSettled([...chains.values()]),
  };
};
