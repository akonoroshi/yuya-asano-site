"""Optional dev sidecar with full-sentence prosody and overlapping vocoder windows."""
import asyncio
import json
import os
import re
import struct
import time
from contextlib import aclosing, asynccontextmanager
from pathlib import Path

import httpx
import numpy as np
from anyio import CancelScope
from fastapi import FastAPI, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import StreamingResponse

from app import (
    CONFIG_DIR, MAX_TEXT, MAX_WAITING, SAMPLE_RATE, TOKEN,
    Voicevox, authorize, fingerprint, log, sha256_file, version,
)

MODEL_REPO = "marcosremar2/kokoro-82m-streaming-onnx"
MODEL_REVISION = "8bc34e57e9aa89edbbc9be2eb9e7ba18caa0ac99"
MODEL_FILES = {
    "config.json": "5abb01e2403b072bf03d04fde160443e209d7a0dad49a423be15196b9b43c17f",
    "front.onnx": "a6974df9fb9c2b590ede7f1de24b306efb5cd19d065e6a600fa531914571df8c",
    "generator_streaming.onnx": "e9c488dc616d8b8ad9bcc60c2b14456caef6dca5b3365a393c5ccfd069a0233a",
    "voices/af_heart.bin": "d583ccff3cdca2f7fae535cb998ac07e9fcb90f09737b9a41fa2734ec44a8f0b",
}
FIRST_FRAMES = 36
CHUNK_FRAMES = 64
STEADY_CHUNK_FRAMES = 96
CONTEXT_FRAMES = 8
SAMPLES_PER_FRAME = 300
STEADY_AFTER_SAMPLES = 3 * SAMPLE_RATE
HARMONIC_SAMPLES_PER_FRAME = 60
MAX_PHONEMES = 510


def load_model_files():
    from huggingface_hub import hf_hub_download

    model_dir = Path(os.environ.get("STREAM_MODEL_DIR", "/models")) / MODEL_REVISION
    for name, expected_hash in MODEL_FILES.items():
        path = model_dir / name
        if not path.is_file():
            hf_hub_download(MODEL_REPO, name, revision=MODEL_REVISION, local_dir=model_dir)
        if sha256_file(path) != expected_hash:
            raise RuntimeError(f"Unexpected digest for {name}")
    return model_dir


