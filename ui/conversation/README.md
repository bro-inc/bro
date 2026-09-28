# Voice harness — turn-taking design

`ui/conversation` is the always-on-listening voice test harness: no wake word, no push-to-talk,
just talk and it replies. This doc explains the turn-taking decisions in `main.js` that aren't
obvious from reading the code cold — why Deepgram's own endpointing isn't enough on its own, why
`QUIET_MS` exists and now plays two different roles depending on mode, what we measured about
latency across different agent configurations, and how interruption (barge-in) works.

## Why Deepgram's own endpointing isn't enough on its own

Deepgram's endpointing (`endpointing=500` in `server.js`'s `/stt` proxy) is genuinely smarter than
a flat timer: it's informed by the acoustic signal itself (prosody, intonation) and the ASR model's
own linguistic sense of whether an utterance sounds complete — not just "500ms of silence passed."
That's real capability a fixed timer can't replicate: it can tell "still forming a thought" apart
from "done talking," because it's reasoning over the shape of what was said, not just counting time.

The problem is that capability comes with **unpredictable timing we don't control**. Confirmed
directly, live: `is_final`/`speech_final` sometimes arrived several seconds after a genuine pause,
and in some cases Deepgram simply never sent `speech_final` at all for a segment (background noise
right after real speech appears to be able to break its own endpointing). Gating every checkpoint on
that decision meant our actual reaction time to "the person stopped talking" was "however long
Deepgram's model takes to decide," not a number we could reason about or tune.

## Why `QUIET_MS` became the default trigger

`QUIET_MS` (`main.js`) races our own fixed local clock against new words arriving, instead of
waiting on Deepgram's decision: if no new content (interim included, not just finalized text) shows
up for `QUIET_MS` milliseconds, treat whatever's been said as a real checkpoint and send it. This
trades Deepgram's contextual intelligence away for something bounded and predictable — a fast,
reliable "did anything new happen recently" signal we fully control.

The tradeoff is real, not free, and the whole point of this doc is being honest about it:

- **It's dumb by design.** A flat timer cannot distinguish an 800ms gap mid-sentence ("so I was
  thinking... _[pause]_ ...maybe we should") from an 800ms gap at a genuine sentence end ("that's
  what I think.") — to the timer, those are identical. Only the model actually deciding "is this
  utterance complete" (which is what Deepgram's endpointing does) can tell the difference.
- **Premature firing isn't harmless.** The existing speculative-commit/supersede machinery makes an
  early fire *survivable* (a superseded checkpoint just gets cancelled if you keep talking), but not
  *free* — a cancelled call is very likely still billed by DeepSeek (`callLlm` isn't a streaming
  request, so by the time our abort reaches the connection, generation has often already happened
  server-side), and talking in bursts with natural pauses can trigger a lot of these in a row.

Tuned live across this session: 700 → 1000 → 1500 → 1100 → 800 → 1000 → 1100 → 2000 → back to
**1100ms**, which is where it currently sits. There's no single right answer here — it's a genuine
speed-vs-interruption-tolerance dial, and where to set it depends on how bursty real speech actually
is in practice.

## Why we brought endpointing back as a live toggle

Lowering `QUIET_MS` for snappier single-shot replies directly reintroduced the problem endpointing
mode is good at avoiding: talking with natural mid-sentence pauses caused rapid, repeated
supersession, since a flat timer can't tell a thinking-pause from a done-talking-pause. Rather than
pick one approach and argue about it, `index.html` has an **"Endpointing mode"** checkbox
(`isEndpointingMode()` in `main.js`) that switches the trigger live, so the two approaches can be
A/B compared directly in the same session:

- **Default (unchecked):** `QUIET_MS` is the primary trigger, exactly as described above.
- **Endpointing mode (checked):** a checkpoint fires the instant Deepgram itself marks a segment
  `is_final` — the original, pre-`QUIET_MS` design. `QUIET_MS` is still armed underneath, but now
  purely as a **fallback safety net** for the confirmed failure mode where Deepgram never sends
  another `is_final` for trailing leftover content — not the primary signal in this mode. Both roles
  currently share the same `1100ms` value for simplicity, even though conceptually one is "how fast
  do we react" and the other is "how long do we wait before giving up on Deepgram ever finalizing."

## What we measured: plain vs. full agent — a real, large latency gap

