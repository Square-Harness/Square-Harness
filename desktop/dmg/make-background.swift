// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Draws the disk image background (660x400 points): an arrow from the app to Applications,
// and the first-open hint for unsigned apps. Regenerate with desktop/dmg/make-background.sh.
import AppKit

let width: CGFloat = 660, height: CGFloat = 400
let appCenter = CGPoint(x: 180, y: 160), applicationsCenter = CGPoint(x: 480, y: 160)  // top-left origin

func render(scale: CGFloat, to path: String) {
    let pixelsWide = Int(width * scale), pixelsHigh = Int(height * scale)
    guard let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: pixelsWide, pixelsHigh: pixelsHigh,
                                     bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
                                     colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0) else { fatalError("bitmap") }
    rep.size = NSSize(width: width, height: height)
    NSGraphicsContext.saveGraphicsState()
    // A flipped context, so text is drawn upright under the top-left-origin transform below.
    let bitmapContext = NSGraphicsContext(bitmapImageRep: rep)!
    NSGraphicsContext.current = NSGraphicsContext(cgContext: bitmapContext.cgContext, flipped: true)
    let flip = NSAffineTransform()
    flip.translateX(by: 0, yBy: height)
    flip.scaleX(by: 1, yBy: -1)
    flip.concat()

    NSColor(red: 0.965, green: 0.969, blue: 0.984, alpha: 1).setFill()
    NSRect(x: 0, y: 0, width: width, height: height).fill()

    // Arrow between the two icons.
    let ink = NSColor(red: 0.184, green: 0.243, blue: 0.710, alpha: 1)
    ink.setStroke()
    ink.setFill()
    let shaft = NSBezierPath()
    shaft.lineWidth = 5
    shaft.lineCapStyle = .round
    shaft.move(to: CGPoint(x: appCenter.x + 90, y: appCenter.y))
    shaft.line(to: CGPoint(x: applicationsCenter.x - 104, y: applicationsCenter.y))
    shaft.stroke()
    let head = NSBezierPath()
    let tip = CGPoint(x: applicationsCenter.x - 86, y: applicationsCenter.y)
    head.move(to: tip)
    head.line(to: CGPoint(x: tip.x - 22, y: tip.y - 14))
    head.line(to: CGPoint(x: tip.x - 22, y: tip.y + 14))
    head.close()
    head.fill()

    func draw(_ text: String, size: CGFloat, weight: NSFont.Weight, color: NSColor, y: CGFloat) {
        let style = NSMutableParagraphStyle()
        style.alignment = .center
        let attributes: [NSAttributedString.Key: Any] = [
            .font: NSFont.systemFont(ofSize: size, weight: weight), .foregroundColor: color, .paragraphStyle: style,
        ]
        NSAttributedString(string: text, attributes: attributes).draw(in: NSRect(x: 30, y: y, width: width - 60, height: size * 1.6))
    }
    let text = NSColor(red: 0.118, green: 0.133, blue: 0.200, alpha: 1)
    let muted = NSColor(red: 0.353, green: 0.376, blue: 0.471, alpha: 1)
    draw("Drag Square Harness to Applications", size: 17, weight: .semibold, color: text, y: 40)
    draw("Then open it from Applications.", size: 13, weight: .regular, color: muted, y: 296)
    draw("First time only: if macOS says it could not verify the app, open", size: 13, weight: .regular, color: muted, y: 326)
    draw("System Settings → Privacy & Security and click Open Anyway.", size: 13, weight: .regular, color: muted, y: 346)

    NSGraphicsContext.restoreGraphicsState()
    guard let png = rep.representation(using: .png, properties: [:]) else { fatalError("png") }
    try! png.write(to: URL(fileURLWithPath: path))
}

let out = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "."
render(scale: 1, to: out + "/background.png")
render(scale: 2, to: out + "/background@2x.png")
