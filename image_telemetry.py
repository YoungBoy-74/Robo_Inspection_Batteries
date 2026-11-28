"""Prepare compact JPEG images for direct ThingsBoard telemetry."""

from __future__ import annotations

import base64

import cv2


MAX_JPEG_BYTES = 20 * 1024
_JPEG_QUALITIES = (80, 70, 60, 50, 40)
_IMAGE_SCALES = (1.0, 0.75, 0.5, 0.375, 0.25)


def encode_jpeg_data_uri(image_path: str) -> str:
    """Return a size-limited JPEG data URI, or raise if it cannot fit."""
    image = cv2.imread(image_path, cv2.IMREAD_COLOR)
    if image is None:
        raise OSError(f"Could not read inspection image: {image_path}")

    height, width = image.shape[:2]
    for scale in _IMAGE_SCALES:
        scaled_width = max(1, round(width * scale))
        scaled_height = max(1, round(height * scale))
        resized = (
            image if scale == 1.0 else cv2.resize(
                image, (scaled_width, scaled_height),
                interpolation=cv2.INTER_AREA,
            )
        )
        for quality in _JPEG_QUALITIES:
            success, encoded = cv2.imencode(
                ".jpg",
                resized,
                [cv2.IMWRITE_JPEG_QUALITY, quality],
            )
            if not success:
                raise OSError("OpenCV could not encode the inspection image")
            jpeg_bytes = encoded.tobytes()
            if len(jpeg_bytes) <= MAX_JPEG_BYTES:
                encoded_image = base64.b64encode(jpeg_bytes).decode("ascii")
                return f"data:image/jpeg;base64,{encoded_image}"

    raise ValueError(
        f"Inspection image could not be compressed below {MAX_JPEG_BYTES} bytes"
    )