Using `agent.js`'s existing `plainChat` (exposed here via a **"Plain mode"** checkbox → `/chat-test`
— no system prompt beyond a minimal line, no memory, no tools, no threads) versus the full main
agent (`mainAgentTurn` — full system prompt, tool definitions, memory/history), the same voice
pipeline produces very different latency profiles:

| | typical range | avg |
|---|---|---|
| Full agent, real conversation | 1.2s – 3.7s | ~2.4s |
| Full agent, isolated/ambiguous input | 1.3s – 20.2s(!) | up to ~8s |
| Plain mode (`/chat-test`) | 1.0s – 3.9s | ~1.8s |

The full agent's worst cases weren't caused by thread/tool dispatch itself — they came from the
model's own reasoning length ballooning on **ambiguous, low-context input** (e.g. deciding whether a
one-line utterance like "lol true" was even directed at it produced a 3,800-completion-token,
20-second internal debate in one measured case). Clear, unambiguous input stayed fast regardless of
which agent handled it. This is something we'll need to keep iterating on — the gap between "plain
reply" and "full capability" latency is large enough that it's worth exploring a lighter first-pass
triage before invoking the full tool-capable agent, rather than always paying the full cost.

## Interruption (barge-in)

Real-time interruption required reversing an intentional design choice: the mic pipeline used to
send **silence** to Deepgram while the assistant was talking, specifically to stop the assistant
from ever hearing its own voice (same reasoning `BroBackgroundService.kt`'s `ttsMuted` still uses on
Android). That made barge-in impossible — Deepgram never got audio to transcribe an interruption
from in the first place.

Now the mic pipeline (`startConvoMic`) sends real audio continuously, including during playback,
with `echoCancellation`/`noiseSuppression`/`autoGainControl` explicitly enabled — leaning on the
browser's own acoustic echo cancellation to keep the assistant's own voice from being mistaken for
the user talking. This is a **real, imperfect tradeoff**, not a guarantee: a laptop's built-in mic
and speakers picking each other up will do worse than a headset with physically separated mic and
output.

`interruptSpeaking()` fires from `handleSttMessage` the moment real speech (interim included) arrives
while `assistantSpeaking` is true: it pauses the active `<audio>` element and aborts the TTS
fetch/promise chain. That abort is load-bearing, not cosmetic — `speakStreamed`/`speakBuffered`'s own
`playbackEnded` promise only resolves on an `ended`/`error` event by default, and a manual
`audio.pause()` never fires either one; without an explicit `signal.addEventListener("abort", ...)`
listener wired into that promise, an interruption would leave `sayAndWait`'s `await speak(...)`
hanging forever. Whatever you were saying flows straight into the normal turn-taking pipeline right
after — no special-casing needed, since `beginListening()` already reset per-exchange state back
when the interrupted reply first started playing, not when it was cut off.

## Removed: the LLM-side "is this even for me" check

On the real phone app, "is this directed at me" is answered by hardware — proximity sensing, is the
phone actually being held up — never by asking the model to guess from content alone. This harness
has no such physical signal, so it originally substituted an LLM judgment call
(`directednessCheckNeeded` / the `NOT_FOR_ME` sentinel) in its place.

Measured directly, this was a net loss for this specific harness: turned on, it added multi-second
reasoning spirals on ambiguous short input (see the latency table above); turned off entirely as an
experiment, the model didn't just answer more readily on the same ambiguous input — it committed to
real, undesired actions instead (one measured run spawned an actual background thread on a one-line
ambiguous message it would otherwise have declined). Since every checkpoint in this harness only
ever fires from a real, deliberate utterance during an actively running session — never ambient room
audio the way a real always-on phone would pick up — `directednessCheckNeeded` is now always sent as
`false`. The `NOT_FOR_ME` handling code stays in place regardless, since the model can still emit it
unprompted even without being asked (confirmed directly — it has); this just stops it from being the
default instinct on ambiguous input.

## Open questions / next iteration

- `QUIET_MS` is one number doing two conceptually different jobs (primary trigger vs. endpointing
  fallback) — they currently share a value by coincidence, not because they should always match.
- The plain-vs-full latency gap suggests room for a cheaper first-pass step before committing to the
  full agent's system prompt/tools/memory on every turn.
- Barge-in's reliance on browser AEC is untested across different mic/speaker setups — worth
  tightening the interrupt condition (e.g. requiring sustained content, not a single interim blip)
  if it proves too trigger-happy on real hardware.
