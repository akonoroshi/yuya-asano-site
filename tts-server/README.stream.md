# Dev-only English speech stream

Build the optional sidecar with `docker build -f Dockerfile.stream .` from
`tts-server`. Run one replica on the dev network with a 2 GiB memory limit,
the base gateway's read-only voices and lexicon mounted at `/config`, and a
writable persistent volume mounted at `/models`. Set `TTS_SERVER_TOKEN`
and `TTS_BASE_EN_FINGERPRINT` from the base gateway's English health entry.
The sidecar downloads about 326 MB of pinned and checksum-verified assets
on first startup. `STREAM_ORT_THREADS` defaults to 2.

`POST /v1/speech/stream` accepts the base gateway's English request.
`X-Voice-Fingerprint` carries the configured base fingerprint used for
request compatibility. `X-Stream-Voice-Fingerprint` identifies the distinct
ONNX voice path. Its fixed-normalization vocoder was fine-tuned from the
stock model. The stock af_heart conditioning, English pronunciation lexicon,
and sentence-level text and prosody path are retained. No production
fingerprint or curated recording is changed by this sidecar.

Each response frame starts with an unsigned 32-bit little-endian byte
count followed by that many bytes of signed 16-bit little-endian mono
PCM at 24,000 Hz. A zero byte count marks successful completion. An EOF
without that marker can occur on a synthesis or transport failure, including
English input beyond the sidecar's 510-phoneme limit. The base MP3 endpoint
remains the fallback and serves Japanese.
