package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

type boundedBuffer struct {
	buf       bytes.Buffer
	limit     int
	truncated bool
	mu        sync.Mutex
}

func (bb *boundedBuffer) Write(p []byte) (int, error) {
	bb.mu.Lock()
	defer bb.mu.Unlock()
	remain := bb.limit - bb.buf.Len()
	if remain > 0 {
		if len(p) <= remain {
			_, _ = bb.buf.Write(p)
		} else {
			_, _ = bb.buf.Write(p[:remain])
			bb.truncated = true
		}
	} else if len(p) > 0 {
		bb.truncated = true
	}
	return len(p), nil
}

func (bb *boundedBuffer) String() string {
	bb.mu.Lock()
	defer bb.mu.Unlock()
	raw := bb.buf.Bytes()
	if bb.truncated && len(raw) > 0 {
		// Trim any trailing incomplete multi-byte UTF-8 rune split by the byte limit.
		if raw[len(raw)-1] >= 0x80 {
			start := len(raw) - 1
			for start > 0 && len(raw)-start < utf8.UTFMax && (raw[start]&0xC0) == 0x80 {
				start--
			}
			if !utf8.FullRune(raw[start:]) {
				raw = raw[:start]
			}
		}
	}
	out := strings.ToValidUTF8(string(raw), "\uFFFD")
	if bb.truncated {
		out += "\n...[output truncated at 100KB]..."
	}
	return out
}

func detectHostShells() (string, []string) {
	var candidates []string
	if runtime.GOOS == "windows" {
		candidates = []string{"pwsh", "powershell", "bash", "cmd"}
	} else {
		candidates = []string{"bash", "sh"}
	}
	var available []string
	for _, name := range candidates {
		if _, err := exec.LookPath(name); err == nil {
			available = append(available, name)
		}
	}
	if len(available) == 0 {
		if runtime.GOOS == "windows" {
			return "cmd", []string{"cmd"}
		}
		return "sh", []string{"sh"}
	}
	defaultShell := available[0]
	// On Windows prefer pwsh -> powershell -> cmd as default (keep bash optional).
	if runtime.GOOS == "windows" {
		for _, pref := range []string{"pwsh", "powershell", "cmd"} {
			for _, av := range available {
				if av == pref {
					return pref, available
				}
			}
		}
	}
	return defaultShell, available
}

func buildUTF8Env() []string {
	overrides := map[string]string{
		"LANG":             "C.UTF-8",
		"LC_ALL":           "C.UTF-8",
		"PYTHONUTF8":       "1",
		"PYTHONIOENCODING": "utf-8",
	}
	base := os.Environ()
	out := make([]string, 0, len(base)+len(overrides))
	seen := make(map[string]bool, len(overrides))
	for _, entry := range base {
		k, _, ok := strings.Cut(entry, "=")
		if !ok {
			out = append(out, entry)
			continue
		}
		upper := strings.ToUpper(k)
		if val, exists := overrides[upper]; exists {
			if !seen[upper] {
				out = append(out, k+"="+val)
				seen[upper] = true
			}
			continue
		}
		out = append(out, entry)
	}
	for k, v := range overrides {
		if !seen[k] {
			out = append(out, k+"="+v)
		}
	}
	return out
}

func (b *HostToolsBackend) handleHostInfo(w http.ResponseWriter, r *http.Request) {
	defaultShell, available := detectHostShells()
	writeJSON(w, http.StatusOK, map[string]any{
		"os":              runtime.GOOS,
		"arch":            runtime.GOARCH,
		"defaultShell":    defaultShell,
		"availableShells": available,
		"workspaceDir":    r.PathValue("workspace"),
		"encoding":        "utf-8",
		"webOnly":         b.webOnly,
	})
}

func (b *HostToolsBackend) handleShell(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Command    string `json:"command"`
		Shell      string `json:"shell"`
		TimeoutSec int    `json:"timeoutSec"`
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	if strings.TrimSpace(req.Command) == "" {
		writeError(w, http.StatusBadRequest, errors.New("command is required"))
		return
	}
	timeout := 30 * time.Second
	if req.TimeoutSec > 0 && req.TimeoutSec <= 120 {
		timeout = time.Duration(req.TimeoutSec) * time.Second
	}

	defaultShell, available := detectHostShells()
	chosenShell := strings.ToLower(strings.TrimSpace(req.Shell))
	if chosenShell == "" || chosenShell == "auto" {
		chosenShell = defaultShell
	}

	var cmdPath string
	switch chosenShell {
	case "pwsh", "powershell", "cmd", "bash", "sh":
		resolved, err := exec.LookPath(chosenShell)
		if err != nil {
			writeError(w, http.StatusBadRequest, fmt.Errorf("requested shell %q is not installed on %s (available: %s)", chosenShell, runtime.GOOS, strings.Join(available, ", ")))
			return
		}
		cmdPath = resolved
	default:
		writeError(w, http.StatusBadRequest, fmt.Errorf("unsupported shell %q (allowed: auto, pwsh, powershell, cmd, bash, sh)", chosenShell))
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), timeout)
	defer cancel()

	var cmd *exec.Cmd
	switch chosenShell {
	case "pwsh", "powershell":
		psPrelude := "[Console]::InputEncoding = [System.Text.Encoding]::UTF8; [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8\n"
		cmd = exec.CommandContext(ctx, cmdPath, "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", psPrelude+req.Command)
	case "cmd":
		cmd = exec.CommandContext(ctx, cmdPath, "/C", "chcp 65001>nul & "+req.Command)
	case "bash", "sh":
		cmd = exec.CommandContext(ctx, cmdPath, "-c", req.Command)
	}
	wsDir := r.PathValue("workspace")
	cmd.Dir = wsDir
	cmd.Env = buildUTF8Env()

	stdout := &boundedBuffer{limit: 100 * 1024}
	stderr := &boundedBuffer{limit: 100 * 1024}
	cmd.Stdout = stdout
	cmd.Stderr = stderr

	err := cmd.Run()
	exitCode := 0
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			exitCode = exitErr.ExitCode()
		} else {
			exitCode = -1
		}
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"os":       runtime.GOOS,
		"shell":    chosenShell,
		"encoding": "utf-8",
		"command":  req.Command,
		"cwd":      wsDir,
		"exitCode": exitCode,
		"timedOut": errors.Is(ctx.Err(), context.DeadlineExceeded),
		"stdout":   stdout.String(),
		"stderr":   stderr.String(),
	})
}
