import Foundation
import Virtualization

// No host volumes, network, clipboard, or input. The sole channel is guest stdout.
let boot = VZLinuxBootLoader(kernelURL: URL(fileURLWithPath: CommandLine.arguments[1]))
boot.initialRamdiskURL = URL(fileURLWithPath: CommandLine.arguments[2])
boot.commandLine = "console=hvc0 quiet loglevel=1 rdinit=/init bridge_probe=offline panic=0"
let config = VZVirtualMachineConfiguration()
config.cpuCount = 2
config.memorySize = 1536 * 1024 * 1024
config.bootLoader = boot
config.entropyDevices = [VZVirtioEntropyDeviceConfiguration()]
let console = VZVirtioConsoleDeviceSerialPortConfiguration()
console.attachment = VZFileHandleSerialPortAttachment(fileHandleForReading: nil, fileHandleForWriting: .standardOutput)
config.serialPorts = [console]
try config.validate()
final class Stop: NSObject, VZVirtualMachineDelegate {
    func guestDidStop(_ virtualMachine: VZVirtualMachine) { exit(0) }
    func virtualMachine(_ virtualMachine: VZVirtualMachine, didStopWithError error: Error) { exit(2) }
}
let vm = VZVirtualMachine(configuration: config)
let delegate = Stop()
vm.delegate = delegate
vm.start { result in
    if case .failure(let error) = result { print("boot failed",error.localizedDescription); exit(3) }
}
DispatchQueue.main.asyncAfter(deadline: .now() + 40) { exit(4) }
RunLoop.main.run()
