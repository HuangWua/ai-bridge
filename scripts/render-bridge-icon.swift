import AppKit

// Regenerate the macOS asset with swift scripts/render-bridge-icon.swift.
let size = CGSize(width: 1024, height: 1024)
let rep = NSBitmapImageRep(bitmapDataPlanes:nil,pixelsWide:1024,pixelsHigh:1024,bitsPerSample:8,samplesPerPixel:4,hasAlpha:true,isPlanar:false,colorSpaceName:.deviceRGB,bytesPerRow:0,bitsPerPixel:0)!
let context = NSGraphicsContext(bitmapImageRep:rep)!
NSGraphicsContext.current = context
let box = NSRect(x:91, y:91, width:842, height:842)
let base = NSBezierPath(roundedRect:box, xRadius:192, yRadius:192)
func rgb(_ value: Int) -> NSColor {
    NSColor(srgbRed: CGFloat((value>>16)&255)/255, green: CGFloat((value>>8)&255)/255, blue: CGFloat(value&255)/255, alpha:1)
}
func paint(_ p: NSBezierPath, _ top: Int, _ bottom: Int) {
    NSGradient(starting:rgb(top),ending:rgb(bottom))!.draw(in:p,angle:-63)
}
context.saveGraphicsState()
let shadow = NSShadow()
shadow.shadowColor = rgb(0x122658).withAlphaComponent(0.30)
shadow.shadowBlurRadius = 26
shadow.shadowOffset = NSSize(width:0,height:-16)
shadow.set()
rgb(0x193985).setFill()
base.fill()
context.restoreGraphicsState()
paint(base,0x3075EE,0x152979)
context.saveGraphicsState()
base.addClip()
let gleam = NSBezierPath(ovalIn:NSRect(x:-135,y:448,width:1430,height:846))
NSColor.white.withAlphaComponent(0.065).setFill()
gleam.fill()
context.restoreGraphicsState()
base.lineWidth = 4
NSColor.white.withAlphaComponent(0.23).setStroke()
base.stroke()
// Two rising bridge spans, sharing a central pier.
func span(_ x:CGFloat, _ y:CGFloat, _ height:CGFloat) -> NSBezierPath {
    let arch = NSBezierPath()
    arch.move(to:NSPoint(x:x,y:y))
    arch.line(to:NSPoint(x:x,y:y+height-135))
    arch.curve(to:NSPoint(x:x+270,y:y+height-135),controlPoint1:NSPoint(x:x,y:y+height+45),controlPoint2:NSPoint(x:x+270,y:y+height+45))
    arch.line(to:NSPoint(x:x+270,y:y))
    return arch
}
func stroke(_ path:NSBezierPath, _ color:NSColor, _ width: CGFloat) {
    path.lineCapStyle = .round
    path.lineWidth = width
    color.setStroke()
    path.stroke()
}
stroke(span(242,334,310),rgb(0x51E3DB),98)
stroke(span(512,334,407),rgb(0xEFF8FF),98)
let rail = NSBezierPath()
rail.move(to:NSPoint(x:233,y:334))
rail.line(to:NSPoint(x:791,y:334))
stroke(rail,rgb(0xEFF8FF),94)
let dot = NSBezierPath(ovalIn:NSRect(x:336,y:681,width:82,height:82))
rgb(0x85FFF6).setFill()
dot.fill()
context.flushGraphics()
try rep.representation(using:.png, properties:[:])!.write(to:URL(fileURLWithPath:"control-app/Assets/BridgeIcon.png"))
