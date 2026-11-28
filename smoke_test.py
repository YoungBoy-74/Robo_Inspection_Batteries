"""Quick offline accuracy check on readable dataset images."""
import cv2
import glob
import os

from detect_salt import SaltDetector


def main() -> None:
    detector = SaltDetector()
    groups = []
    for label in ("salt", "clean"):
        paths = glob.glob(os.path.join("dataset", label, "*"))
        paths = [
            path for path in paths
            if os.path.splitext(path)[1].lower() in (".jpg", ".jpeg", ".png")
        ]
        groups.append((label, sorted(paths)))

    correct = total = unreadable = 0
    for label, paths in groups:
        for path in paths:
            image = cv2.imread(path)
            if image is None:
                unreadable += 1
                print(f"[SKIP] unreadable image: {path}")
                continue

            result = detector.predict(image)
            ok = (label == "salt") == result["has_salt"]
            correct += ok
            total += 1
            mark = "OK" if ok else "FAIL"
            print(f"[{mark}] {os.path.basename(path):14s} "
                  f"true={label:5s}  pred_salt={str(result['has_salt']):5s} "
                  f"margin={result['margin']:+.3f} "
                  f"conf={result['confidence']:.2f} "
                  f"cv={result['cv_ratio']*100:5.1f}%")

    if total == 0:
        raise RuntimeError("No readable dataset images were found.")

    print(f"\nAccuracy: {correct}/{total} = {correct / total * 100:.1f}%")
    print(f"Unreadable images skipped: {unreadable}")


if __name__ == "__main__":
    main()
