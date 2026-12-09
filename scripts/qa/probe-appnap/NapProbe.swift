// The macOS App Nap probe (art-daddy/backlog#474, b474-speed-extras). An app shaped like ArtDaddy's export on macOS: it starts a
// producer and a consumer and copies the producer's stream into the consumer on a thread of its own, 64 KiB at a time, as the
// streamed export's relay does (src-tauri/src/jobs/stream/pipe.rs), with a counter beside them. Its window is shown and in
// front for 30 s, hidden for 90 s, hidden with the app's own export activity held (src-tauri/src/macos_activity.m, compiled in:
// NSActivityUserInitiatedAllowingIdleSystemSleep)
// for 90 s, then hidden without it for 150 s. Once a second it logs what it relayed, the longest gap of its 0.1 s timer (App
// Nap coalesces timers) and its own task priority.
//   NapProbe <dir with burn>    (launched as NapProbe.app through `open`, as a person's app is)
import Cocoa
import Darwin

let dir = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : FileManager.default.currentDirectoryPath
let logPath = dir + "/app.jsonl"
FileManager.default.createFile(atPath: logPath, contents: nil)
let logHandle = FileHandle(forWritingAtPath: logPath)!

func wall() -> Double { Date().timeIntervalSince1970 }
func log(_ line: String) { logHandle.write((line + "\n").data(using: .utf8)!) }
func taskPriority() -> Int32 {
  var info = proc_taskinfo()
  let size = Int32(MemoryLayout<proc_taskinfo>.size)
  return proc_pidinfo(getpid(), PROC_PIDTASKINFO, 0, &info, size) == size ? info.pti_priority : -1
}

final class Probe: NSObject, NSApplicationDelegate {
  var window: NSWindow!
  var children: [Process] = []
  var activity: UnsafeMutableRawPointer?
  var start = 0.0, lastTick = 0.0, lastLog = 0.0, maxGap = 0.0
  var phase = "shown"
  let lock = NSLock()
  var relayed: UInt64 = 0

  func child(_ mode: String) -> Process {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: dir + "/burn")
    process.arguments = [mode, dir + "/\(mode).jsonl"]
    children.append(process)
    return process
  }

  func applicationDidFinishLaunching(_ notification: Notification) {
    window = NSWindow(contentRect: NSRect(x: 200, y: 200, width: 480, height: 240), styleMask: [.titled], backing: .buffered, defer: false)
    window.title = "NapProbe"
    window.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
    let producer = child("produce"), consumer = child("consume"), counter = child("count")
    let out = Pipe(), into = Pipe()
    producer.standardOutput = out
    consumer.standardInput = into
    for process in [producer, consumer, counter] { try! process.run() }
    let source = out.fileHandleForReading.fileDescriptor, sink = into.fileHandleForWriting.fileDescriptor
    Thread.detachNewThread { [self] in
      var block = [UInt8](repeating: 0, count: 65536)
      while true {
        let n = read(source, &block, block.count)
        if n <= 0 { return }
        var done = 0
        while done < n {
          let m = block.withUnsafeBytes { write(sink, $0.baseAddress! + done, n - done) }
          if m <= 0 { return }
          done += m
        }
        lock.lock(); relayed += UInt64(n); lock.unlock()
      }
    }
    start = wall(); lastTick = start; lastLog = start
    log("{\"t\":\(start),\"event\":\"start\",\"pid\":\(getpid()),\"children\":[\(children.map { String($0.processIdentifier) }.joined(separator: ","))]}")
    Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { [self] _ in tick() }
  }

  func tick() {
    let now = wall()
    maxGap = max(maxGap, now - lastTick)
    lastTick = now
    let elapsed = now - start
    if elapsed >= 30 && phase == "shown" { NSApp.hide(nil); phase = "hidden" }
    if elapsed >= 120 && phase == "hidden" {
      activity = artdaddy_begin_export_activity("Akaru is exporting a video")
      log("{\"t\":\(wall()),\"event\":\"activity\",\"held\":\(activity != nil)}")
      phase = "hidden+activity"
    }
    if elapsed >= 210 && phase == "hidden+activity" {
      artdaddy_end_export_activity(activity)
      activity = nil
      phase = "hidden again"
    }
    if now - lastLog >= 1 {
      lock.lock(); let bytes = relayed; relayed = 0; lock.unlock()
      log("{\"t\":\(now),\"phase\":\"\(phase)\",\"elapsed\":\(elapsed),\"relayed\":\(bytes),\"maxGap\":\(maxGap),\"pri\":\(taskPriority()),\"active\":\(NSApp.isActive),\"hidden\":\(NSApp.isHidden)}")
      maxGap = 0
      lastLog = now
    }
    if elapsed >= 360 {
      for process in children where process.isRunning { process.terminate() }
      log("{\"t\":\(now),\"event\":\"end\"}")
      NSApp.terminate(nil)
    }
  }
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let probe = Probe()
app.delegate = probe
app.run()
