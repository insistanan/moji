package main

import (
	"bytes"
	"crypto/sha256"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"unicode/utf8"
)

type change struct{ OldText, NewText string }
type fileRequest struct {
	Tool, Path, Target, Content, Fingerprint string
	Edits                                    []change
}
type replacement struct {
	start, end int
	text       string
}

func editText(raw []byte, edits []change) ([]byte, string, error) {
	if len(edits) == 0 || !utf8.Valid(raw) {
		return nil, "", errors.New("需要 UTF-8 文件和非空修改列表")
	}
	body := bytes.TrimPrefix(raw, []byte("\xef\xbb\xbf"))
	crlf := bytes.Contains(body, []byte("\r\n"))
	normalize := func(v string) string {
		if crlf {
			return strings.ReplaceAll(strings.ReplaceAll(v, "\r\n", "\n"), "\n", "\r\n")
		}
		return v
	}
	var patches []replacement
	for i, e := range edits {
		old := []byte(normalize(e.OldText))
		pos := bytes.Index(body, old)
		if len(old) == 0 || pos < 0 || bytes.Contains(body[pos+1:], old) {
			return nil, "", fmt.Errorf("第 %d 段未唯一匹配，请重读相关行", i+1)
		}
		patches = append(patches, replacement{pos, pos + len(old), normalize(e.NewText)})
	}
	sort.Slice(patches, func(i, j int) bool { return patches[i].start < patches[j].start })
	var out bytes.Buffer
	var diff strings.Builder
	out.Grow(len(raw))
	out.Write(raw[:len(raw)-len(body)])
	cursor, line := 0, 1
	for _, p := range patches {
		if p.start < cursor {
			return nil, "", errors.New("替换范围重叠，请重读相关行")
		}
		out.Write(body[cursor:p.start])
		out.WriteString(p.text)
		line += bytes.Count(body[cursor:p.start], []byte("\n"))
		if diff.Len() < 3000 {
			fmt.Fprintf(&diff, "@@ 行 %d @@\n- %.500s\n+ %.500s\n", line, body[p.start:p.end], p.text)
		}
		line += bytes.Count(body[p.start:p.end], []byte("\n"))
		cursor = p.end
	}
	out.Write(body[cursor:])
	return out.Bytes(), diff.String(), nil
}

var writeMu sync.Mutex

func (b *HostToolsBackend) handlePreview(w http.ResponseWriter, r *http.Request) {
	b.fileChange(w, r, true)
}
func (b *HostToolsBackend) handleEdit(w http.ResponseWriter, r *http.Request) {
	b.fileChange(w, r, false)
}

func (b *HostToolsBackend) fileChange(w http.ResponseWriter, r *http.Request, preview bool) {
	var req fileRequest
	if !decodeJSON(w, r, &req) {
		return
	}
	dir := r.PathValue("workspace")
	if preview && req.Tool == "shell" {
		writeJSON(w, 200, map[string]string{"workspace": dir})
		return
	}
	if !preview {
		req.Tool = filepath.Base(r.URL.Path)
		writeMu.Lock()
		defer writeMu.Unlock()
	}
	target, err := resolveSafePath(dir, req.Path)
	if err != nil {
		writeError(w, 400, err)
		return
	}
	raw, err := os.ReadFile(target)
	fingerprint := "new"
	mode := os.FileMode(0644)
	if err == nil {
		info, statErr := os.Stat(target)
		if statErr != nil {
			writeError(w, 409, statErr)
			return
		}
		mode = info.Mode().Perm()
		fingerprint = fmt.Sprintf("%x", sha256.Sum256(raw))
	} else if req.Tool != "write_file" || !errors.Is(err, os.ErrNotExist) {
		writeError(w, 400, err)
		return
	}
	if !preview && (fingerprint != req.Fingerprint || !samePath(req.Target, target)) {
		writeError(w, 409, errors.New("文件已改变，请重新读取后再编辑"))
		return
	}
	out := []byte(req.Content)
	diff := fmt.Sprintf("%d → %d 字节", len(raw), len(out))
	if req.Tool == "edit_file" {
		out, diff, err = editText(raw, req.Edits)
		if err != nil {
			writeError(w, 409, err)
			return
		}
	}
	if preview {
		writeJSON(w, 200, map[string]string{"workspace": dir, "target": target, "fingerprint": fingerprint, "diff": diff})
		return
	}
	if err = os.MkdirAll(filepath.Dir(target), 0755); err == nil {
		err = replaceFile(target, out, mode)
	}
	if err != nil {
		writeError(w, 500, err)
		return
	}
	writeJSON(w, 200, map[string]any{"path": req.Path, "bytes": len(out), "diff": diff})
}