class StreamingKokoro:
    def __init__(self, base_fingerprint, cfg, lexicon):
        self.lock = asyncio.Lock()
        self.waiting = 0
        import onnxruntime as ort
        from misaki import en, espeak

        if cfg["voice"] != "af_heart":
            raise RuntimeError("Streaming sidecar requires af_heart")
        self.speed = float(cfg.get("speed", 1.0))
        self.fingerprint = base_fingerprint
        self.variant_fingerprint = fingerprint({
            "base": base_fingerprint,
            "model": MODEL_REVISION,
            "files": MODEL_FILES,
            "config": cfg,
            "lexicon": lexicon,
            "app": sha256_file(Path(__file__)),
            "versions": {p: version(p) for p in ("onnxruntime", "misaki", "spacy", "en_core_web_sm")},
        })
        self.g2p = en.G2P(trf=False, british=False, fallback=espeak.EspeakFallback(british=False), unk="")
        for word, phonemes in lexicon.items():
            for form in {word, word.lower(), word.capitalize()}:
                self.g2p.lexicon.golds[form] = phonemes

        model_dir = load_model_files()
        self.vocab = json.loads((model_dir / "config.json").read_text())["vocab"]
        self.voice = np.fromfile(model_dir / "voices/af_heart.bin", dtype="<f4").reshape(510, 1, 256)
        options = ort.SessionOptions()
        options.intra_op_num_threads = int(os.environ.get("STREAM_ORT_THREADS", "2"))
        options.inter_op_num_threads = 1
        options.add_session_config_entry("session.intra_op.allow_spinning", "0")
        self.front = ort.InferenceSession(str(model_dir / "front.onnx"), options, providers=["CPUExecutionProvider"])
        self.generator = ort.InferenceSession(
            str(model_dir / "generator_streaming.onnx"), options, providers=["CPUExecutionProvider"],
        )

    async def pcm_chunks(self, text):
        chunks = self.samples(text)
        try:
            while (samples := await run_in_threadpool(next, chunks, None)) is not None:
                if isinstance(samples, int):
                    yield samples
                    continue
                pcm = np.floor(samples * 32768)
                yield np.clip(pcm, -32768, 32767).astype("<i2").tobytes()
        finally:
            chunks.close()

    def samples(self, text):
        _, tokens = self.g2p(text)
        phonemes = "".join((t.phonemes or "") + (" " if t.whitespace else "") for t in tokens).strip()
        if len(phonemes) > MAX_PHONEMES:
            raise ValueError("Sentence exceeds full-context streaming limit")
        ids = [self.vocab[char] for char in phonemes if char in self.vocab]
        if not ids:
            return
        reference = self.voice[len(phonemes) - 1]
        x, harmonic, _ = self.front.run(None, {
            "input_ids": np.array([[0, *ids, 0]], dtype=np.int64),
            "ref_s": reference,
            "speed": np.array([self.speed], dtype=np.float32),
            "token_rate": np.ones(len(ids) + 2, dtype=np.float32),
            "token_semitones": np.zeros(len(ids) + 2, dtype=np.float32),
        })
        frame_count = x.shape[2]
        sample_count = frame_count * SAMPLES_PER_FRAME
        if not 0 < sample_count <= SAMPLE_RATE * 90:
            raise ValueError("Invalid Kokoro audio duration")
        yield sample_count
        start = 0
        while start < frame_count:
            chunk_frames = (
                FIRST_FRAMES if start == 0 else
                STEADY_CHUNK_FRAMES if start * SAMPLES_PER_FRAME >= STEADY_AFTER_SAMPLES else CHUNK_FRAMES
            )
            end = min(start + chunk_frames, frame_count)
            left = max(start - CONTEXT_FRAMES, 0)
            right = min(end + CONTEXT_FRAMES, frame_count)
            audio, = self.generator.run(None, {
                "x": x[:, :, left:right],
                "style": reference[:, :128],
                "har": harmonic[:, :, left * HARMONIC_SAMPLES_PER_FRAME:right * HARMONIC_SAMPLES_PER_FRAME + 1],
            })
            samples = audio.reshape(-1)[(start - left) * SAMPLES_PER_FRAME:(end - left) * SAMPLES_PER_FRAME]
            if samples.size != (end - start) * SAMPLES_PER_FRAME:
                raise RuntimeError("Streaming vocoder returned an unexpected sample count")
            yield samples
            start = end


WAV_HEADER = struct.Struct("<4sI8sIHHIIHH4sI")
PCM_FRAME_BYTES = SAMPLE_RATE // 10 * 2
PCM_SAMPLE_COUNT_FLAG = 0x8000_0000
VOICEVOX_SEGMENT_SECONDS = 1.5
VOICEVOX_SHORT_SECONDS = 3.35


async def decode_voicevox_wav(chunks):
    """Decode the canonical PCM WAV emitted by VOICEVOX 0.26.2."""
    pending = bytearray()
    remaining = None
    async for chunk in chunks:
        pending.extend(chunk)
        if remaining is None:
            if len(pending) < WAV_HEADER.size:
                continue
            riff, riff_size, wave_fmt, fmt_size, encoding, channels, rate, byte_rate, alignment, bits, data, size = (
                WAV_HEADER.unpack_from(pending)
            )
            if (
                (riff, wave_fmt, fmt_size, encoding, channels, rate, byte_rate, alignment, bits, data)
                != (b"RIFF", b"WAVEfmt ", 16, 1, 1, SAMPLE_RATE, SAMPLE_RATE * 2, 2, 16, b"data")
                or size <= 0 or size % 2 or riff_size != size + WAV_HEADER.size - 8
            ):
                raise ValueError("Invalid VOICEVOX WAV header")
            del pending[:WAV_HEADER.size]
            remaining = size
        if len(pending) > remaining:
            raise ValueError("VOICEVOX WAV exceeded its declared size")
        # An HTTP chunk can end halfway through a PCM sample.
        aligned = len(pending) & ~1
        if aligned:
            yield bytes(pending[:aligned])
            remaining -= aligned
            del pending[:aligned]
    if remaining != 0:
        raise ValueError("Incomplete VOICEVOX WAV")


