import struct
import unittest

from stream_dev import SAMPLE_RATE, decode_voicevox_wav


def wave(payload, channels=1):
    return struct.pack(
        "<4sI8sIHHIIHH4sI", b"RIFF", 36 + len(payload), b"WAVEfmt ",
        16, 1, channels, SAMPLE_RATE, SAMPLE_RATE * 2, 2, 16, b"data", len(payload),
    ) + payload


async def fragments(*chunks):
    for chunk in chunks:
        yield chunk


class VoicevoxWavTest(unittest.IsolatedAsyncioTestCase):
    async def test_pcm_arrives_before_upstream_completion(self):
        payload = b"\x00\x80\xff\x7f\x05\x10"
        wav = wave(payload)
        pcm = decode_voicevox_wav(fragments(wav[:12], wav[12:47], wav[47:]))
        self.assertEqual(await anext(pcm), payload[:2])
        self.assertEqual(await anext(pcm), payload[2:])
        with self.assertRaises(StopAsyncIteration):
            await anext(pcm)

    async def test_rejects_incomplete_and_malformed_wav(self):
        wav = wave(b"\x00\x80\xff\x7f")
        for invalid in (wav[:20], wav[:-1], wav + b"\x00\x00", wave(b"\x00\x00", channels=2)):
            with self.subTest(wav=invalid):
                with self.assertRaises(ValueError):
                    async for _ in decode_voicevox_wav(fragments(invalid)):
                        pass
