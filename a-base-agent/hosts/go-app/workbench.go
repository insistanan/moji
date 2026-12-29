package main

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strings"
)

func (ws *WebServer) registerWorkbenchRoutes(mux *http.ServeMux) {
	mux.HandleFunc("POST /api/host/sessions/{id}/hints", ws.handleConversationHints)
	mux.HandleFunc("POST /api/host/sessions/{id}/branch", ws.handleSwitchBranch)
	mux.HandleFunc("POST /api/host/sessions/{id}/fork", ws.handleForkSession)
	mux.HandleFunc("POST /api/host/skills/analysis", func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			ID      string         `json:"id,omitempty"`
			Approve *bool          `json:"approve,omitempty"`
			Model   map[string]any `json:"model"`
		}
		if !decodeJSON(w, r, &req) {
			return
		}
		req.Model = buildModelPayload(ws.models.Get())
		_, data, err := ws.sidecar.doJSON(r.Context(), "POST", "/api/skills/analysis", req)
		if err != nil {
			writeSidecarError(w, err)
			return
		}
		writeRawJSON(w, 200, data)
	})
	// 只有不需要宿主注入模型配置的路由才能直接转发。
	target, err := url.Parse(ws.sidecar.BaseURL())
	if err != nil {
		panic(err)
	}
	proxy := &httputil.ReverseProxy{Rewrite: func(r *httputil.ProxyRequest) {
		r.Out.URL.Path = strings.Replace(r.Out.URL.Path, "/api/host/", "/api/", 1)
		r.Out.URL.RawPath = strings.Replace(r.Out.URL.RawPath, "/api/host/", "/api/", 1)
		r.SetURL(target)
		r.Out.Header.Del("Cookie")
		r.Out.Header.Del("Authorization")
	}}
	for _, pattern := range []string{
		"POST /api/host/runs/{runId}/answer", "POST /api/host/runs/{runId}/abort",
		"GET /api/host/sessions", "GET /api/host/sessions/{id}",
		"POST /api/host/sessions/{id}/mode", "PATCH /api/host/sessions/{id}",
		"GET /api/host/sessions/{id}/steer", "PATCH /api/host/sessions/{id}/steer/{steeringId}", "DELETE /api/host/sessions/{id}/steer/{steeringId}",
		"GET /api/host/sessions/{id}/tasks", "GET /api/host/sessions/{id}/tasks/{taskId}",
		"GET /api/host/sessions/{id}/capabilities", "GET /api/host/sessions/{id}/traces",
		"GET /api/host/model-calls", "GET /api/host/artifacts/{id}",
		"POST /api/host/mcp/refresh", "GET /api/host/skills", "GET /api/host/skills/{name}", "PATCH /api/host/skills", "POST /api/host/skills/import", "POST /api/host/skills/sync",
	} {
		mux.Handle(pattern, proxy)
	}
}

func (ws *WebServer) handleConversationHints(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if _, err := ws.tools.session(id); err != nil {
		writeError(w, http.StatusConflict, err)
		return
	}
	var req struct {
		Leaf       string `json:"leaf"`
		CachedOnly bool   `json:"cachedOnly"`
		Kind       string `json:"kind,omitempty"`
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	payload := map[string]any{"leaf": req.Leaf, "cachedOnly": req.CachedOnly}
	if req.Kind != "" {
		payload["kind"] = req.Kind
	}
	if !req.CachedOnly {
		payload["model"] = buildModelPayload(ws.models.Get())
	}
	_, raw, err := ws.sidecar.doJSON(r.Context(), http.MethodPost, "/api/sessions/"+url.PathEscape(id)+"/hints", payload)
	if err != nil {
		writeSidecarError(w, err)
		return
	}
	writeRawJSON(w, http.StatusOK, raw)
}

func (ws *WebServer) handleSwitchBranch(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if _, err := ws.tools.session(id); err != nil {
		writeError(w, http.StatusConflict, err)
		return
	}
	var req struct {
		LeafMessageID      *string `json:"leafMessageId"`
		Summarize          bool    `json:"summarize"`
		CustomInstructions string  `json:"customInstructions"`
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	raw, err := ws.sidecar.SwitchBranch(r.Context(), id, req.LeafMessageID, req.Summarize, req.CustomInstructions, ws.models.Get())
	if err != nil {
		writeSidecarError(w, err)
		return
	}
	writeRawJSON(w, http.StatusOK, raw)
}

func (ws *WebServer) handleForkSession(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if _, err := ws.tools.session(id); err != nil {
		writeError(w, http.StatusConflict, err)
		return
	}
	var rawReq map[string]json.RawMessage
	if r.ContentLength != 0 && !decodeJSON(w, r, &rawReq) {
		return
	}
	payload := map[string]any{}
	for _, key := range []string{"id", "title", "leafMessageId", "kind"} {
		if value, ok := rawReq[key]; ok {
			payload[key] = value
		}
	}
	raw, err := ws.sidecar.ForkSession(r.Context(), id, payload)
	if err != nil {
		writeSidecarError(w, err)
		return
	}
	writeRawJSON(w, http.StatusCreated, raw)
}

// 浏览器只能指定本轮选项，模型路由和凭证始终取自 Go 的配置。
func (ws *WebServer) handleStartRun(w http.ResponseWriter, r *http.Request) {
	if _, err := ws.tools.session(r.PathValue("id")); err != nil {
		writeError(w, 409, err)
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 48<<20)
	var request map[string]json.RawMessage
	if !decodeJSON(w, r, &request) {
		return
	}
	model := ws.models.Get()
	payload, err := ws.sidecar.runPayload(model)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err)
		return
	}
	if raw, ok := request["attachments"]; ok {
		images, err := parseUploads(raw)
		if err != nil {
			writeError(w, http.StatusBadRequest, err)
			return
		}
		if len(images) > 0 && model.ImageInput == "no" {
			writeError(w, http.StatusBadRequest, errors.New("当前模型不支持图片，请更换模型或移除图片"))
			return
		}
		payload["attachments"] = images
	}
	for _, key := range []string{"input", "context", "outputSchema", "existingUserMessageId", "reasoningEffort"} {
		if value, ok := request[key]; ok {
			payload[key] = value
		}
	}
	_, raw, err := ws.sidecar.doJSON(r.Context(), http.MethodPost, "/api/sessions/"+url.PathEscape(r.PathValue("id"))+"/runs", payload)
	if err != nil {
		writeSidecarError(w, err)
		return
	}
	// 与命令行共用回执校验：只有拿到有效 runId 才确认已启动，避免浏览器清掉草稿或自动重发。
	if _, err := parseStartedRun(raw); err != nil {
		writeError(w, http.StatusBadGateway, err)
		return
	}
	writeRawJSON(w, http.StatusAccepted, raw)
}