def voicevox_synthesis_route(query):
    """Avoid the segmented decoder overhead when the whole query is short."""
    phoneme_seconds = 0.0
    for phrase in query["accent_phrases"]:
        moras = phrase["moras"]
        pause = phrase.get("pause_mora")
        if pause:
            moras = [*moras, pause]
        for mora in moras:
            phoneme_seconds += (mora["consonant_length"] or 0) + mora["vowel_length"]
    duration = phoneme_seconds / query["speedScale"] + query["prePhonemeLength"] + query["postPhonemeLength"]
    return "/synthesis" if duration <= VOICEVOX_SHORT_SECONDS else "/streaming_synthesis"


class StreamingVoicevox:
    def __init__(self, base_fingerprint, voice):
        self.lock = asyncio.Lock()
        self.waiting = 0
        self.voice = voice
        self.fingerprint = base_fingerprint
        self.variant_fingerprint = fingerprint({
            "base": base_fingerprint,
            "upstream": voice.fingerprint,
            "route": "short_or_streaming_synthesis",
            "app": sha256_file(Path(__file__)),
        })

    async def pcm_chunks(self, text):
        params = {"speaker": self.voice.style_id}
        async with httpx.AsyncClient(base_url=self.voice.http.base_url, timeout=60) as http:
            response = await http.post("/audio_query", params={**params, "text": self.voice.apply_readings(text)})
            response.raise_for_status()
            query = self.voice.configure_query(response.json())
            # Both routes take the full query and return the same PCM WAV.
            route = voicevox_synthesis_route(query)
            if route == "/streaming_synthesis":
                params["segment_length"] = VOICEVOX_SEGMENT_SECONDS
            async with http.stream("POST", route, params=params, json=query) as response:
                response.raise_for_status()
                size = int(response.headers["Content-Length"]) - WAV_HEADER.size
                if size <= 0 or size % 2 or size > SAMPLE_RATE * 90 * 2:
                    raise ValueError("Invalid VOICEVOX audio duration")
                yield size // 2
                async with aclosing(decode_voicevox_wav(response.aiter_bytes())) as pcm:
                    async for payload in pcm:
                        yield payload


engines = {}


@asynccontextmanager
async def lifespan(_app):
    base = os.environ.get("TTS_BASE_EN_FINGERPRINT", "")
    if not TOKEN or not re.fullmatch(r"[a-f0-9]{16}", base):
        raise RuntimeError("TTS_SERVER_TOKEN and TTS_BASE_EN_FINGERPRINT are required")
    voices = json.loads((CONFIG_DIR / "voices.json").read_text())
    lexicon = json.loads((CONFIG_DIR / "lexicon.json").read_text())
    engine = await run_in_threadpool(StreamingKokoro, base, voices["en"], lexicon.get("en", {}))
    engines["en"] = engine
    log(event="ready", lang="en", fingerprint=base, stream_fingerprint=engine.variant_fingerprint)
    url = os.environ.get("STREAM_VOICEVOX_URL")
    if url:
        ja_base = os.environ.get("TTS_BASE_JA_FINGERPRINT", "")
        if not re.fullmatch(r"[a-f0-9]{16}", ja_base):
            raise RuntimeError("TTS_BASE_JA_FINGERPRINT is required with STREAM_VOICEVOX_URL")
        try:
            voice = await run_in_threadpool(Voicevox, voices["ja"], lexicon.get("ja", {}), url)
            voice.http.close()
            ja = StreamingVoicevox(ja_base, voice)
            engines["ja"] = ja
            log(event="ready", lang="ja", fingerprint=ja_base, stream_fingerprint=ja.variant_fingerprint)
        except Exception as e:
            log(event="engine_failed", lang="ja", stream=True, error=str(e)[:300])
    try:
        yield
    finally:
        engines.clear()


