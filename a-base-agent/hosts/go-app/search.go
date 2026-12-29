package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

func (b *HostToolsBackend) handleSearch(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Path, Pattern, Glob string
		Regex, IgnoreCase   bool
		Limit               int
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	root := r.PathValue("workspace")
	if resolved, err := filepath.EvalSymlinks(root); err == nil {
		root = resolved
	}
	dir, err := resolveSafePath(root, req.Path)
	if err != nil {
		writeError(w, 400, err)
		return
	}
	rg, err := exec.LookPath("rg")
	if err != nil {
		writeError(w, 503, errors.New("找不到 rg，请安装 ripgrep 并加入 PATH"))
		return
	}
	files := strings.HasSuffix(r.URL.Path, "/glob")
	args := []string{"--no-config", "--no-require-git", "--color=never"}
	if files {
		args = append(args, "--files")
		req.Glob = req.Pattern
	} else {
		args = append(args, "--json")

		if !req.Regex {
			args = append(args, "-F")
		}
		if req.IgnoreCase {
			args = append(args, "-i")
		}
		args = append(args, "-e", req.Pattern)
	}
	cmd := exec.CommandContext(r.Context(), rg, append(args, "--", ".")...)
	cmd.Dir = dir
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	pipe, err := cmd.StdoutPipe()
	if err == nil {
		err = cmd.Start()
	}
	if err != nil {
		writeError(w, 500, err)
		return
	}
	limit := req.Limit
	if limit <= 0 {
		limit = 100
	}
	hits := []string{}
	size := 0
	truncated := false
	add := func(v string) {
		size += len(v)
		if len(hits) >= limit || size > 64000 {
			truncated = true
			return
		}
		hits = append(hits, v)
	}
	relative := func(path string) string {
		rel, _ := filepath.Rel(root, filepath.Join(dir, path))
		return filepath.ToSlash(rel)
	}
	match := func(path string) bool {
		if req.Glob == "" {
			return true
		}
		pattern := strings.TrimPrefix(req.Glob, "**/")
		path = filepath.Clean(path)
		if !strings.Contains(pattern, "/") {
			path = filepath.Base(path)
		}
		var ok bool
		ok, err = filepath.Match(filepath.FromSlash(pattern), path)
		return ok
	}
	sc := bufio.NewScanner(pipe)
	sc.Buffer(nil, 8<<20)
	for !truncated && sc.Scan() {
		if files {
			if match(sc.Text()) {
				add(relative(sc.Text()))
			}
			if err != nil {
				break
			}
			continue
		}
		var m struct {
			Type string
			Data struct {
				Path, Lines struct{ Text string }
				Line        int `json:"line_number"`
			}
		}
		if err = json.Unmarshal(sc.Bytes(), &m); err != nil {
			break
		}
		if m.Type == "match" && match(m.Data.Path.Text) {
			add(fmt.Sprintf("%s:%d: %.400s", relative(m.Data.Path.Text), m.Data.Line, strings.TrimRight(m.Data.Lines.Text, "\r\n")))
		}
	}
	if err == nil {
		err = sc.Err()
	}
	pipe.Close()
	result := cmd.Wait()
	if err != nil {
		writeError(w, 500, err)
		return
	}
	if !truncated && result != nil && cmd.ProcessState.ExitCode() != 1 {
		writeError(w, 400, fmt.Errorf("rg: %s (%w)", stderr.String(), result))
		return
	}
	empty := false
	if files && !truncated {
		entries, err := os.ReadDir(dir)
		if err != nil {
			writeError(w, 400, err)
			return
		}
		empty = len(entries) == 0
		for _, e := range entries {
			if truncated {
				break
			}
			if e.IsDir() && !strings.HasPrefix(e.Name(), ".") {
				if match(e.Name()) {
					add(relative(e.Name()) + "/")
				}
			}
		}
	}
	writeJSON(w, 200, map[string]any{"matches": hits, "empty": empty, "truncated": truncated})
}
