/* edzanelli.com's own floors for jitter and shimmer, on top of SeniorMinder's (Ed's ruling, 2026-12-09).

   SeniorMinder holds every reading to its own evidence floor (vendor/seniorminder/packages/voice/src/ReliabilityFloors.js,
   FLOORS), set for a box that hears short check-in answers: jitter and shimmer need 216 glottal periods, the most
   that 90 % of its live clips with 5 s of speech or more reach. The vendored code stays exactly SeniorMinder's. This
   site asks for a read of 20 s or more, so it can ask more of these two: the floors the alternating split-half gives
   on SeniorMinder's 1,369 live-speech clips (even and odd 0.5 s chunks; every pair of halves of a recording with at
   least this much evidence agrees within ±0.01 jitter and ±0.03 shimmer, 19 of 653 and 10 of 656 recordings above
   them). A normal 20 s read clears both: the 20 s LibriVox reading in test/fixtures/voice-live has 921 periods, and
   real-microphone reads on the Voice lab 1,153 (15.8 s of speech) and 1,377 (19.6 s).

   Every measureVoice result the pages show goes through withSiteFloors: the Voice page's worker and the lab's (whose
   tuners and checks read the same results), so the lab and the Voice page never disagree on what is recorded. */

export const SITE_FLOORS = Object.freeze({
  "voiceQuality.jitter": Object.freeze({ evidence: "glottalPeriods", min: 431 }),
  "voiceQuality.shimmer": Object.freeze({ evidence: "glottalPeriods", min: 813 }),
});

/* measureVoice's result with each site floor applied: a reading whose evidence is under its site floor becomes null
   and gets a floored entry in measureVoice's own shape ({ metric, evidence, have, need }), so the cards say what it
   needed. A reading already floored or withheld by SeniorMinder keeps its entry as it is. Pure: the result passed in
   is not changed. */
export function withSiteFloors(result) {
  if (!result || !result.metrics) return result;
  let metrics = result.metrics;
  const floored = [...(result.floored || [])];
  for (const [metric, floor] of Object.entries(SITE_FLOORS)) {
    const [group, name] = metric.split(".");
    const value = metrics[group]?.[name];
    if (value == null || floored.some((f) => f.metric === metric)) continue;
    const have = result.evidence?.[floor.evidence];
    if (Number.isFinite(have) && have >= floor.min) continue;
    if (metrics === result.metrics) metrics = { ...metrics };
    metrics[group] = { ...metrics[group], [name]: null };
    floored.push({ metric, evidence: floor.evidence, have: Number.isFinite(have) ? have : null, need: floor.min });
  }
  return metrics === result.metrics ? result : { ...result, metrics, floored };
}

/* A measureVoice that applies the site floors to what it returns. */
export const withSiteMeasure = (measureVoice) => (pcm, opts) => withSiteFloors(measureVoice(pcm, opts));
