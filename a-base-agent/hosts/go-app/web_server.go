package main

import (
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"strings"
)

//go:embed static
var embeddedStatic embed.FS

type WebServer struct {
	sidecar *SidecarClient
	tools   *HostToolsBackend
	models  *ModelConfigHolder
}

func NewWebServer(sidecar *SidecarClient, tools *HostToolsBackend, models *ModelConfigHolder) *WebServer {
	sidecar.spaces = tools.workspaceStore
	return &WebServer{
		sidecar: sidecar,
		tools:   tools,
		models:  models,
	}
}

func (ws *WebServer) RegisterRoutes(mux *http.ServeMux) {
	staticSub, err := fs.Sub(embeddedStatic, "static")
	if err != nil {
		panic(err)
	}
	fileServer := http.FileServer(http.FS(staticSub))
	mux.Handle("GET /{$}", fileServer)
	assets := http.StripPrefix("/assets/", fileServer)
	mux.Handle("GET /assets/", assets)
	mux.HandleFunc("GET /assets/diagram-worker.js", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Security-Policy", "default-src 'none'; script-src 'self'; worker-src 'none'")
		assets.ServeHTTP(w, r)
	})

	ws.registerWorkbenchRoutes(mux)
	mux.HandleFunc("GET /api/host/workspaces", func(w http.ResponseWriter, r *http.Request) { writeJSON(w, 200, ws.tools.snapshot()) })
	mux.HandleFunc("DELETE /api/host/workspaces/{id}", func(w http.ResponseWriter, r *http.Request) {
		if err := ws.tools.hide(r.PathValue("id")); err != nil {
			writeError(w, 400, err)
			return
		}
		writeJSON(w, 200, ws.tools.snapshot())
	})
	mux.HandleFunc("POST /api/host/workspaces/{id}/bind", func(w http.ResponseWriter, r *http.Request) {
		var req struct{ Sessions []string }
		if !decodeJSON(w, r, &req) {
			return
		}
		for _, sid := range req.Sessions {
			raw, err := ws.sidecar.GetSession(r.Context(), sid)
			if err != nil {
				writeSidecarError(w, err)
				return
			}
			var snap struct {
				PendingApproval any
				ActiveRunID     string
				Session         struct{ Subagent any }
			}
			if err = json.Unmarshal(raw, &snap); err != nil {
				writeError(w, 502, err)
				return
			}
			if snap.PendingApproval != nil || snap.ActiveRunID != "" || snap.Session.Subagent != nil {
				writeError(w, 409, errors.New("仅可关联空闲的主会话，请先拒绝旧审批或结束运行"))
				return
			}
		}
		if err := ws.tools.bind(r.PathValue("id"), req.Sessions...); err != nil {
			writeError(w, 409, err)
			return
		}
		writeJSON(w, 200, ws.tools.snapshot())
	})
	mux.HandleFunc("GET /api/host/config", ws.handleGetConfig)
	mux.HandleFunc("POST /api/host/config", ws.handleUpdateConfig)
	mux.HandleFunc("GET /api/host/workspace", ws.handleGetWorkspace)
	mux.HandleFunc("POST /api/host/workspace", ws.handleSetWorkspace)
	mux.HandleFunc("GET /api/host/workspace/browse", ws.handleBrowseWorkspace)

	mux.HandleFunc("POST /api/host/sessions", ws.handleCreateSession)
	mux.HandleFunc("GET /api/host/sessions/{id}/messages/{mid}/images/{index}", ws.handleMessageImage)
	mux.HandleFunc("DELETE /api/host/sessions/{id}", ws.handleDeleteSession)
	mux.HandleFunc("POST /api/host/sessions/{id}/runs", ws.handleStartRun)
	mux.HandleFunc("POST /api/host/sessions/{id}/steer", ws.handleSteerRun)
	mux.HandleFunc("POST /api/host/sessions/{id}/interrupt", ws.handleInterruptRun)
	mux.HandleFunc("POST /api/host/sessions/{id}/compact", ws.handleCompact)
	mux.HandleFunc("POST /api/host/sessions/{id}/compact/cancel", ws.handleCancelCompaction)
	mux.HandleFunc("POST /api/host/sessions/{id}/tasks/{taskId}/cancel", ws.handleCancelTask)
	mux.HandleFunc("GET /api/host/sessions/{id}/events", ws.handleRelaySSE)

	mux.HandleFunc("POST /api/host/runs/{runId}/approve", ws.handleApproveTool)
}

func writeSidecarError(w http.ResponseWriter, err error) {
	var se *SidecarError
	if errors.As(err, &se) {
		writeJSON(w, se.Status, map[string]string{
			"code":  se.Code,
			"error": se.Msg,
		})
		return
	}
	writeJSON(w, http.StatusBadGateway, map[string]string{
		"code":  "SIDECAR_UNREACHABLE",
		"error": err.Error(),
	})
}

func writeRawJSON(w http.ResponseWriter, status int, raw json.RawMessage) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_, _ = w.Write(raw)
}

func (ws *WebServer) handleGetConfig(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]PublicModelConfig{"model": ws.models.Public()})
}

func (ws *WebServer) handleUpdateConfig(w http.ResponseWriter, r *http.Request) {
	var req HostModelConfig
	if !decodeJSON(w, r, &req) {
		return
	}
	model, err := ws.models.Update(req)
	if err != nil {
		status := http.StatusInternalServerError
		var cfgErr *modelConfigError
		if errors.Is(err, errMissingModelKey) || errors.As(err, &cfgErr) {
			status = http.StatusBadRequest
		}
		writeError(w, status, err)
		return
	}

	writeJSON(w, http.StatusOK, map[string]PublicModelConfig{"model": model})
}

