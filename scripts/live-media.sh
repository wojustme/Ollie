#!/bin/bash
# Synthetic macOS fixtures for live CLI tests. Keep the expected answers out
# of the filenames, user prompts and attached file metadata.
set -euo pipefail
# A translated test binary can inherit the Intel architecture preference.
# Keep the Swift toolchain and speech synthesizer native to the host.
if [[ "$(/usr/sbin/sysctl -in sysctl.proc_translated 2>/dev/null || true)" == 1 ]]; then
  exec /usr/bin/arch -arm64 /bin/bash "$0" "$@"
fi
if [[ $# != 3 || ! $2 =~ ^[0-9]{4,5}$ || ! $3 =~ ^[0-9]{4,5}$ || $2 == "$3" ]]; then
  echo "Usage: $0 <output-dir> <4-5 image digits> <4-5 different spoken digits>" >&2
  exit 2
fi
mkdir -p "$1"
output=$(cd "$1" && pwd -P)
work=$(mktemp -d "$output/.media.XXXXXXXX")
trap 'rm -rf "$work"' EXIT

/usr/bin/swift - "$work/image.png" "$2" <<'SWIFT'
import CoreGraphics
import CoreText
import Foundation
import ImageIO

let pixels = CGContext(data: nil, width: 800, height: 320, bitsPerComponent: 8,
                       bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                       bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
pixels.setFillColor(gray: 1, alpha: 1)
pixels.fill(CGRect(x: 0, y: 0, width: 800, height: 320))
let font = CTFontCreateWithName("Menlo-Bold" as CFString, 196, nil)
let digits = NSAttributedString(string: CommandLine.arguments[2], attributes: [
    NSAttributedString.Key(kCTFontAttributeName as String): font,
    NSAttributedString.Key(kCTForegroundColorAttributeName as String): CGColor(gray: 0, alpha: 1)
])
let line = CTLineCreateWithAttributedString(digits)
let box = CTLineGetBoundsWithOptions(line, .useGlyphPathBounds)
pixels.textPosition = CGPoint(x: 400 - box.midX, y: 160 - box.midY)
CTLineDraw(line, pixels)
let file = URL(fileURLWithPath: CommandLine.arguments[1])
let png = CGImageDestinationCreateWithURL(file as CFURL, "public.png" as CFString, 1, nil)!
CGImageDestinationAddImage(png, pixels.makeImage()!, nil)
guard CGImageDestinationFinalize(png) else { exit(1) }
SWIFT

words=(zero one two three four five six seven eight nine)
speech=""
for ((i=0; i<${#3}; ++i)); do
  digit=${3:i:1}
  speech+="${words[digit]}, "
done
/usr/bin/say -v Samantha -r 145 -o "$work/voice.aiff" "${speech%, }."
/usr/bin/afconvert -f WAVE -d LEI16@16000 -c 1 "$work/voice.aiff" "$work/audio.wav"
mv "$work/image.png" "$work/audio.wav" "$output/"