app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)


@app.get("/healthz")
async def health():
    return {lang: {"fingerprint": engine.fingerprint, "stream_fingerprint": engine.variant_fingerprint}
            for lang, engine in engines.items()}


class SpeechStreamResponse(StreamingResponse):
    def __init__(self, frames, engine, **kwargs):
        super().__init__(frames, **kwargs)
        self.engine = engine

    async def __call__(self, scope, receive, send):
        try:
            await super().__call__(scope, receive, send)
        finally:
            # A disconnect may interrupt send while frames() holds the synthesis lock.
            try:
                with CancelScope(shield=True):
                    await self.body_iterator.aclose()
            finally:
                self.engine.waiting -= 1


def pcm_stream(lang, text, engine, *, include_sample_count=False):
    engine.waiting += 1

    async def frames():
        started = time.monotonic()
        byte_count = 0
        try:
            async with engine.lock:
                chunks = engine.pcm_chunks(text.strip())
                expected_samples = None
                try:
                    async for pcm in chunks:
                        if isinstance(pcm, int):
                            expected_samples = pcm
                            if include_sample_count:
                                yield struct.pack("<I", PCM_SAMPLE_COUNT_FLAG | pcm)
                            continue
                        for offset in range(0, len(pcm), PCM_FRAME_BYTES):
                            payload = pcm[offset:offset + PCM_FRAME_BYTES]
                            byte_count += len(payload)
                            yield struct.pack("<I", len(payload)) + payload
                    if expected_samples is not None and byte_count != expected_samples * 2:
                        raise ValueError("Audio sample count changed")
                finally:
                    with CancelScope(shield=True):
                        await chunks.aclose()
        except Exception as e:
            log(event="synthesis_failed", lang=lang, stream=True, error=str(e)[:300])
        else:
            if byte_count:
                log(event="speech", lang=lang, stream=True, chars=len(text),
                    ms=round((time.monotonic() - started) * 1000), bytes=byte_count)
                yield struct.pack("<I", 0)

    return SpeechStreamResponse(frames(), engine, media_type="application/octet-stream", headers={
        "X-Voice-Fingerprint": engine.fingerprint,
        "X-Audio-Sample-Rate": str(SAMPLE_RATE),
        "X-Audio-Channels": "1",
        "X-Audio-Format": "s16le-framed",
        "Cache-Control": "no-store",
        "X-Stream-Voice-Fingerprint": engine.variant_fingerprint,
    })


@app.post("/v1/speech/stream")
async def speech_stream(req: Request):
    authorize(req)
    try:
        body = await req.json()
    except ValueError:
        raise HTTPException(400, "bad json")
    if not isinstance(body, dict):
        raise HTTPException(400, "bad request")
    lang, text = body.get("lang"), body.get("text")
    if lang not in ("en", "ja") or not isinstance(text, str) or not text.strip():
        raise HTTPException(400, "bad request")
    if len(text) > MAX_TEXT:
        raise HTTPException(413, "too long")
    if lang == "ja" and not os.environ.get("STREAM_VOICEVOX_URL"):
        raise HTTPException(422, "PCM streaming is only available in English")
    engine = engines.get(lang)
    if not engine:
        raise HTTPException(503, f"{lang} voice unavailable")
    expect = req.headers.get("x-expect-fingerprint")
    if expect and expect != engine.fingerprint:
        raise HTTPException(409, "voice changed")
    if engine.waiting >= MAX_WAITING:
        raise HTTPException(503, "busy")
    return pcm_stream(lang, text, engine, include_sample_count=req.headers.get("x-audio-sample-count") == "1")