func (ws *WebServer) handleGetWorkspace(w http.ResponseWriter, r *http.Request) {
	snap, err := ws.tools.ListWorkspaceSnapshot(r.URL.Query().Get("sessionId"))
	if err != nil {
		writeError(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, snap)
}

func (ws *WebServer) handleSetWorkspace(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Path string `json:"path"`
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	if _, err := ws.tools.selectPath(req.Path); err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	snap, err := ws.tools.ListWorkspaceSnapshot("")
	if err != nil {
		writeError(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, snap)
}

func (ws *WebServer) handleBrowseWorkspace(w http.ResponseWriter, r *http.Request) {
	data, err := ws.tools.BrowseDirectories(r.URL.Query().Get("path"))
	if err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, data)
}

func (ws *WebServer) handleCancelCompaction(w http.ResponseWriter, r *http.Request) {
	var req struct {
		OperationID string `json:"operationId"`
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	if req.OperationID == "" {
		writeError(w, http.StatusBadRequest, errors.New("压缩尚未开始，请稍后再试"))
		return
	}
	raw, err := ws.sidecar.CancelCompaction(r.Context(), r.PathValue("id"), req.OperationID)
	if err != nil {
		writeSidecarError(w, err)
		return
	}
	writeRawJSON(w, http.StatusOK, raw)
}

func (ws *WebServer) handleCreateSession(w http.ResponseWriter, r *http.Request) {
	var req createSessionRequest
	if !decodeJSON(w, r, &req) {
		return
	}
	created, err := ws.sidecar.CreateSession(r.Context(), req)
	if err != nil {
		writeSidecarError(w, err)
		return
	}
	writeRawJSON(w, http.StatusCreated, created.Raw)
}

func (ws *WebServer) handleDeleteSession(w http.ResponseWriter, r *http.Request) {
	raw, err := ws.sidecar.DeleteSession(r.Context(), r.PathValue("id"))
	if err != nil {
		writeSidecarError(w, err)
		return
	}
	writeRawJSON(w, http.StatusOK, raw)
}

func (ws *WebServer) handleSteerRun(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Input string `json:"input"`
		RunID string `json:"runId"`
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	raw, err := ws.sidecar.SteerRun(r.Context(), r.PathValue("id"), req.Input, req.RunID)
	if err != nil {
		writeSidecarError(w, err)
		return
	}
	writeRawJSON(w, http.StatusAccepted, raw)
}

func (ws *WebServer) handleInterruptRun(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Input string `json:"input"`
		RunID string `json:"runId"`
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	raw, err := ws.sidecar.InterruptRun(r.Context(), r.PathValue("id"), req.RunID, req.Input, ws.models.Get())
	if err != nil {
		writeSidecarError(w, err)
		return
	}
	writeRawJSON(w, http.StatusAccepted, raw)
}

func (ws *WebServer) handleCompact(w http.ResponseWriter, r *http.Request) {
	raw, err := ws.sidecar.Compact(r.Context(), r.PathValue("id"), ws.models.Get())
	if err != nil {
		writeSidecarError(w, err)
		return
	}
	writeRawJSON(w, http.StatusOK, raw)
}

func (ws *WebServer) handleCancelTask(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Reason string `json:"reason"`
	}
	if r.ContentLength != 0 && !decodeJSON(w, r, &req) {
		return
	}
	raw, err := ws.sidecar.CancelTask(r.Context(), r.PathValue("id"), r.PathValue("taskId"), req.Reason)
	if err != nil {
		writeSidecarError(w, err)
		return
	}
	writeRawJSON(w, http.StatusOK, raw)
}

func (ws *WebServer) handleApproveTool(w http.ResponseWriter, r *http.Request) {
	var req struct {
		ToolCallID string `json:"toolCallId"`
		Decision   string `json:"decision"`
		Feedback   string `json:"feedback"`
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	raw, err := ws.sidecar.ApproveTool(r.Context(), r.PathValue("runId"), req.ToolCallID, req.Decision, req.Feedback, ws.models.Get())
	if err != nil {
		writeSidecarError(w, err)
		return
	}
	writeRawJSON(w, http.StatusOK, raw)
}

func (ws *WebServer) handleRelaySSE(w http.ResponseWriter, r *http.Request) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		writeError(w, http.StatusInternalServerError, errors.New("当前连接不支持实时推送"))
		return
	}
	sessionID := r.PathValue("id")
	lastEventID := r.Header.Get("Last-Event-ID")
	if lastEventID == "" {
		lastEventID = r.URL.Query().Get("lastEventId")
	}

	resp, err := ws.sidecar.OpenSessionEvents(r.Context(), sessionID, lastEventID)
	if err != nil {
		writeError(w, http.StatusBadGateway, err)
		return
	}
	defer resp.Body.Close()

	if resp.StatusCode >= 400 {
		body, _ := io.ReadAll(resp.Body)
		msg := strings.TrimSpace(string(body))
		if msg == "" {
			msg = fmt.Sprintf("实时连接失败（状态码 %d）", resp.StatusCode)
		}
		writeError(w, resp.StatusCode, errors.New(msg))
		return
	}

	w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache, no-transform")
	w.Header().Set("Connection", "keep-alive")
	w.WriteHeader(http.StatusOK)
	flusher.Flush()

	buf := make([]byte, 4096)
	for {
		n, readErr := resp.Body.Read(buf)
		if n > 0 {
			if _, writeErr := w.Write(buf[:n]); writeErr != nil {
				return
			}
			flusher.Flush()
		}
		if readErr != nil {
			return
		}
	}
}
