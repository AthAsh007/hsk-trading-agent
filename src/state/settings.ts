import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { clampSettings, presetSettings } from "../config";
import type { Ceilings, Settings } from "../types";

/**
 * Runtime settings on disk. The kill switch lives here so it survives a restart.
 * Every write is clamped to the hard ceilings first.
 */
export class SettingsStore {
  private s: Settings;

  /** failSafe (mainnet): an unreadable file starts with the kill switch on. Otherwise defaults are used so the desk keeps running. */
  constructor(readonly path: string, readonly ceilings: Ceilings, defaultTargets: string[], validTargets: string[], failSafe = true) {
    mkdirSync(dirname(path), { recursive: true });
    const base = presetSettings("medium", ceilings, defaultTargets);
    let loaded: Partial<Settings> = {};
    if (existsSync(path)) {
      try {
        loaded = JSON.parse(readFileSync(path, "utf8"));
      } catch {
        // Unreadable file: fail safe. Start with the kill switch on so a human has to look.
        loaded = failSafe ? { killSwitch: true, paused: true, pauseReason: "settings file was unreadable" } : {};
      }
    }
    const merged = { ...base, ...loaded } as Settings;
    merged.targets = (merged.targets ?? []).filter((t) => validTargets.includes(t));
    if (!merged.targets.length) merged.targets = defaultTargets;
    this.s = clampSettings(merged, ceilings);
    this.save();
  }

  get(): Settings {
    return { ...this.s, targets: [...this.s.targets] };
  }

  /** Apply a change, clamp, persist. Returns the new settings and which fields were capped. */
  update(patch: Partial<Settings>): { settings: Settings; capped: string[] } {
    const wanted = { ...this.s, ...patch };
    const next = clampSettings(wanted, this.ceilings);
    const capped = Object.keys(patch).filter((k) => (wanted as any)[k] !== (next as any)[k]);
    this.s = next;
    this.save();
    return { settings: this.get(), capped };
  }

  private save(): void {
    const tmp = this.path + ".tmp";
    writeFileSync(tmp, JSON.stringify(this.s, null, 2));
    renameSync(tmp, this.path);
  }
}
