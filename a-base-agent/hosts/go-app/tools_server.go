package main

import (
	"bytes"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
)

type HostToolsBackend struct {
	*workspaceStore
	initialWorkspace string
	webOnly          bool
}

func NewHostToolsBackend(initial, path string, explicit bool) (*HostToolsBackend, error) {
	store, err := openWorkspaces(path, initial, explicit)
	if err != nil {
		return nil, err
	}
	return &HostToolsBackend{workspaceStore: store, initialWorkspace: initial}, nil
}

func (b *HostToolsBackend) RegisterRoutes(mux *http.ServeMux, callbackToken string) {
	token := strings.TrimSpace(callbackToken)
	guard := func(next http.HandlerFunc) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			if token == "" {
				writeError(w, http.StatusServiceUnavailable, errors.New("未配置宿主回调令牌"))
				return
			}
			if r.Header.Get("Origin") != "" || r.Header.Get("Sec-Fetch-Site") != "" {
				writeError(w, http.StatusForbidden, errors.New("拒绝浏览器来源的宿主回调"))
				return
			}
			provided, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
			if !ok || subtle.ConstantTimeCompare([]byte(provided), []byte(token)) != 1 {
				w.Header().Set("WWW-Authenticate", `Bearer realm="host-callback"`)
				writeError(w, http.StatusUnauthorized, errors.New("宿主回调令牌无效"))
				return
			}
			sid := r.URL.Query().Get("sessionId")
			if sid != "" || r.Method == http.MethodPost {
				ws, err := b.session(sid)
				if err != nil {
					writeError(w, 409, err)
					return
				}
				if r.URL.Query().Get("runId") == "" {
					writeError(w, 400, errors.New("缺少运行 ID"))
					return
				}
				if expected := r.URL.Query().Get("workspace"); expected != "" && !samePath(ws.Path, expected) {
					writeError(w, 409, errors.New("工作区已改变"))
					return
				}
				r.SetPathValue("workspace", ws.Path)
			}
			next(w, r)
		}
	}
	mux.HandleFunc("GET /internal/host-info", guard(b.handleHostInfo))
	mux.HandleFunc("POST /internal/tools/glob", guard(b.handleSearch))
	mux.HandleFunc("POST /internal/tools/grep", guard(b.handleSearch))
	mux.HandleFunc("POST /internal/tools/edit_file", guard(b.handleEdit))
	mux.HandleFunc("POST /internal/tools/preview", guard(b.handlePreview))
	mux.HandleFunc("POST /internal/tools/read_file", guard(b.handleReadFile))
	mux.HandleFunc("POST /internal/tools/workspace_image", guard(b.handleWorkspaceImage))
	mux.HandleFunc("POST /internal/tools/write_file", guard(b.handleEdit))
	mux.HandleFunc("POST /internal/tools/shell", guard(b.handleShell))

}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeError(w http.ResponseWriter, status int, err error) {
	writeJSON(w, status, map[string]string{"error": err.Error()})
}

func decodeJSON(w http.ResponseWriter, r *http.Request, dst any) bool {
	data, err := io.ReadAll(r.Body)
	if err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			writeError(w, http.StatusRequestEntityTooLarge, errors.New("请求过大，请减少附件或文字后重试"))
			return false
		}
		writeError(w, http.StatusBadRequest, err)
		return false
	}
	if bytes.Equal(bytes.TrimSpace(data), []byte("null")) {
		writeError(w, http.StatusBadRequest, errors.New("请求体必须是有效的 JSON 对象"))
		return false
	}
	if err := json.Unmarshal(data, dst); err != nil {
		writeError(w, http.StatusBadRequest, err)
		return false
	}
	return true
}
