//go:build linux && arm64

// PID 1 of the ephemeral probe guest. It never accepts commands from the host.
package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"syscall"
	"time"
)

func check(e error) {
	if e != nil {
		panic("failed")
	}
}
func command(args ...string) *exec.Cmd {
	c := exec.Command("/bin/codex", args...)
	c.Dir = "/work"
	c.Env = []string{"HOME=/home", "CODEX_HOME=/home/.codex", "TMPDIR=/tmp", "PATH=/bin", "LC_ALL=C", "NO_COLOR=1"}
	c.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: 65534, Gid: 65534}}
	return c
}
func main() {
	if os.Getpid() != 1 {
		os.Exit(2)
	}
	check(syscall.Mount("proc", "/proc", "proc", 0, ""))
	cmdline, err := os.ReadFile("/proc/cmdline")
	check(err)
	if !strings.Contains(string(cmdline), "bridge_probe=offline") {
		os.Exit(2)
	}
	stage := "init"
	defer func() {
		if recover() != nil {
			fmt.Println("BRIDGE_FAIL", stage)
		}
		time.Sleep(time.Millisecond * 180)
		syscall.Reboot(syscall.LINUX_REBOOT_CMD_POWER_OFF)
		select {}
	}()
	for _, fs := range []struct{ kind, name string }{{"devtmpfs", "dev"}, {"sysfs", "sys"}} {
		check(syscall.Mount(fs.kind, "/"+fs.name, fs.kind, 0, ""))
	}
	out, e := os.OpenFile("/dev/console", os.O_WRONLY, 0)
	check(e)
	os.Stdout = out
	fmt.Println("BRIDGE_INIT")
	check(os.Mkdir("/home/.codex", 0700))
	for _, dir := range []string{"/tmp", "/home", "/home/.codex", "/work"} {
		check(os.Chown(dir, 65534, 65534))
		check(os.Chmod(dir, 0700))
	}
	links, e := os.ReadDir("/sys/class/net")
	check(e)
	if len(links) != 1 || links[0].Name() != "lo" {
		panic("network")
	}
	stage = "version"
	v, e := command("--version").Output()
	check(e)
	fmt.Println("BRIDGE_VERSION", strings.TrimSpace(string(v)))
	c := command("app-server", "--stdio")
	input, e := c.StdinPipe()
	check(e)
	output, e := c.StdoutPipe()
	check(e)
	lines := bufio.NewScanner(output)
	lines.Buffer(make([]byte, 4096), 1<<20)
	check(c.Start())
	defer c.Process.Kill()
	call := func(id int, request string) map[string]any {
		_, e := fmt.Fprintln(input, request)
		check(e)
		for i := 0; i < 1000 && lines.Scan(); i++ {
			var msg map[string]any
			check(json.Unmarshal(lines.Bytes(), &msg))
			if msg["method"] != nil && msg["id"] == nil {
				continue
			}
			if msg["id"] != float64(id) || msg["error"] != nil || msg["method"] != nil {
				panic("rpc")
			}
			return msg["result"].(map[string]any)
		}
		panic("no reply")
	}
	stage = "handshake"
	call(1, `{"id":1,"method":"initialize","params":{"clientInfo":{"name":"bridge_isolation_probe","version":"1"},"capabilities":{"experimentalApi":false}}}`)
	fmt.Println("BRIDGE_HANDSHAKE_OK")
	_, e = fmt.Fprintln(input, `{"method":"initialized","params":{}}`)
	check(e)
	stage = "catalog"
	catalog := call(2, `{"id":2,"method":"model/list","params":{"limit":100}}`)["data"].([]any)
	if len(catalog) == 0 || len(catalog) > 100 {
		panic("empty catalog")
	}
	for _, entry := range catalog {
		if entry.(map[string]any)["id"].(string) == "" {
			panic("invalid catalog entry")
		}
	}
	fmt.Println("BRIDGE_CATALOG_OK", len(catalog))
	stage = "thread"
	thread := call(3, `{"id":3,"method":"thread/start","params":{"cwd":"/work","ephemeral":true,"sandbox":"read-only","approvalPolicy":"never","approvalsReviewer":"user","developerInstructions":"Synthetic offline probe. Single agent. Never start a turn.","config":{"web_search":"disabled"}}}`)["thread"].(map[string]any)
	if thread["id"].(string) == "" || thread["ephemeral"] != true {
		panic("empty id")
	}
	fmt.Println("BRIDGE_THREAD_OK")
}
