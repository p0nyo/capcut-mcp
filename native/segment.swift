// Background removal helper (CC-124). Uses only Apple's own Vision framework (VNGenerateForegroundInstanceMaskRequest, macOS 14+):
// the model is part of the operating system, nothing is downloaded. Compiled on first use by src/cutout.js with the local swiftc.
// usage: segment <inputFolder> <outputFolder>
// For every .jpg / .png in the input folder (sorted by name) an 8-bit grey PNG of the same size and name is written to the output
// folder: 255 where a foreground subject is, 0 for the background, soft at the edges. A frame with no subject gets an all-black matte.
import Foundation
import Vision
import CoreImage

func fail(_ message: String, _ code: Int32) -> Never {
  FileHandle.standardError.write((message + "\n").data(using: .utf8)!)
  exit(code)
}
let args = CommandLine.arguments
guard args.count == 3 else { fail("usage: segment <inputFolder> <outputFolder>", 2) }
guard #available(macOS 14.0, *) else { fail("background removal needs macOS 14 or newer", 3) }

let fm = FileManager.default
let context = CIContext()
let grey = CGColorSpaceCreateDeviceGray()
let names = ((try? fm.contentsOfDirectory(atPath: args[1])) ?? []).filter { $0.hasSuffix(".jpg") || $0.hasSuffix(".png") }.sorted()
if names.isEmpty { fail("no frames in the input folder", 5) }
for name in names {
  let url = URL(fileURLWithPath: args[1]).appendingPathComponent(name)
  let out = URL(fileURLWithPath: args[2]).appendingPathComponent((name as NSString).deletingPathExtension + ".png")
  autoreleasepool {
    do {
      let handler = VNImageRequestHandler(url: url, options: [:])
      let request = VNGenerateForegroundInstanceMaskRequest()
      try handler.perform([request])
      let image: CIImage
      if let result = request.results?.first, !result.allInstances.isEmpty {
        image = CIImage(cvPixelBuffer: try result.generateScaledMaskForImage(forInstances: result.allInstances, from: handler))
      } else {
        guard let source = CIImage(contentsOf: url) else { fail("cannot read \(name)", 4) }
        image = CIImage(color: .black).cropped(to: source.extent)
      }
      try context.writePNGRepresentation(of: image, to: out, format: .L8, colorSpace: grey)
    } catch { fail("Vision failed on \(name): \(error)", 4) }
  }
}
