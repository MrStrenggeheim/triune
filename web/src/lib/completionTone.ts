// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
let audio: AudioContext | undefined;

function context() {
  if (!audio || audio.state === "closed") audio = new AudioContext();
  return audio;
}

/** Unlock audio on a user gesture so a later completion can sound while minimized. */
export function prepareCompletionTone(): void {
  try {
    const ctx = context();
    if (ctx.state === "suspended") void ctx.resume().catch(() => {});
  } catch {
    // Playback reports failure if this environment cannot start audio.
  }
}

export async function playCompletionTone(canStart?: () => Promise<boolean>): Promise<boolean> {
  try {
    const ctx = context();
    if (ctx.state !== "running") {
      // Some browsers leave resume() pending indefinitely without activation.
      const resumed = await new Promise<boolean>((resolve) => {
        const timeout = window.setTimeout(() => resolve(false), 350);
        void ctx.resume().then(
          () => {
            window.clearTimeout(timeout);
            resolve(true);
          },
          () => {
            window.clearTimeout(timeout);
            resolve(false);
          },
        );
      });
      if (!resumed) return false;
    }
    if ((canStart && !(await canStart())) || ctx.state !== "running") return false;
    const wave = ctx.createOscillator();
    const volume = ctx.createGain();
    const start = ctx.currentTime;
    wave.type = "sine";
    wave.frequency.setValueAtTime(523.25, start);
    volume.gain.setValueAtTime(0.0001, start);
    volume.gain.exponentialRampToValueAtTime(0.12, start + 0.018);
    volume.gain.exponentialRampToValueAtTime(0.0001, start + 0.31);
    wave.connect(volume);
    volume.connect(ctx.destination);
    wave.onended = () => {
      wave.disconnect();
      volume.disconnect();
    };
    wave.start(start);
    wave.stop(start + 0.32);
    return true;
  } catch {
    return false;
  }
}
