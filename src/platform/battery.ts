// Whether this PC runs on its battery, for work nobody waits for (store/lighterLane.ts).

export interface Battery {
  readonly charging: boolean;
  addEventListener(type: "chargingchange", heard: () => void): void;
  removeEventListener(type: "chargingchange", heard: () => void): void;
}

/** This PC's battery, whose `charging` stays true for as long as it is plugged in. Null where the web view does not say
 *  (macOS and Linux): nobody can tell there, which is no reason to hold work back. */
export async function batteryOf(): Promise<Battery | null> {
  try {
    const nav = navigator as unknown as { getBattery?: () => Promise<Battery> };
    return (await nav.getBattery?.()) ?? null;
  } catch {
    return null;
  }
}
