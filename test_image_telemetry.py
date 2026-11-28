"""Tests for compact image telemetry delivery."""

from __future__ import annotations

import base64
import json
import os
import tempfile
import unittest
from unittest.mock import MagicMock

import cv2
import numpy as np

from image_telemetry import MAX_JPEG_BYTES, encode_jpeg_data_uri
from inspection_mqtt import InspectionMqttBridge
from run_camera import _select_stable_inspection


class ImageTelemetryTests(unittest.TestCase):
    def test_stable_inspection_uses_majority_salt_vote_and_salt_frame(self) -> None:
        samples = [
            (np.full((2, 2, 3), index, dtype=np.uint8), {
                "has_salt": index >= 2,
                "margin": index / 10,
                "confidence": 0.6,
            })
            for index in range(5)
        ]

        frame, result = _select_stable_inspection(samples)

        self.assertTrue(result["has_salt"])
        self.assertEqual(result["inspection_salt_votes"], 3)
        self.assertEqual(result["inspection_sample_count"], 5)
        self.assertEqual(int(frame[0, 0, 0]), 4)

    def test_stable_inspection_uses_clean_when_salt_is_not_majority(self) -> None:
        samples = [
            (np.full((2, 2, 3), index, dtype=np.uint8), {
                "has_salt": index == 4,
                "margin": index / 10,
                "confidence": 0.6,
            })
            for index in range(5)
        ]

        frame, result = _select_stable_inspection(samples)

        self.assertFalse(result["has_salt"])
        self.assertEqual(result["inspection_salt_votes"], 1)
        self.assertEqual(int(frame[0, 0, 0]), 0)

    def test_worst_case_telemetry_fits_within_32_kib(self) -> None:
        encoded_size = ((MAX_JPEG_BYTES + 2) // 3) * 4
        data_uri = "data:image/jpeg;base64," + ("A" * encoded_size)
        telemetry = {
            "inspection_result_id": "request-12345678",
            "inspection_result": "SALT",
            "inspection_point": "AUTO_1",
            "inspection_x_mm": 800.0,
            "inspection_y_mm": -400.0,
            "inspection_confidence": 0.99,
            "inspection_image_name": "Salt_800_-400_29_10_2026_011200.jpg",
            "inspection_image_status": "EMBEDDED",
            "latest_salt_filename": "Salt_800_-400_29_10_2026_011200.jpg",
            "latest_salt_image": data_uri,
        }

        payload = json.dumps(telemetry, separators=(",", ":")).encode("utf-8")

        self.assertLess(len(payload), 32 * 1024)

    def test_jpeg_data_uri_is_valid_and_within_size_limit(self) -> None:
        image = np.zeros((480, 640, 3), dtype=np.uint8)
        image[:, :, 0] = np.arange(640, dtype=np.uint8)
        image[:, :, 1] = np.arange(480, dtype=np.uint8)[:, None]
        with tempfile.NamedTemporaryFile(suffix=".jpg", delete=False) as file:
            image_path = file.name
        self.addCleanup(os.unlink, image_path)
        self.assertTrue(cv2.imwrite(image_path, image))

        data_uri = encode_jpeg_data_uri(image_path)

        prefix, encoded = data_uri.split(",", 1)
        jpeg_bytes = base64.b64decode(encoded, validate=True)
        self.assertEqual(prefix, "data:image/jpeg;base64")
        self.assertLessEqual(len(jpeg_bytes), MAX_JPEG_BYTES)
        self.assertEqual(cv2.imdecode(
            np.frombuffer(jpeg_bytes, dtype=np.uint8),
            cv2.IMREAD_COLOR,
        ).ndim, 3)

    def test_unreadable_image_is_reported(self) -> None:
        with self.assertRaisesRegex(OSError, "Could not read inspection image"):
            encode_jpeg_data_uri("missing-inspection-image.jpg")

    def test_salt_image_is_published_and_clean_does_not_clear_latest(self) -> None:
        bridge = InspectionMqttBridge.__new__(InspectionMqttBridge)
        bridge._client = MagicMock()
        published = MagicMock(rc=0)
        published.is_published.return_value = True
        bridge._client.publish.return_value = published
        request = {
            "request_id": "request-1",
            "point": "AUTO_1",
            "x_mm": 400.0,
            "y_mm": 0.0,
            "response_topic": "response/1",
        }
        data_uri = "data:image/jpeg;base64,ZmFrZS1qcGVn"

        bridge.complete_capture(
            request,
            {"has_salt": True, "confidence": 0.91},
            "Salt_400_0.jpg",
            data_uri,
            "EMBEDDED",
        )
        salt_telemetry = json.loads(
            bridge._client.publish.call_args_list[0].args[1]
        )
        self.assertEqual(salt_telemetry["latest_salt_image"], data_uri)
        self.assertEqual(salt_telemetry["inspection_image_status"], "EMBEDDED")

        bridge.complete_capture(
            request,
            {"has_salt": False, "confidence": 0.88},
            None,
            None,
            "NOT_SALT",
        )
        clean_telemetry = json.loads(
            bridge._client.publish.call_args_list[2].args[1]
        )
        self.assertNotIn("latest_salt_image", clean_telemetry)
        self.assertEqual(clean_telemetry["inspection_result"], "CLEAN")


if __name__ == "__main__":
    unittest.main()
