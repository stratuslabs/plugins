// Which moments of a video to show: the first and last frame, the strongest
// scene changes, and then the widest gaps filled, so a static screen
// recording is still covered end to end. Pure, so it is tested without
// ffmpeg.

/** Two frames closer than this show the same thing. */
export const MIN_GAP_SECONDS = 0.5;

/**
 * How far before the end the last frame is taken. Seeking to the very end
 * finds no frame; a quarter second before it finds the last one at any
 * ordinary frame rate.
 */
const LAST_FRAME_LEAD_SECONDS = 0.25;

/**
 * @param {{ start: number, end: number, scenes: { time: number, score: number }[], max: number }} input
 * @returns {{ times: number[], sceneChanges: number, sceneChangesLeftOut: number }}
 */
export const pickFrames = ({ start, end, scenes, max }) => {
  const inside = scenes.filter((scene) => scene.time > start && scene.time < end);
  if (end - start < MIN_GAP_SECONDS || max < 2) {
    return { times: [start], sceneChanges: inside.length, sceneChangesLeftOut: 0 };
  }
  const last = Math.max(start + MIN_GAP_SECONDS, end - LAST_FRAME_LEAD_SECONDS);
  const times = [start, Math.min(last, end)];
  const near = (time) => times.some((kept) => Math.abs(kept - time) < MIN_GAP_SECONDS);

  // Strongest first. A change next to a frame already kept is that frame;
  // one turned away only for want of room is reported as left out.
  let leftOut = 0;
  for (const scene of [...inside].sort((a, b) => b.score - a.score || a.time - b.time)) {
    if (near(scene.time)) {
      continue;
    }
    if (times.length < max) {
      times.push(scene.time);
    } else {
      leftOut += 1;
    }
  }
  times.sort((a, b) => a - b);

  // Fill the widest gap with its midpoint until there is no room, or no gap
  // wide enough to split without showing the same moment twice.
  while (times.length < max) {
    let widest = -1;
    let at = -1;
    for (let index = 1; index < times.length; index += 1) {
      const gap = times[index] - times[index - 1];
      if (gap > widest) {
        widest = gap;
        at = index;
      }
    }
    if (widest < 2 * MIN_GAP_SECONDS) {
      break;
    }
    times.splice(at, 0, times[at - 1] + widest / 2);
  }
  return { times, sceneChanges: inside.length, sceneChangesLeftOut: leftOut };
};

/** `1:23.4`, or `1:02:05.5` past an hour: how a person reads a timestamp. */
export const formatTime = (seconds) => {
  const tenths = Math.round(seconds * 10);
  const hours = Math.floor(tenths / 36_000);
  const minutes = Math.floor((tenths % 36_000) / 600);
  const rest = (tenths % 600) / 10;
  const secondsText = rest.toFixed(1).padStart(4, '0');
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, '0')}:${secondsText}` : `${minutes}:${secondsText}`;
};
